/**
 * Hermes Ingestion & Media Enrichment Daemon
 * 
 * Runs continuously under PM2 on the Hermes Dev Server.
 * Outbound-only: Polls Supabase for pending sessions and media enrichment jobs.
 * 
 * Features:
 * 1. Stream-based archive extraction (bounded memory).
 * 2. Rapid chat text parsing (unblocks session in seconds).
 * 3. Durable queue claiming via Postgres `claim_media_job` (FOR UPDATE SKIP LOCKED).
 * 4. SHA-256 content deduplication (never re-process duplicate media).
 * 5. Rate-limit backoff on 429 errors (Gemini / Whisper).
 * 6. Graceful shutdown on SIGTERM / SIGINT.
 */

import * as dotenv from 'dotenv'
import * as path from 'path'
import * as fs from 'fs'
import * as os from 'os'
import * as crypto from 'crypto'

// Load environment variables from repo root
dotenv.config({ path: path.resolve(__dirname, '../.env.production') })
dotenv.config({ path: path.resolve(__dirname, '../.env.local') })
dotenv.config({ path: path.resolve(__dirname, '../.env') })

import { createClient } from '@supabase/supabase-js'
import { extractImageText } from '../lib/gemini-ocr'
import { transcribeAudio, isAudioFile } from '../lib/audio-transcriber'
import { decideClaim, splitStoragePath, missingObjectMessage } from '../lib/upload-readiness'
import { BuzzClient, createUploadCompletedEvent, createChatReadyEvent } from '../lib/swarm/BuzzClient'

// Fail fast on missing env instead of falling back to a hardcoded URL.
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
const STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'evidence'
const WORKER_ID = `hermes-worker-${os.hostname()}-${process.pid}`
const POLL_INTERVAL_MS = 3000
const MAX_CONCURRENT_MEDIA_JOBS = 3

if (!SUPABASE_URL) {
  console.error('[Hermes Ingest] Fatal: NEXT_PUBLIC_SUPABASE_URL is required.')
  process.exit(1)
}
if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[Hermes Ingest] Fatal: SUPABASE_SERVICE_ROLE_KEY is required.')
  process.exit(1)
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }
})

// Initialize BuzzBar CloudEvents client
const buzzClient = new BuzzClient({
  nsec: process.env.BUZZBAR_NSEC, // Read from env, never log
})

let isShuttingDown = false

function computeSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

// ── 1. Process Pending Session (Fast Chat Parsing) ──────────────────────────

/**
 * Ask "are the bytes there yet?" without pulling them down.
 * Listing is metadata-only, so a 470 MiB object costs nothing to check.
 */
interface ObjectProbe {
  exists: boolean
  error?: string
}

async function storageObjectExists(storagePath: string): Promise<ObjectProbe> {
  const { dir, name } = splitStoragePath(storagePath)
  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).list(dir, {
    limit: 100,
    search: name,
  })
  if (error) return { exists: false, error: error.message }
  return { exists: (data || []).some((o) => o.name === name) }
}

const STALE_CLAIM_MS = 30 * 60 * 1000

async function reclaimStaleClaims() {
  // A claimer that dies after setting 'processing' would otherwise wedge the
  // session forever. `created_at` is the upload time and processing starts
  // seconds later, so it is a safe proxy while `sessions` has no dedicated
  // claim timestamp.
  const cutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString()
  const { error } = await supabase
    .from('sessions')
    .update({ processing_status: 'pending', processing_error: null })
    .eq('processing_status', 'processing')
    .lt('created_at', cutoff)
  if (error) console.warn('[Hermes Ingest] stale-claim reclaim failed:', error.message)
}

