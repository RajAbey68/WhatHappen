export const runtime = 'nodejs'

// Allow up to 5 minutes for large file processing (requires Vercel Pro)
export const maxDuration = 300

import { NextRequest, NextResponse } from 'next/server'
import path from 'path'
import crypto from 'crypto'
import { parse as csvParse } from 'csv-parse/sync'
import { v4 as uuidv4 } from 'uuid'
import { MAX_IMPORT_MESSAGES, messageLimitBody } from '@/lib/import-limits'
import { getServiceClient } from '@/lib/auth'
import { requireProjectAccess, isAuthBypassed } from '@/lib/api-auth'
import { detectType, RateLimiter, type DetectedType } from '@asimov/ingest'
import { isAudioFile } from '@/lib/audio-transcriber'
const Sentiment = require('sentiment')

// Firebase integration temporarily disabled due to compatibility issues
// Will be re-enabled once Node.js/Firebase compatibility is resolved

// Conditional imports to avoid build-time issues
let mammoth: any = null
let pdfParse: any = null
let AdmZip: any = null

async function getMammoth() {
  if (!mammoth) {
    mammoth = await import('mammoth')
  }
  return mammoth
}

async function getPdfParse() {
  if (!pdfParse) {
    pdfParse = await import('pdf-parse')
  }
  return pdfParse
}

async function getAdmZip() {
  if (!AdmZip) {
    AdmZip = (await import('adm-zip')).default
  }
  return AdmZip
}

// Initialize sentiment analyzer
const sentiment = new Sentiment()

interface ProcessedMessage {
  timestamp: Date
  sender: string
  message: string
  messageType: 'text' | 'media' | 'system'
  sentiment?: {
    score: number
    comparative: number
    tokens: string[]
    words: string[]
    positive: string[]
    negative: string[]
  }
}

interface ChatAnalysis {
  totalMessages: number
  participants: string[]
  dateRange: {
    start: Date
    end: Date
  }
  messagesByParticipant: Record<string, number>
  averageSentiment: number
  topWords: Array<{ word: string; count: number }>
  dailyMessageCounts: Array<{ date: string; count: number }>
  hourlyDistribution: Record<string, number>
  mediaMessages: number
  textMessages: number
  averageMessageLength: number
  averageResponseTimes?: Record<string, number>
}

/**
 * Helper: convert a Buffer to a base64 data URL suitable for the Gemini Vision API.
 */
function bufferToBase64(buffer: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${buffer.toString('base64')}`
}

/**
 * Helper: get MIME type from image extension.
 */
function imageExtToMime(ext: string): string {
  const map: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.gif': 'image/gif',
  }
  return map[ext.toLowerCase()] || 'image/jpeg'
}

/**
 * Rate limit for the credential-less stateless parse path only. Authorized,
 * project-scoped requests are not throttled here.
 */
const statelessParseLimiter = new RateLimiter({ capacity: 10, refillPerMinute: 10 })

/** Best-effort client identity for rate limiting. Never used for authorization. */
function clientKeyFor(request: NextRequest): string {
  // Defensive: unit tests hand this route hand-rolled request doubles that have
  // no headers bag. A rate-limit key is not a security decision, so degrade to
  // a shared bucket rather than throwing.
  const headers = (request as { headers?: Headers }).headers
  const forwarded = headers?.get?.('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0].trim()
  return headers?.get?.('x-real-ip') || 'unknown'
}

/**
 * GET /api/process-file?sessionId=...&projectId=...
 *
 * Authenticated polling endpoint to query processing status of an uploaded session.
 * Uses service role client to bypass PostgREST RLS after verifying caller's project token.
 */
export async function GET(request: NextRequest) {
  const url = request.nextUrl ?? new URL(request.url, 'http://localhost')
  const sessionId = url.searchParams.get('sessionId')
  const projectIdParam = url.searchParams.get('projectId')

  if (!sessionId) {
    return NextResponse.json(
      { success: false, error: 'sessionId query parameter is required' },
      { status: 400 }
    )
  }

  const supabase = getServiceClient()
  const { data: session, error: sessionError } = await supabase
    .from('sessions')
    .select('id, project_id, file_name, file_size_bytes, processing_status, processing_error, total_messages, date_range_start, date_range_end, created_at, processing_ms')
    .eq('id', sessionId)
    .maybeSingle()

  if (sessionError || !session) {
    return NextResponse.json(
      { success: false, error: sessionError?.message || 'Session not found' },
      { status: 404 }
    )
  }

  const effectiveProjectId = session.project_id || projectIdParam
  if (effectiveProjectId) {
    const authError = await requireProjectAccess(request, effectiveProjectId)
    if (authError) return authError
  }

  return NextResponse.json({
    success: true,
    session: {
      id: session.id,
      projectId: session.project_id,
      fileName: session.file_name,
      fileSizeBytes: session.file_size_bytes,
      processing_status: session.processing_status,
      processing_error: session.processing_error,
      total_messages: session.total_messages,
      date_range_start: session.date_range_start,
      date_range_end: session.date_range_end,
      created_at: session.created_at,
      processing_ms: session.processing_ms,
    }
  })
}

export async function POST(request: NextRequest) {
  const startTime = Date.now()
  const url = request.nextUrl ?? new URL(request.url, 'http://localhost')
  const sessionId = url.searchParams.get('sessionId')
  const projectId = url.searchParams.get('projectId')
  let supabase: any = null

  // RAJ-780 / solar-wheel review — authorize every request that TOUCHES STORED
  // DATA, which is not the same as every request.
  //
  // This route has two distinct modes:
  //
  //   (a) STATELESS PARSE — a file is posted directly in the body. It is parsed
  //       in memory and the analysis is returned. Nothing is read from or
  //       written to the database, and no projectId exists or is needed. This
  //       is the sub-10MB path the UI uses today.
  //
  //   (b) STORED-OBJECT MODE — a projectId and/or sessionId is supplied. This
  //       reads a session row, downloads from storage, and writes message rows
  //       against a project. This MUST be project-scoped.
  //
  // The solar-wheel fix correctly closed (b) but made projectId mandatory for
  // (a) as well, which 400s every direct upload and broke 24 tests. Requiring a
  // project credential to parse a file the caller already possesses adds no
  // security — the caller supplied the bytes — while removing a working
  // feature. So: gate (b) unconditionally, leave (a) open.
  let effectiveProjectId = projectId || null
  if (!effectiveProjectId && sessionId) {
    // Derive the owning project from the session row so a caller cannot dodge
    // authorization by passing only a sessionId.
    const sessionLookup = getServiceClient()
    const { data: sessionRow } = await sessionLookup
      .from('sessions')
      .select('project_id')
      .eq('id', sessionId)
      .maybeSingle()
    effectiveProjectId = sessionRow?.project_id || null

    // A sessionId that resolves to no project must not fall through to the
    // stateless path — that would be the bypass solar-wheel was closing.
    if (!effectiveProjectId) {
      return NextResponse.json(
        { success: false, error: 'Session not found or not linked to a project' },
        { status: 404 }
      )
    }
  }

  if (effectiveProjectId) {
    const authError = await requireProjectAccess(request, effectiveProjectId)
    if (authError) return authError
  } else {
    // Mode (a), the credential-less stateless parse. Adversarial review by
    // GLM-5.2 (2026-08-10) pointed out what the confidentiality argument above
    // misses: no private data leaks, but an anonymous caller can drive paid
    // Gemini Vision and OCR calls and up to maxDuration=300s of CPU, on repeat,
    // for free. Cost and availability are part of the threat model too.
    //
    // Per-process bucket, so under max-instances=10 the real ceiling is ~10x
    // this. Defence in depth, not a hard cap — a shared store is needed for
    // that, and that is tracked with the nonce-store work.
    // isAuthBypassed() is false in production (RAJ-780), so the limit always
    // applies where it matters. Skipping it under test keeps 300+ existing
    // cases from sharing one bucket and tripping each other.
    if (!isAuthBypassed() && !statelessParseLimiter.tryConsume(clientKeyFor(request))) {
      return NextResponse.json(
        { success: false, error: 'Too many requests. Please wait and try again.' },
        { status: 429 }
      )
    }
  }

  let file: any = null
  let fileBuffer: Buffer

  const updateSessionProgress = async (step: string) => {
    if (sessionId) {
      if (!supabase) {
        supabase = getServiceClient()
      }
      try {
        await supabase
          .from('sessions')
          .update({
            processing_status: 'processing',
            processing_error: step
          })
          .eq('id', sessionId)
      } catch (err: any) {
        console.error(`[process-file] Failed to update session progress to "${step}":`, err.message)
      }
    }
  }

  try {
    const formData = await request.formData().catch(() => null)
    if (formData) {
      file = formData.get('file')
    }

    if (file && file instanceof File) {
      // Direct file payload processing
      fileBuffer = Buffer.from(await file.arrayBuffer())
    } else if (sessionId) {
      // Retrieve metadata from Supabase session
      supabase = getServiceClient()
      const { data: sessionData, error: sessionError } = await supabase
        .from('sessions')
        .select('*')
        .eq('id', sessionId)
        .maybeSingle()

      if (sessionError || !sessionData) {
        return NextResponse.json(
          { success: false, error: `Session not found: ${sessionError?.message || 'unknown'}` },
          { status: 404 }
        )
      }

      // RAJ-782: objects uploaded through the new path live in Supabase Storage
      // and carry an EXPLICIT storage_path. The GCS branch below reconstructs a
      // path from user_id/sessionId/file_name, which cannot address them —
      // uploads succeeded but were never processed. Prefer the explicit path.
      if (sessionData.storage_provider === 'supabase' && sessionData.storage_path) {
        const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'evidence'
        await updateSessionProgress('Downloading file from storage...')
        const { data: blob, error: dlError } = await supabase.storage
          .from(bucket)
          .download(sessionData.storage_path)

        if (dlError || !blob) {
          const msg = dlError?.message || 'no data returned'
          console.error('[process-file] Supabase Storage download failed:', msg)
          await supabase
            .from('sessions')
            .update({ processing_status: 'error', processing_error: `Download failed: ${msg}` })
            .eq('id', sessionId)
          return NextResponse.json(
            { success: false, error: `Failed to download file from storage: ${msg}` },
            { status: 500 }
          )
        }

        fileBuffer = Buffer.from(await blob.arrayBuffer())

        // RAJ-782 (four-eyes finding): the signed-URL flow validates only the
        // FILENAME EXTENSION before minting. The browser then PUTs arbitrary
        // bytes straight to the bucket — nothing has yet looked at the content.
        // This is the first moment real bytes are in our hands, so it is the
        // only place a magic-byte check can actually mean anything. Without it
        // a passphrase-holder could park an executable named "evidence.zip" in
        // a legal-evidence bucket with a row asserting application/zip.
        // CodeRabbit CRITICAL, 2026-08-10, and it was right. /api/upload-url
        // accepts .txt, .pst, .csv and .json, none of which have magic bytes,
        // so detectType returns null for all four. The old code treated null as
        // a rejection AND deleted the object. Every upload above the threshold
        // in those formats was accepted, stored, then destroyed, with the bytes
        // unrecoverable. In an evidence system that is not a 415 — it is
        // spoliation.
        //
        // Two changes. A null detection is permitted when the session's own
        // declared extension is a format that legitimately has no signature; a
        // non-null detection that disagrees is still rejected, so a disguised
        // executable named evidence.txt does not get through. And nothing is
        // ever removed from the bucket on a classification failure: the row is
        // marked failed and the retention sweep decides, which is the only
        // actor that should be allowed to delete evidence.
        const detected = detectType(fileBuffer.subarray(0, 32).toString('base64'))
        const permitted: DetectedType[] = ['zip', 'pdf', 'jpeg', 'png', 'webp', 'heic']
        const SIGNATURELESS_EXTENSIONS = ['.txt', '.csv', '.json', '.pst']
        const declaredExt = (sessionData.file_name || '')
          .toLowerCase()
          .slice(((sessionData.file_name || '').lastIndexOf('.') >>> 0))
        const signatureless =
          detected === null && SIGNATURELESS_EXTENSIONS.includes(declaredExt)

        if (!signatureless && (detected === null || !permitted.includes(detected))) {
          const msg = `Uploaded content is not a permitted type (detected: ${detected ?? 'unknown'})`
          console.error('[process-file] magic-byte rejection:', msg, sessionData.storage_path)
          await supabase
            .from('sessions')
            .update({ processing_status: 'error', processing_error: msg })
            .eq('id', sessionId)
          await supabase
            .from('media_objects')
            .update({ status: 'failed' })
            .eq('storage_path', sessionData.storage_path)
          // Deliberately NOT deleting the object. A rejected upload is still
          // the uploader's data, and destroying it on our say-so is the exact
          // failure mode a legal-evidence system must not have. `status:
          // failed` hands it to the retention sweep.
          return NextResponse.json({ success: false, error: msg }, { status: 415 })
        }

        file = { name: sessionData.file_name, size: sessionData.file_size_bytes }

        // The bytes exist. Promote both rows out of 'pending' so the retention
        // sweep can distinguish a real object from a mint that was never used.
        const confirmedAt = new Date().toISOString()
        await supabase
          .from('sessions')
          .update({ upload_confirmed_at: confirmedAt })
          .eq('id', sessionId)
        await supabase
          .from('media_objects')
          .update({ status: 'uploaded', file_size_bytes: fileBuffer.length })
          .eq('storage_path', sessionData.storage_path)
      } else {
      // Download file from GCS (legacy path — sessions created before RAJ-782)
      const { Storage } = await import('@google-cloud/storage')
      const storageOptions: any = {}
      if (process.env.GCP_CLIENT_EMAIL && process.env.GCP_PRIVATE_KEY) {
        storageOptions.projectId = process.env.GCP_PROJECT_ID || 'leadsync-489921'
        storageOptions.credentials = {
          client_email: process.env.GCP_CLIENT_EMAIL,
          private_key: process.env.GCP_PRIVATE_KEY.replace(/\\n/g, '\n'),
        }
      }
      const storage = new Storage(storageOptions)
      const bucketName = process.env.GCS_BUCKET || 'whathappen-uploads-leadsync-489921'
      const gcsPath = `uploads/${sessionData.user_id}/${sessionId}/${sessionData.file_name}`

      try {
        console.log(`[process-file] Downloading GCS file: gs://${bucketName}/${gcsPath}`)
        await updateSessionProgress('Downloading file from storage...')
        const [downloadedBuffer] = await storage.bucket(bucketName).file(gcsPath).download()
        fileBuffer = downloadedBuffer
        file = {
          name: sessionData.file_name,
          size: sessionData.file_size_bytes,
        }
      } catch (err: any) {
        console.error('[process-file] GCS download failed:', err.message)
        await supabase
          .from('sessions')
          .update({ processing_status: 'error', processing_error: `GCS download failed: ${err.message}` })
          .eq('id', sessionId)
        return NextResponse.json(
          { success: false, error: `Failed to download file from GCS: ${err.message}` },
          { status: 500 }
        )
      }
      }
    } else {
      return NextResponse.json(
        { success: false, error: 'No file provided and no valid sessionId' },
        { status: 400 }
      )
    }

    // Safety check: Limit file size to 10MB (larger files go through upload-url → GCS, unless sessionId fallback is present)
    // The browser's >50 MiB fallback posts the multipart file straight here
    // (`?local=1`, authenticated by the project token) because the Supabase
    // plan caps Storage objects at 50 MiB. Local fallback may use the full
    // 500 MB upload ceiling; the plain stateless path keeps 10 MB.
    const isLocalFallback = url.searchParams.get('local') === '1'
    if (isLocalFallback && !effectiveProjectId) {
      return NextResponse.json({ success: false, error: 'Local upload requires a project' }, { status: 400 })
    }
    if (isLocalFallback) {
      const authError = await requireProjectAccess(request, effectiveProjectId as string)
      if (authError) return authError
    }
    const MAX_FILE_SIZE = isLocalFallback ? 500 * 1024 * 1024 : 10 * 1024 * 1024
    if (!sessionId && file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        {
          success: false,
          error: isLocalFallback ? 'File size exceeds the 500MB limit' : 'File size exceeds the 10MB limit'
        },
        { status: 400 }
      )
    }

    // Safety check: Validate file extension
    const allowedExtensions = [
      '.txt', '.docx', '.pdf', '.csv', '.json',
      '.zip', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif',
      '.opus', '.m4a', '.mp3', '.wav', '.ogg',
    ]
    const lowerName = file.name.toLowerCase()
    const hasAllowedExtension = allowedExtensions.some(ext => lowerName.endsWith(ext))
    if (!hasAllowedExtension) {
      return NextResponse.json(
        {
          success: false,
          error: 'Unsupported file type'
        },
        { status: 400 }
      )
    }

    if (fileBuffer.length === 0) {
      return NextResponse.json(
        { 
          success: false,
          error: 'Empty file' 
        },
        { status: 400 }
      )
    }

    if (sessionId) {
      supabase = getServiceClient()
      await supabase
        .from('sessions')
        .update({ processing_status: 'processing' })
        .eq('id', sessionId)
    }

    let processingFileName = file.name
    let fileContent: string = ''
    let ocrText: string = ''
    let ocrImagesProcessed: number = 0
    const transcribedAudios = new Map<string, string>()

    // ── ZIP handling ──────────────────────────────────────────────────────
    // WhatsApp exports are often ZIP archives containing the chat .txt/.json
    // alongside media files (images, audio, videos).
    // Extract chat transcript, transcribe audio voice notes, OCR all images,
    // and explicitly skip videos without decompressing them into RAM.
    if (file.name.endsWith('.zip')) {
      await updateSessionProgress('Extracting ZIP archive...')
      try {
        const AdmZipModule = await getAdmZip()
        const zip = new AdmZipModule(fileBuffer)
        const entries = zip.getEntries()

        const MAX_ZIP_ENTRIES = 1000
        const MAX_TOTAL_DECOMPRESSED = 300 * 1024 * 1024 // 300MB
        if (entries.length > MAX_ZIP_ENTRIES) {
          throw new Error(`ZIP archive has too many entries (${entries.length}). Maximum allowed: ${MAX_ZIP_ENTRIES}.`)
        }

        let totalDecompressedBytes = 0
        const safeGetData = (entry: any): Buffer | null => {
          const uncompressedSize = entry.header?.size || 0
          if (totalDecompressedBytes + uncompressedSize > MAX_TOTAL_DECOMPRESSED) {
            console.warn(`[process-file] Skipping entry ${entry.entryName || ''} to prevent decompression memory exhaustion`)
            return null
          }
          const buf = entry.getData() as Buffer
          if (buf) {
            totalDecompressedBytes += buf.length
          }
          return buf
        }

        const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.avi', '.mkv', '.3gp', '.m4v']
        const AUDIO_EXTENSIONS = ['.opus', '.m4a', '.mp3', '.wav', '.ogg']

        const chatEntries: any[] = []
        const imageEntries: any[] = []
        const audioEntries: any[] = []

        const isHiddenOrSystemEntry = (entryName: string): boolean => {
          const parts = entryName.split(/[\/\\]/)
          return parts.some(p => p.startsWith('__MACOSX') || p.startsWith('._') || p === '.DS_Store' || (p.startsWith('.') && p !== '.' && p !== '..'))
        }

        for (const entry of entries) {
          if (entry.isDirectory) continue
          const name = entry.entryName || entry.getEntryName?.() || ''
          if (isHiddenOrSystemEntry(name)) continue
          const lower = name.toLowerCase()

          // Skip videos to preserve serverless RAM
          if (VIDEO_EXTENSIONS.some(ext => lower.endsWith(ext))) {
            continue
          }

          if (lower.endsWith('.txt') || lower.endsWith('.json') || lower.endsWith('.csv')) {
            chatEntries.push(entry)
          } else if (isImageExtension(lower)) {
            imageEntries.push(entry)
          } else if (AUDIO_EXTENSIONS.some(ext => lower.endsWith(ext))) {
            audioEntries.push(entry)
          }
        }

        // 1. Extract the best chat transcript found (prioritize _chat.txt, then files containing whatsapp, then other .txt/.json)
        if (chatEntries.length > 0) {
          let bestChatEntry =
            chatEntries.find(c => {
              const base = path.basename(c.entryName || '').toLowerCase()
              return base === '_chat.txt' || base === 'chat.txt' || base.startsWith('whatsapp chat')
            }) ||
            chatEntries.find(c => (c.entryName || '').toLowerCase().endsWith('.txt')) ||
            chatEntries.find(c => (c.entryName || '').toLowerCase().endsWith('.json')) ||
            chatEntries[0]
          processingFileName = bestChatEntry.entryName || 'chat.txt'
          const chatBuf = safeGetData(bestChatEntry)
          if (chatBuf) {
            fileContent = chatBuf.toString('utf-8')
          }
        }

        // 2. Transcribe voice notes and audio attachments (bounded budget for serverless)
        if (audioEntries.length > 0) {
          const maxAudio = 5
          const targetAudio = audioEntries.slice(0, maxAudio)
          await updateSessionProgress(`Transcribing ${targetAudio.length} voice notes...`)
          try {
            const { transcribeBatchAudio } = await import('@/lib/audio-transcriber')

            const audioFilesToTranscribe = targetAudio.map(entry => {
              const entryName = entry.entryName || entry.getEntryName?.() || 'audio.opus'
              const buf = safeGetData(entry)
              return {
                name: path.basename(entryName),
                data: buf as Buffer,
              }
            }).filter(a => a.data && a.data.length > 0)

            const audioResults = await transcribeBatchAudio(
              audioFilesToTranscribe,
              3,
              (completed, total) => {
                updateSessionProgress(`Transcribing voice notes (${completed}/${total})...`)
              }
            )

            audioResults.forEach((val, key) => transcribedAudios.set(key, val))
          } catch (audioErr: any) {
            console.warn('[process-file] Audio transcription skipped or timed out:', audioErr?.message)
          }
        }

        // 3. Batch OCR across images in the ZIP (bounded budget for serverless)
        if (imageEntries.length > 0) {
          const maxImages = 10
          const targetImages = imageEntries.slice(0, maxImages)
          await updateSessionProgress(`Running OCR on ${targetImages.length} images...`)
          try {
            const { extractBatchImageText } = await import('@/lib/gemini-ocr')

            const imagesToProcess = targetImages.map(entry => {
              const entryName = entry.entryName || entry.getEntryName?.() || 'image.jpg'
              const ext = getExtension(entryName)
              const mimeType = imageExtToMime(ext)
              const buf = safeGetData(entry)
              return {
                name: path.basename(entryName),
                base64: buf ? bufferToBase64(buf, mimeType) : '',
              }
            }).filter(img => img.base64.length > 0)

            const batchOcrResults = await extractBatchImageText(
              imagesToProcess,
              5,
              (completed, total) => {
                updateSessionProgress(`Running OCR on images (${completed}/${total})...`)
              }
            )

            const successfulBlocks = batchOcrResults
              .filter(r => r.success && r.text)
              .map(r => `[Image: ${r.name}]\n${r.text}`)
            ocrText = successfulBlocks.join('\n\n')
            ocrImagesProcessed = successfulBlocks.length
          } catch (ocrErr: any) {
            console.warn('[process-file] Batch OCR skipped or timed out:', ocrErr?.message)
          }
        }

        // Fallback: If no chat file was found in ZIP, use OCR or audio transcriptions as primary text
        if (!fileContent && (imageEntries.length > 0 || audioEntries.length > 0)) {
          const parts: string[] = []
          if (ocrText) parts.push(`[OCR Extracted Text]\n${ocrText}`)
          if (transcribedAudios.size > 0) {
            const audioTexts = Array.from(transcribedAudios.entries()).map(([k, v]) => `[Voice Note: ${k}]\n${v}`).join('\n\n')
            parts.push(audioTexts)
          }
          fileContent = parts.join('\n\n')
        }

        if (!fileContent) {
          fileContent = `[ZIP archive: ${entries.length} entries. No readable chat files found.]`
        }
      } catch (zipErr) {
        console.error('ZIP extraction error:', zipErr)
        const errMsg = `Corrupted or invalid ZIP file: ${zipErr instanceof Error ? zipErr.message : String(zipErr)}`
        if (sessionId && supabase) {
          await supabase
            .from('sessions')
            .update({ processing_status: 'error', processing_error: errMsg })
            .eq('id', sessionId)
        }
        return NextResponse.json(
          {
            success: false,
            error: errMsg
          },
          { status: 400 }
        )
      }
    // ── Direct audio upload ────────────────────────────────────────────────
    } else if (isAudioFile(processingFileName)) {
      await updateSessionProgress('Transcribing audio...')
      const { transcribeAudio } = await import('@/lib/audio-transcriber')
      const res = await transcribeAudio(fileBuffer, processingFileName)
      fileContent = `[Uploaded audio: ${processingFileName}]\n\nTranscribed Speech:\n${res.text}`
      transcribedAudios.set(processingFileName, res.text)
    // ── Direct image upload ────────────────────────────────────────────────
    } else if (isImageExtension(processingFileName)) {
      await updateSessionProgress('Running OCR on images...')
      const ext = getExtension(processingFileName)
      const mimeType = imageExtToMime(ext)
      const base64 = bufferToBase64(fileBuffer, mimeType)

      const { extractImageText } = await import('@/lib/gemini-ocr')
      const result = await extractImageText(base64)
      if (result.success && result.extractedText) {
        fileContent = `[Uploaded image: ${processingFileName}]\n\nOCR Extracted Text:\n${result.extractedText}`
        ocrText = result.extractedText
        ocrImagesProcessed = 1
      } else {
        fileContent = `[Uploaded image: ${processingFileName}]\n\nOCR failed: ${result.error || 'No text extracted'}]`
        ocrText = ''
        ocrImagesProcessed = 0
      }
    // ── Standard file types ────────────────────────────────────────────────
    } else if (processingFileName.endsWith('.txt')) {
      fileContent = fileBuffer.toString('utf-8')
    } else if (processingFileName.endsWith('.docx')) {
      const mammothModule = await getMammoth()
      const result = await mammothModule.extractRawText({ buffer: fileBuffer })
      fileContent = result.value
    } else if (processingFileName.endsWith('.pdf')) {
      await updateSessionProgress('Running OCR on images...')
      const mimeType = 'application/pdf'
      const base64 = fileBuffer.toString('base64')

      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 30000)

        const ocrResponse = await fetch(
          `${process.env.OCR_MICROSERVICE_URL || 'http://localhost:3099'}/ocr/pdf`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pdfBase64: base64 }),
            signal: controller.signal,
          }
        )

        clearTimeout(timeout)

        if (ocrResponse.ok) {
          const ocrData = await ocrResponse.json()
          fileContent = ocrData.text || ''
          ocrText = ocrData.text || ''
          ocrImagesProcessed = ocrData.pages?.length || 1
        } else {
          const pdfParseModule = await getPdfParse()
          const pdfData = await pdfParseModule.default(fileBuffer)
          fileContent = pdfData.text
        }
      } catch {
        const pdfParseModule = await getPdfParse()
        const pdfData = await pdfParseModule.default(fileBuffer)
        fileContent = pdfData.text
      }
    } else if (processingFileName.endsWith('.csv')) {
      const records = csvParse(fileBuffer.toString('utf-8'), {
        columns: true,
        skip_empty_lines: true
      })
      fileContent = records.map((record: any) => Object.values(record).join(' ')).join('\n')
    } else if (processingFileName.endsWith('.json')) {
      const jsonData = JSON.parse(fileBuffer.toString('utf-8'))
      fileContent = JSON.stringify(jsonData, null, 2)
    } else {
      return NextResponse.json(
        { 
          success: false, 
          error: 'Unsupported file type' 
        },
        { status: 400 }
      )
    }

    await updateSessionProgress('Parsing text records...')

    // Parse WhatsApp chat format or JSON directly
    let messages: ProcessedMessage[] = []
    
    if (processingFileName.endsWith('.json')) {
      try {
        const jsonData = JSON.parse(fileBuffer.toString('utf-8'))
        const rawMessages = Array.isArray(jsonData) ? jsonData : jsonData.messages || []
        messages = rawMessages.map((msg: any) => {
          const text = msg.message || msg.content || ''
          const timestamp = msg.timestamp ? new Date(msg.timestamp) : new Date()
          
          let messageType: 'text' | 'media' | 'system' = 'text'
          if (text.includes('<Media omitted>') || text.includes('image omitted') || text.includes('video omitted') || text.includes('audio omitted')) {
            messageType = 'media'
          } else if (text.includes('added') || text.includes('left') || text.includes('changed')) {
            messageType = 'system'
          }

          let sentimentAnalysis
          if (messageType === 'text') {
            sentimentAnalysis = sentiment.analyze(text)
          }

          return {
            timestamp,
            sender: (msg.sender || 'Unknown').trim(),
            message: text.trim(),
            messageType,
            sentiment: sentimentAnalysis
          }
        })
      } catch (jsonErr) {
        console.error('Failed to parse JSON file:', jsonErr)
        messages = []
      }
    } else {
      messages = parseWhatsAppChat(fileContent)
    }
    
    // Import size cap: checked on the parsed chat before enrichment so oversized
    // imports cannot silently truncate. Returns a loud 422 instead.
    if (messages.length > MAX_IMPORT_MESSAGES) {
      return NextResponse.json(messageLimitBody(messages.length), { status: 422 })
    }

    // Enrich messages with both image OCR text and voice transcriptions
    const enrichedMessages = enrichMediaMessages(messages, ocrText, transcribedAudios)
    
    // Perform analysis
    const analysis = analyzeChat(enrichedMessages)

    // Generate unique IDs for tracking
    const fileId = uuidv4()
    const chatId = uuidv4()

    // Stable provenance for the trusted-backend archive (MCP context tools).
    // Derived from the uploaded file identity so re-uploads of the same export
    // keep the same source/conversation ids.
    const sourceFingerprint = crypto
      .createHash('sha256')
      .update(`${file.name}|${file.size}`)
      .digest('hex')
      .slice(0, 24)
    // sources.id is a uuid owned by the backend; the route sends a stable text
    // key and the completion upserts the sources row + resolves the uuid.
    const sourceKey = `file_import:${sourceFingerprint}`
    const conversationId = `conv_${crypto
      .createHash('sha256')
      .update(`${sourceKey}|${file.name}`)
      .digest('hex')
      .slice(0, 24)}`

    // Prepare standardized response format
    const result = {
      fileId,
      chatId,
      fileName: file.name,
      fileSize: file.size,
      processedAt: new Date().toISOString(),
      totalMessages: enrichedMessages.length,
      participants: analysis.participants.map(name => ({ name })),
      messages: enrichedMessages.map(({ sentiment, ...rest }: any) => ({ ...rest, source_key: sourceKey, source_name: file.name, conversation_id: conversationId })), // full payload, sentiment stripped, provenance stamped
      analysis,
      sentimentAnalysis: {
        byParticipant: analysis.messagesByParticipant,
        average: analysis.averageSentiment,
        overall: analysis.averageSentiment
      },
      timeAnalysis: {
        dailyDistribution: analysis.dailyMessageCounts.reduce((acc: Record<string, number>, item: { date: string; count: number }) => {
          acc[item.date] = item.count
          return acc
        }, {}),
        hourlyDistribution: analysis.hourlyDistribution
      },
      wordFrequency: analysis.topWords.reduce((acc: Record<string, number>, item: { word: string; count: number }) => {
        acc[item.word] = item.count
        return acc
      }, {}),
      // OCR data for AI search/chat pipeline
      ocrText: ocrText || undefined,
      ocrImagesProcessed,
    }

    if (sessionId) {
      await updateSessionProgress('Saving data to database...')
      if (!supabase) {
        supabase = getServiceClient()
      }
      // Delete any existing meta/stats for this session to ensure idempotency on retries
      await supabase.from('messages_meta').delete().eq('session_id', sessionId)
      await supabase.from('message_stats').delete().eq('session_id', sessionId)

      // 1. Prepare and insert messages metadata (cap to partitioned range [2024-01-01, 2099-01-01))
      const metaRows = []
      const startDateLimit = new Date('2024-01-01')
      const endDateLimit = new Date('2099-01-01')

      for (const msg of enrichedMessages) {
        const msgDate = new Date(msg.timestamp)
        if (msgDate >= startDateLimit && msgDate < endDateLimit) {
          metaRows.push({
            session_id: sessionId,
            source_type: 'whatsapp',
            timestamp: msg.timestamp.toISOString(),
            sender: (msg.sender || 'Unknown').trim(),
            word_count: msg.message ? msg.message.split(/\s+/).length : 0,
            sentiment_score: msg.sentiment?.score || 0,
            has_media: msg.messageType === 'media',
            is_system_message: msg.messageType === 'system',
          })
        }
      }

      // Bulk insert messages_meta in parallel chunks
      const CHUNK_SIZE = 1000
      const chunks: any[][] = []
      for (let i = 0; i < metaRows.length; i += CHUNK_SIZE) {
        chunks.push(metaRows.slice(i, i + CHUNK_SIZE))
      }
      for (let i = 0; i < chunks.length; i += 5) {
        const batch = chunks.slice(i, i + 5)
        await Promise.all(
          batch.map(async (chunk) => {
            const { error: insertErr } = await supabase.from('messages_meta').insert(chunk)
            if (insertErr) {
              console.error('Failed to insert messages_meta chunk:', insertErr)
            }
          })
        )
      }

      // 2. Prepare and insert message stats
      const statsRows = []
      for (const sender of analysis.participants) {
        const senderMessages = enrichedMessages.filter(m => m.sender === sender)
        const totalMsgCount = senderMessages.length
        const mediaCount = senderMessages.filter(m => m.messageType === 'media').length
        
        let totalSentiment = 0
        let sentimentCount = 0
        let totalWordCount = 0
        const hourCounts = Array(24).fill(0)
        
        for (const msg of senderMessages) {
          if (msg.messageType === 'text') {
            totalWordCount += msg.message ? msg.message.split(/\s+/).length : 0
            if (msg.sentiment) {
              totalSentiment += msg.sentiment.score
              sentimentCount++
            }
          }
          if (msg.timestamp instanceof Date && !isNaN(msg.timestamp.getTime())) {
            hourCounts[msg.timestamp.getHours()]++
          }
        }
        
        const avgSentiment = sentimentCount > 0 ? totalSentiment / sentimentCount : 0
        const avgWordCount = totalMsgCount > 0 ? totalWordCount / totalMsgCount : 0
        const peakHour = hourCounts.indexOf(Math.max(...hourCounts))
        
        statsRows.push({
          session_id: sessionId,
          sender: sender,
          message_count: totalMsgCount,
          avg_sentiment: parseFloat(avgSentiment.toFixed(3)),
          avg_word_count: parseFloat(avgWordCount.toFixed(2)),
          peak_hour: peakHour,
          media_count: mediaCount,
        })
      }

      if (statsRows.length > 0) {
        const { error: statsErr } = await supabase.from('message_stats').insert(statsRows)
        if (statsErr) {
          console.error('Failed to insert message_stats:', statsErr)
        }
      }

      if (effectiveProjectId) {
        await updateSessionProgress('Saving project analysis...')
        
        const sentimentScore = analysis.averageSentiment
        let positive = 0, negative = 0, neutral = 100
        if (sentimentScore > 0.5) {
          positive = Math.min(100, Math.round(sentimentScore * 50))
          neutral = 100 - positive
        } else if (sentimentScore < -0.5) {
          negative = Math.min(100, Math.round(Math.abs(sentimentScore) * 50))
          neutral = 100 - negative
        }

        const topSender = analysis.participants.reduce((a, b) => 
          (analysis.messagesByParticipant[a] || 0) > (analysis.messagesByParticipant[b] || 0) ? a : b, 
          analysis.participants[0] || 'Unknown'
        )

        const topHour = Object.entries(analysis.hourlyDistribution).reduce((a, b) => 
          b[1] > a[1] ? b : a, 
          ['0', 0]
        )[0]

        const insights = [
          `Conversation spans from ${new Date(analysis.dateRange.start).toLocaleDateString()} to ${new Date(analysis.dateRange.end).toLocaleDateString()}.`,
          `Top participant is ${topSender} with ${(analysis.messagesByParticipant[topSender] || 0).toLocaleString()} messages.`,
          `Most active hour of the day is ${topHour}:00.`
        ]

        const dbAnalysis = {
          sentiment: { positive, negative, neutral },
          keywords: analysis.topWords.slice(0, 10).map(w => w.word),
          insights: insights
        }

        const { error: projUpdateErr } = await supabase
          .from('projects')
          .update({
            // message_count / participants / date_range are owned by the
            // completion path (DB-derived). This legacy session path must not
            // overwrite them while persisting no message rows.
            analysis: dbAnalysis,
            updated_at: new Date().toISOString()
          })
          .eq('id', effectiveProjectId)

        if (projUpdateErr) {
          console.error('Failed to update project analysis:', projUpdateErr)
        }
      }

      // 3. Update session table to complete
      const processingMs = Date.now() - startTime
      const { error: sessionUpdateErr } = await supabase
        .from('sessions')
        .update({
          processing_status: 'complete',
          total_messages: enrichedMessages.length,
          date_range_start: analysis.dateRange.start,
          date_range_end: analysis.dateRange.end,
          processing_ms: processingMs,
          processing_error: null,
        })
        .eq('id', sessionId)

      if (sessionUpdateErr) {
        console.error('Failed to update session:', sessionUpdateErr)
      }
    }

    return NextResponse.json({
      success: true,
      data: result
    })

  } catch (error) {
    console.error('File processing error:', error)
    if (sessionId && supabase) {
      await supabase
        .from('sessions')
        .update({
          processing_status: 'error',
          processing_error: error instanceof Error ? error.message : String(error)
        })
        .eq('id', sessionId)
        .catch((e: any) => console.error('Failed to update error session:', e))
    }
    return NextResponse.json(
      { 
        success: false, 
        error: error instanceof Error ? error.message : 'Unknown processing error' 
      }, 
      { status: 500 }
    )
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Check if a filename has a supported image extension.
 */
function isImageExtension(name: string): boolean {
  const imageExts = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif']
  const lower = name.toLowerCase()
  return imageExts.some(ext => lower.endsWith(ext))
}

/**
 * Get the extension from a filename (lowercased).
 */
function getExtension(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx).toLowerCase() : ''
}