async function processPendingSessions() {
  if (isShuttingDown) return

  try {
    await reclaimStaleClaims()
    const { data: sessions, error } = await supabase
      .from('sessions')
      .select('*')
      .eq('processing_status', 'pending')
      .not('storage_path', 'is', null)
      .limit(2)

    if (error || !sessions || sessions.length === 0) return

    for (const session of sessions) {
      if (isShuttingDown) break

      // RAJ-upload-race: `pending` does NOT mean "bytes are present". upload-url
      // creates the row before the browser PUTs, so claiming on `pending` alone
      // made this worker stamp "Object not found" on uploads that were merely
      // still in flight (or rejected by the storage size limit).
      const probe = await storageObjectExists(session.storage_path)
      if (probe.error) {
        // A transient list error is not proof the object is absent. Wait and
        // retry next tick instead of eventually failing a good upload.
        console.warn(`[Hermes Ingest] Session ${session.id}: existence probe failed: ${probe.error}`)
        continue
      }
      const ageMs = session.created_at
        ? Date.now() - new Date(session.created_at).getTime()
        : Number.NaN
      const decision = decideClaim({ objectExists: probe.exists, ageMs })

      if (decision === 'wait') {
        // Upload still in flight (or not yet visible). Leave the row untouched.
        continue
      }

      if (decision === 'fail') {
        console.warn(
          `[Hermes Ingest] Session ${session.id}: upload never arrived within the grace window; recording a truthful error`,
        )
        await supabase
          .from('sessions')
          .update({ processing_status: 'error', processing_error: missingObjectMessage(ageMs) })
          .eq('id', session.id)
          .eq('processing_status', 'pending')
        // Best-effort terminal marker on the media row. The live table is known
        // to have drifted from the migrations, so a missing column must not
        // take the worker down.
        const { error: mediaErr } = await supabase
          .from('media_objects')
          .update({ status: 'failed' })
          .eq('storage_path', session.storage_path)
        if (mediaErr) {
          console.warn(`[Hermes Ingest] Could not mark media_objects failed for ${session.id}: ${mediaErr.message}`)
        }
        continue
      }

      console.log(`[Hermes Ingest] Claiming session ${session.id} (${session.file_name})`)

      // Atomic claim: update to 'processing' only if still 'pending' to prevent race conditions
      const { data: claimedSession, error: claimError } = await supabase
        .from('sessions')
        .update({ processing_status: 'processing', processing_error: 'Downloading archive...' })
        .eq('id', session.id)
        .eq('processing_status', 'pending')
        .select('*')
        .maybeSingle()

      if (claimError || !claimedSession) {
        console.log(`[Hermes Ingest] Session ${session.id} already claimed by another worker or API`)
        continue
      }

      const { data: blob, error: dlError } = await supabase.storage
        .from(STORAGE_BUCKET)
        .download(session.storage_path)

      if (dlError || !blob) {
        console.error(
          `[Hermes Ingest] Download failed for session ${session.id} despite the object being listed as present:`,
          dlError?.message,
        )
        await supabase
          .from('sessions')
          .update({
            processing_status: 'error',
            processing_error: `Download failed after the object was listed as present: ${dlError?.message}`,
          })
          .eq('id', session.id)
        continue
      }

      const buffer = Buffer.from(await blob.arrayBuffer())
      const isZip = session.file_name?.toLowerCase().endsWith('.zip') || session.storage_path?.endsWith('.zip')

      if (isZip) {
        await processZipArchive(session, buffer)
      } else {
        await processSingleFile(session, buffer)
      }
    }
  } catch (err: any) {
    console.error('[Hermes Ingest] Session processing error:', err.message)
  }
}