function extractAttachmentFilename(text: string): string | null {
  const match = text.match(/<attached:\s*([^>]+)>/i) || text.match(/([^\s()]+\.[a-zA-Z0-9]{3,4})\s*\((?:file attached|archivo adjunto|fichier joint)\)/i)
  return match ? match[1].trim() : null
}

/**
 * Enrich media-omitted and voice messages with OCR text and speech-to-text transcriptions.
 */
function enrichMediaMessages(
  messages: ProcessedMessage[],
  ocrText: string,
  transcribedAudios?: Map<string, string>
): ProcessedMessage[] {
  const ocrBlocks = ocrText ? ocrText.split(/\n\n/) : []
  let ocrIndex = 0

  return messages.map((msg) => {
    let updatedMsg = msg.message
    let wasEnriched = false
    const attachedFile = extractAttachmentFilename(updatedMsg)

    // 1. Match and inject audio transcriptions
    if (transcribedAudios && transcribedAudios.size > 0) {
      if (attachedFile && transcribedAudios.has(attachedFile)) {
        const transcript = transcribedAudios.get(attachedFile)!
        updatedMsg = `${updatedMsg}\n\n[Voice Note Transcription]\n${transcript}`
        transcribedAudios.delete(attachedFile)
        wasEnriched = true
      } else {
        const audioEntries = Array.from(transcribedAudios.entries())
        for (let i = 0; i < audioEntries.length; i++) {
          const [filename, transcript] = audioEntries[i]
          if (updatedMsg.includes(filename)) {
            updatedMsg = `${updatedMsg}\n\n[Voice Note Transcription]\n${transcript}`
            transcribedAudios.delete(filename)
            wasEnriched = true
            break
          }
        }
        if (!wasEnriched && (msg.messageType === 'media' || updatedMsg.includes('audio omitted') || updatedMsg.includes('voice message') || updatedMsg.includes('PTT-'))) {
          for (let i = 0; i < audioEntries.length; i++) {
            const [filename, transcript] = audioEntries[i]
            updatedMsg = `${updatedMsg}\n\n[Voice Note: ${filename}]\n${transcript}`
            transcribedAudios.delete(filename)
            wasEnriched = true
            break
          }
        }
      }
    }

    // 2. Match and inject image OCR text
    if (ocrBlocks.length > 0) {
      if (attachedFile) {
        const matchingBlock = ocrBlocks.find(b => b.includes(attachedFile))
        if (matchingBlock) {
          updatedMsg = `${updatedMsg}\n\n[OCR Extracted Text]\n${matchingBlock}`
          wasEnriched = true
        }
      }

      if (!wasEnriched && (
        msg.messageType === 'media' ||
        updatedMsg.includes('<Media omitted>') ||
        updatedMsg.includes('image omitted') ||
        updatedMsg.includes('photo omitted') ||
        updatedMsg.includes('IMG-') ||
        updatedMsg.includes('.jpg') ||
        updatedMsg.includes('.png')
      )) {
        const block = ocrBlocks[ocrIndex]
        if (block) {
          ocrIndex++
          updatedMsg = `${updatedMsg}\n\n[OCR Extracted Text]\n${block}`
          wasEnriched = true
        }
      }
    }

    if (wasEnriched) {
      return {
        ...msg,
        message: updatedMsg,
        messageType: 'text', // Promote to text so sentiment, search, and analytics process it
      }
    }

    return msg
  })
}

function cleanChatLine(l: string): string {
  return l
    .replace(/[\u200e\u200f\u202a-\u202e\u200b\u2060\u00ad\ufeff]/g, '')
    .replace(/[\u202f\u00a0]/g, ' ')
    .trim()
}

function parseWhatsAppChat(content: string): ProcessedMessage[] {
  const messages: ProcessedMessage[] = []
  const lines = content.split('\n')
  
  // WhatsApp message patterns supporting different delimiters (/, ., -) and 2-4 digit years
  const messagePattern = /^\[(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][Mm])?)\]\s*([^:]+):\s*(.*)$/
  const altPattern = /^(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][Mm])?)\s*-\s*([^:]+):\s*(.*)$/
  const sysPattern1 = /^\[(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][Mm])?)\]\s*([^:]+)$/
  const sysPattern2 = /^(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][Mm])?)\s*-\s*([^:]+)$/

  // Pre-scan all valid messages to auto-detect the date locale (DD/MM vs MM/DD)
  let detectedLocale: 'DMY' | 'MDY' = 'DMY'
  for (const rawLine of lines) {
    const trimmed = cleanChatLine(rawLine)
    const match = trimmed.match(messagePattern) || trimmed.match(altPattern) || trimmed.match(sysPattern1) || trimmed.match(sysPattern2)
    if (match) {
      const dateStr = match[1]
      const parts = dateStr.split(/[\/\-\.]/).map(Number)
      if (parts.length >= 2) {
        if (parts[0] > 12 && parts[1] <= 12) {
          detectedLocale = 'DMY'
          break
        } else if (parts[1] > 12 && parts[0] <= 12) {
          detectedLocale = 'MDY'
          break
        }
      }
    }
  }

  let currentMessage: ProcessedMessage | null = null

  for (const rawLine of lines) {
    const trimmedLine = cleanChatLine(rawLine)
    if (!trimmedLine) continue

    let match = trimmedLine.match(messagePattern) || trimmedLine.match(altPattern)
    let isSystemLine = false
    let sysMatch = null
    if (!match) {
      sysMatch = trimmedLine.match(sysPattern1) || trimmedLine.match(sysPattern2)
      if (sysMatch) {
        isSystemLine = true
      }
    }
    
    if (match || isSystemLine) {
      // Save previous message if exists
      if (currentMessage) {
        messages.push(currentMessage)
      }

      const dateStr = match ? match[1] : sysMatch![1]
      const timeStr = match ? match[2] : sysMatch![2]
      const sender = isSystemLine ? 'System' : match![3]
      const message = isSystemLine ? sysMatch![3] : match![4]
      
      try {
        // Parse date
        const parts = dateStr.split(/[\/\-\.]/).map(Number)
        let day = 1, month = 1, year = 2025
        if (parts.length === 3) {
          let part1 = parts[0]
          let part2 = parts[1]
          let part3 = parts[2]

          // Year normalization
          if (part3 < 100) {
            part3 += 2000
          }

          if (detectedLocale === 'MDY') {
            month = part1
            day = part2
            year = part3
          } else {
            // Default to DMY
            day = part1
            month = part2
            year = part3
          }
        }
        
        let hours = 0, minutes = 0, seconds = 0
        const isPM = timeStr.toLowerCase().includes('pm')
        const isAM = timeStr.toLowerCase().includes('am')
        const timeClean = timeStr.replace(/\s*[AP]M/i, '').trim()
        const timeParts = timeClean.split(':').map(Number)
        
        if (timeParts.length >= 2) {
          hours = timeParts[0]
          minutes = timeParts[1]
          if (timeParts.length >= 3) {
            seconds = timeParts[2]
          }
          if (isPM && hours < 12) {
            hours += 12
          } else if (isAM && hours === 12) {
            hours = 0
          }
        }
        
        const timestamp = new Date(year, month - 1, day, hours, minutes, seconds)
        
        // Determine message type
        let messageType: 'text' | 'media' | 'system' = 'text'
        if (message.includes('<Media omitted>') || message.includes('image omitted') || message.includes('video omitted')) {
          messageType = 'media'
        } else if (message.includes('added') || message.includes('left') || message.includes('changed')) {
          messageType = 'system'
        }

        // Analyze sentiment for text messages
        let sentimentAnalysis
        if (messageType === 'text') {
          sentimentAnalysis = sentiment.analyze(message)
        }

        currentMessage = {
          timestamp,
          sender: sender.trim(),
          message: message.trim(),
          messageType,
          sentiment: sentimentAnalysis
        }
      } catch (error) {
        // Privacy-safe warning: avoid printing raw private user chat lines in server logs
        console.warn(`Failed to parse message line of length ${trimmedLine.length}`)
        currentMessage = null // Reset parser state so subsequent lines aren't appended to a stale message
      }
    } else {
      // Check if it looks like a new message line but is malformed
      const isMalformedHeader = trimmedLine.startsWith('[') || 
                                /^\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}/.test(trimmedLine)
      
      if (isMalformedHeader) {
        if (currentMessage) {
          messages.push(currentMessage)
          currentMessage = null
        }
      } else if (currentMessage) {
        // This line is a continuation of the previous message
        currentMessage.message += '\n' + trimmedLine
      }
    }
  }

  // Add the last message
  if (currentMessage) {
    messages.push(currentMessage)
  }

  return messages
}