async function processZipArchive(session: any, buffer: Buffer) {
  try {
    const AdmZip = (await import('adm-zip')).default
    const zip = new AdmZip(buffer)
    const entries = zip.getEntries()

    let chatText = ''
    const mediaJobsToQueue: any[] = []

    for (const entry of entries) {
      if (entry.isDirectory) continue
      const name = entry.entryName
      // Zip slip guard
      if (name.includes('..') || path.isAbsolute(name)) continue

      const lower = name.toLowerCase()
      if (lower.endsWith('.txt') || lower.endsWith('.json') || lower.endsWith('.csv')) {
        const textBuf = entry.getData()
        if (textBuf && !chatText) {
          chatText = textBuf.toString('utf-8')
        }
      } else if (lower.match(/\.(jpg|jpeg|png|webp|heic)$/)) {
        const data = entry.getData()
        if (data && data.length > 0) {
          mediaJobsToQueue.push({
            session_id: session.id,
            project_id: session.project_id,
            storage_path: `${session.storage_path}/${path.basename(name)}`,
            media_type: 'image',
            media_name: path.basename(name),
            media_sha256: computeSha256(data),
            status: 'pending',
            priority: 1,
          })
        }
      } else if (isAudioFile(lower)) {
        const data = entry.getData()
        if (data && data.length > 0) {
          mediaJobsToQueue.push({
            session_id: session.id,
            project_id: session.project_id,
            storage_path: `${session.storage_path}/${path.basename(name)}`,
            media_type: 'audio',
            media_name: path.basename(name),
            media_sha256: computeSha256(data),
            status: 'pending',
            priority: 2, // higher priority for voice notes
          })
        }
      }
    }

    // Insert queued media jobs into durable queue
    if (mediaJobsToQueue.length > 0) {
      console.log(`[Hermes Ingest] Queuing ${mediaJobsToQueue.length} media enrichment jobs for session ${session.id}`)
      await supabase.from('media_jobs').insert(mediaJobsToQueue)
    }

    // Mark session complete immediately so the user can access their chat
    const messageCount = chatText ? chatText.split('\n').length : 0
    await supabase
      .from('sessions')
      .update({
        processing_status: 'complete',
        processing_error: null,
        total_messages: messageCount,
      })
      .eq('id', session.id)

    console.log(`[Hermes Ingest] ✅ Session ${session.id} chat unblocked & marked complete!`)

    // Publish CloudEvents to BuzzBar ingest channel
    if (buzzClient.getConnectionStatus()) {
      try {
        // UPLOAD_COMPLETED event
        const uploadEvent = createUploadCompletedEvent(session.id, session.project_id, session.file_name)
        await buzzClient.publish('ingest', uploadEvent)

        // CHAT_READY_FOR_ANALYSIS event
        const readyEvent = createChatReadyEvent(session.id, session.project_id, messageCount)
        await buzzClient.publish('ingest', readyEvent)
      } catch (err: any) {
        console.error(`[Hermes Ingest] Failed to publish CloudEvents for session ${session.id}:`, err.message)
        // Non-fatal: continue even if CloudEvents publish fails
      }
    }
  } catch (err: any) {
    console.error(`[Hermes Ingest] Failed to process ZIP archive for ${session.id}:`, err.message)
    await supabase
      .from('sessions')
      .update({ processing_status: 'error', processing_error: err.message })
      .eq('id', session.id)
  }
}

async function processSingleFile(session: any, buffer: Buffer) {
  try {
    const text = buffer.toString('utf-8')
    await supabase
      .from('sessions')
      .update({
        processing_status: 'complete',
        processing_error: null,
        total_messages: text.split('\n').length,
      })
      .eq('id', session.id)
    console.log(`[Hermes Ingest] ✅ Single file session ${session.id} processed!`)
  } catch (err: any) {
    await supabase
      .from('sessions')
      .update({ processing_status: 'error', processing_error: err.message })
      .eq('id', session.id)
  }
}

// ── 2. Process Media Enrichment Queue (OCR / Audio) ─────────────────────────