const STOPWORDS = new Set([
  'the', 'and', 'you', 'that', 'this', 'have', 'with', 'just', 'like', 'what',
  'your', 'will', 'here', 'there', 'about', 'some', 'they', 'them', 'for', 'but',
  'not', 'are', 'was', 'were', 'had', 'has', 'can', 'out', 'all', 'one', 'get',
  'would', 'their', 'from', 'she', 'him', 'her', 'his', 'how', 'who', 'why',
  'when', 'where', 'which', 'who', 'whom', 'this', 'that', 'these', 'those',
  'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'having', 'do', 'does', 'did', 'doing', 'a', 'an', 'the', 'and', 'but', 'if',
  'or', 'because', 'as', 'until', 'while', 'of', 'at', 'by', 'for', 'with',
  'about', 'against', 'between', 'into', 'through', 'during', 'before', 'after',
  'above', 'below', 'to', 'from', 'up', 'down', 'in', 'out', 'on', 'off', 'over',
  'under', 'again', 'further', 'then', 'once', 'here', 'there', 'when', 'where',
  'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than',
  'too', 'very', 's', 't', 'can', 'will', 'just', 'don', 'should', 'now', 'cant',
  'dont', 'shouldnt', 'wont', 'ive', 'im', 'youre', 'theyre', 'weve', 'hes',
  'shes', 'its', 'thats', 'wasnt', 'werent', 'hasnt', 'hadnt', 'didnt', 'doesnt',
  'arent', 'isnt', 'havent'
])

function analyzeChat(messages: ProcessedMessage[]): ChatAnalysis {
  const participants = Array.from(new Set(messages.map(m => m.sender)))
  const messagesByParticipant: Record<string, number> = {}
  const dailyMessageCounts: Record<string, number> = {}
  const hourlyDistribution: Record<string, number> = {}
  
  let totalSentiment = 0
  let sentimentCount = 0
  let mediaMessages = 0
  let textMessages = 0
  let totalMessageLength = 0

  // Response time variables
  const responseTimesByParticipant: Record<string, number[]> = {}
  let lastMessage: ProcessedMessage | null = null

  // Word frequency analysis
  const wordCounts: Record<string, number> = {}

  for (const message of messages) {
    // Skip message if timestamp is invalid
    if (!(message.timestamp instanceof Date) || isNaN(message.timestamp.getTime())) {
      continue
    }

    // Response time calculation
    if (lastMessage && lastMessage.sender !== message.sender) {
      const diffMs = message.timestamp.getTime() - lastMessage.timestamp.getTime()
      if (diffMs > 0 && diffMs < 12 * 60 * 60 * 1000) {
        if (!responseTimesByParticipant[message.sender]) {
          responseTimesByParticipant[message.sender] = []
        }
        responseTimesByParticipant[message.sender].push(diffMs / 1000)
      }
    }
    lastMessage = message

    // Count by participant
    messagesByParticipant[message.sender] = (messagesByParticipant[message.sender] || 0) + 1
    
    // Count by type
    if (message.messageType === 'media') {
      mediaMessages++
    } else if (message.messageType === 'text') {
      textMessages++
      totalMessageLength += message.message.length
      
      // Sentiment analysis
      if (message.sentiment) {
        totalSentiment += message.sentiment.score
        sentimentCount++
      }

      // Word frequency (strip punctuation for accurate matching)
      const words = message.message.toLowerCase()
        .replace(/[^\w\s]/g, '') // Strip all punctuation
        .split(/\s+/)
        .filter(word => word.length >= 3 && !STOPWORDS.has(word))
      
      for (const word of words) {
        wordCounts[word] = (wordCounts[word] || 0) + 1
      }
    }

    // Daily distribution (timezone-independent)
    const year = message.timestamp.getFullYear()
    const month = String(message.timestamp.getMonth() + 1).padStart(2, '0')
    const day = String(message.timestamp.getDate()).padStart(2, '0')
    const dateKey = `${year}-${month}-${day}`
    dailyMessageCounts[dateKey] = (dailyMessageCounts[dateKey] || 0) + 1

    // Hourly distribution
    const hour = message.timestamp.getHours().toString()
    hourlyDistribution[hour] = (hourlyDistribution[hour] || 0) + 1
  }

  // Get top words
  const topWords = Object.entries(wordCounts)
    .sort(([,a], [,b]) => b - a)
    .slice(0, 200)
    .map(([word, count]) => ({ word, count }))

  // Convert daily counts to array format
  const dailyMessageArray = Object.entries(dailyMessageCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, count]) => ({ date, count }))

  const averageResponseTimes: Record<string, number> = {}
  Object.entries(responseTimesByParticipant).forEach(([sender, times]) => {
    const total = times.reduce((sum, t) => sum + t, 0)
    averageResponseTimes[sender] = times.length > 0 ? Math.round(total / times.length) : 0
  })

  const timestamps = messages.map(m => m.timestamp).filter(t => t instanceof Date && !isNaN(t.getTime()))
  
  return {
    totalMessages: messages.length,
    participants,
    dateRange: {
      start: timestamps.length > 0 ? new Date(Math.min(...timestamps.map(t => t.getTime()))) : new Date(),
      end: timestamps.length > 0 ? new Date(Math.max(...timestamps.map(t => t.getTime()))) : new Date()
    },
    messagesByParticipant,
    averageSentiment: sentimentCount > 0 ? totalSentiment / sentimentCount : 0,
    topWords,
    dailyMessageCounts: dailyMessageArray,
    hourlyDistribution,
    mediaMessages,
    textMessages,
    averageMessageLength: textMessages > 0 ? totalMessageLength / textMessages : 0,
    averageResponseTimes
  }
} 