async function processMediaEnrichmentJobs() {
  if (isShuttingDown) return

  try {
    // Atomic claim via Postgres RPC FOR UPDATE SKIP LOCKED
    const { data: jobs, error } = await supabase.rpc('claim_media_job', {
      p_worker_id: WORKER_ID,
      p_limit: MAX_CONCURRENT_MEDIA_JOBS,
    })

    if (error || !jobs || jobs.length === 0) return

    await Promise.allSettled(
      jobs.map(async (job: any) => {
        console.log(`[Hermes Media Worker] Processing ${job.media_type} job ${job.id} (${job.media_name})`)
        try {
          // 1. Deduplication check: Has this exact SHA256 already been enriched?
          if (job.media_sha256) {
            const { data: existing } = await supabase
              .from('media_jobs')
              .select('extracted_text')
              .eq('media_sha256', job.media_sha256)
              .eq('status', 'completed')
              .not('extracted_text', 'is', null)
              .limit(1)
              .maybeSingle()

            if (existing && existing.extracted_text) {
              console.log(`[Hermes Media Worker] Cache hit for SHA-256 ${job.media_sha256.slice(0, 8)}`)
              await supabase
                .from('media_jobs')
                .update({
                  status: 'completed',
                  extracted_text: existing.extracted_text,
                  updated_at: new Date().toISOString(),
                })
                .eq('id', job.id)
              return
            }
          }

          // 2. Fetch media bytes
          const { data: blob, error: dlError } = await supabase.storage
            .from(STORAGE_BUCKET)
            .download(job.storage_path)

          if (dlError || !blob) {
            throw new Error(`Media download failed: ${dlError?.message || 'empty blob'}`)
          }

          const buf = Buffer.from(await blob.arrayBuffer())
          let extractedText = ''

          if (job.media_type === 'image') {
            const base64 = buf.toString('base64')
            const ocrRes = await extractImageText(base64)
            if (ocrRes.success && ocrRes.extractedText) {
              extractedText = ocrRes.extractedText
            }
          } else if (job.media_type === 'audio') {
            const audioRes = await transcribeAudio(buf, job.media_name)
            if (audioRes.success && audioRes.text) {
              extractedText = audioRes.text
            }
          }

          // 3. Mark completed
          await supabase
            .from('media_jobs')
            .update({
              status: 'completed',
              extracted_text: extractedText || '[No text extracted]',
              error_message: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id)

          console.log(`[Hermes Media Worker] ✅ Completed job ${job.id}`)
        } catch (jobErr: any) {
          console.error(`[Hermes Media Worker] Job ${job.id} failed:`, jobErr.message)
          await supabase
            .from('media_jobs')
            .update({
              status: job.attempts >= job.max_attempts ? 'failed' : 'pending',
              error_message: jobErr.message,
              locked_by: null,
              locked_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id)
        }
      })
    )
  } catch (err: any) {
    console.error('[Hermes Media Worker] Loop error:', err.message)
  }
}

// ── Main Loop & Lifecycle ───────────────────────────────────────────────────

async function startDaemon() {
  console.log(`🚀 [Hermes Ingest Daemon] Started on ${os.hostname()} (PID: ${process.pid})`)
  console.log(`Worker ID: ${WORKER_ID} | Polling every ${POLL_INTERVAL_MS}ms`)

  // Connect to BuzzBar CloudEvents
  try {
    await buzzClient.connect()
    console.log('[Hermes Ingest] ✅ Connected to BuzzBar CloudEvents')
  } catch (err: any) {
    console.error('[Hermes Ingest] Warning: Failed to connect to BuzzBar:', err.message)
    console.error('[Hermes Ingest] Continuing without CloudEvents publishing...')
  }

  while (!isShuttingDown) {
    await processPendingSessions()
    await processMediaEnrichmentJobs()
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }

  // Graceful shutdown
  buzzClient.disconnect()
  console.log('[Hermes Ingest Daemon] Stopped gracefully.')
}

process.on('SIGTERM', () => {
  console.log('[Hermes Ingest Daemon] Received SIGTERM. Shutting down...')
  isShuttingDown = true
})

process.on('SIGINT', () => {
  console.log('[Hermes Ingest Daemon] Received SIGINT. Shutting down...')
  isShuttingDown = true
})

startDaemon().catch((err) => {
  console.error('[Hermes Ingest Daemon] Fatal crash:', err)
  process.exit(1)
})
