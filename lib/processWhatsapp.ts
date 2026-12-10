/**
 * Shared WhatsApp completion processing.
 *
 * Extracted so the two entry points cannot diverge:
 *
 *   - /api/process-whatsapp-complete  — EXTERNAL webhook. Requires a valid
 *     `x-webhook-secret` (RAJ-739, mandatory + fail-closed). Untouched by the
 *     route split.
 *   - /api/process-whatsapp-inapp     — IN-APP browser upload. Requires a valid
 *     `x-project-token` (RAJ-747: the token is only minted after a server-verified
 *     passphrase proof). No webhook secret — a browser must never hold one.
 *
 * Both routes perform their own authentication FIRST and then call
 * `processWhatsappCompletion()`. This module performs NO transport-level
 * authentication of its own; it only accepts an optional per-project
 * authorization callback invoked once the projectId is known.
 *
 * Zero-knowledge is preserved: nothing here accepts or inspects a raw
 * passphrase or passphrase hash.
 */
import { NextRequest, NextResponse } from 'next/server'
import { getServiceClient } from '@/lib/auth'
import { isValidProjectId, safeParseTimestamp, isAuthBypassed } from '@/lib/api-auth'
import { MAX_IMPORT_MESSAGES, messageLimitBody } from '@/lib/import-limits'

// Batch size for Supabase inserts (PostgREST has practical row limits)
const INSERT_BATCH_SIZE = 500

// RAJ-740: bounds for client-supplied message payloads
const MAX_SENDER_LENGTH = 256
const MAX_MESSAGE_LENGTH = 20000

/**
 * RAJ-740: whitelist + bound each message before it reaches the database.
 * Unknown fields are dropped; malformed rows are rejected.
 */
function sanitizeIncomingMessage(
  raw: any
): { sender: string; message: string; timestamp: string; remote_jid?: string; receiving_session_id?: string; is_group?: boolean; group_name?: string; message_id?: string; source_id?: string; conversation_id?: string; source_key?: string; source_name?: string } | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.sender !== 'string' || raw.sender.length === 0) return null
  if (typeof raw.message !== 'string') return null
  if (typeof raw.timestamp !== 'string' && typeof raw.timestamp !== 'number') return null

  return {
    sender: raw.sender.slice(0, MAX_SENDER_LENGTH),
    message: raw.message.slice(0, MAX_MESSAGE_LENGTH),
    // Keep the original WhatsApp-format string when it isn't ISO-parseable,
    // but bound its length so it can't be used as an injection vector.
    timestamp: safeParseTimestamp(raw.timestamp) ?? String(raw.timestamp).slice(0, 64),
    remote_jid: typeof raw.remote_jid === 'string' ? raw.remote_jid.slice(0, MAX_SENDER_LENGTH) : undefined,
    receiving_session_id: typeof raw.receiving_session_id === 'string' ? raw.receiving_session_id.slice(0, MAX_SENDER_LENGTH) : undefined,
    is_group: typeof raw.is_group === 'boolean' ? raw.is_group : undefined,
    group_name: typeof raw.group_name === 'string' ? raw.group_name.slice(0, MAX_SENDER_LENGTH) : undefined,
    message_id: typeof raw.message_id === 'string' && raw.message_id.length > 0 ? raw.message_id.slice(0, 128) : undefined,
    source_key: typeof raw.source_key === 'string' && raw.source_key.length > 0 ? raw.source_key.slice(0, 256) : undefined,
    source_name: typeof raw.source_name === 'string' && raw.source_name.length > 0 ? raw.source_name.slice(0, 256) : undefined,
    conversation_id: typeof raw.conversation_id === 'string' && raw.conversation_id.length > 0 ? raw.conversation_id.slice(0, 128) : undefined,
  }
}

function deterministicMessageId(m: { sender: string; message: string; timestamp: string; remote_jid?: string }): string {
  // Legacy file-upload path has no stable provider ID — hash the natural key so
  // re-uploads upsert instead of duplicating (idempotent live + file ingest).
  const { createHash } = require('crypto') as typeof import('crypto')
  return 'legacy_' + createHash('sha256')
    .update([m.sender, m.timestamp, m.remote_jid ?? '', m.message].join('|'))
    .digest('hex')
    .slice(0, 32)
}

export interface WhatsAppMessage {
  timestamp: string
  sender: string
  message: string
  remote_jid?: string
  receiving_session_id?: string
  is_group?: boolean
  group_name?: string
  message_id?: string
  source_key?: string
  source_name?: string
  conversation_id?: string
}

export interface ProcessingResult {
  totalMessages: number
  participants: string[]
  dateRange: { start: string; end: string }
  topSenders: { name: string; count: number }[]
  messagesByDay: { date: string; count: number }[]
  keywords: string[]
  sentimentAnalysis: {
    positive: number
    negative: number
    neutral: number
  }
  financialTerms: string[]
}

export interface ProcessWhatsappOptions {
  /**
   * Optional per-project authorization hook, invoked once the projectId has
   * been parsed out of the request body. Return a NextResponse to abort.
   */
  authorizeProject?: (projectId: string) => Promise<NextResponse | null>
}

/**
 * Parse a WhatsApp completion payload (JSON or legacy FormData), persist the
 * messages, and update the project's analysis.
 *
 * Callers MUST have already authenticated the request.
 */
export async function processWhatsappCompletion(
  request: NextRequest,
  options: ProcessWhatsappOptions = {}
): Promise<NextResponse> {
  const supabase = getServiceClient()
  try {
    const contentType = request.headers.get('content-type') || ''

    let projectId: string
    let messages: any[] = []
    let dbAnalysis: any
    let responsePayload: any

    if (contentType.includes('application/json')) {
      const body = await request.json()
      projectId = body.projectId

      const chatData = body.chatData
      messages = body.messages || chatData?.messages || []

      const clientAnalysis = body.analysis || chatData?.analysis || {}
      const totalMessagesCount = body.messages
        ? body.messages.length
        : chatData?.totalMessages || messages.length || 0

      dbAnalysis = {
        participants: clientAnalysis.participants || [],
        dateRange: clientAnalysis.dateRange || { start: '', end: '' },
        sentiment: clientAnalysis.sentimentAnalysis ||
          clientAnalysis.sentiment || { positive: 0, negative: 0, neutral: 100 },
        keywords: clientAnalysis.keywords || [],
        insights: clientAnalysis.insights || [],
      }

      if (!projectId) {
        return NextResponse.json({ error: 'Project ID is required' }, { status: 400 })
      }

      responsePayload = {
        success: true,
        messageCount: totalMessagesCount,
      }
    } else {
      // Legacy FormData fallback
      const formData = await request.formData()
      const file = formData.get('file') as File
      projectId = formData.get('projectId') as string

      if (!file || !projectId) {
        return NextResponse.json(
          { error: 'No file or project ID provided' },
          { status: 400 }
        )
      }

      if (!isValidProjectId(projectId)) {
        return NextResponse.json(
          { error: 'A valid project ID is required' },
          { status: 400 }
        )
      }

      // Process the file on the server
      const text = await file.text()
      const rawMessages = parseWhatsAppChat(text)
      const rawAnalysis = generateComprehensiveAnalysis(rawMessages)

      messages = rawMessages
      dbAnalysis = {
        participants: rawAnalysis.participants,
        dateRange: rawAnalysis.dateRange,
        sentiment: rawAnalysis.sentimentAnalysis,
        keywords: rawAnalysis.keywords,
        insights: generateInsights(rawAnalysis),
      }

      responsePayload = {
        success: true,
        analysis: rawAnalysis,
        messageCount: messages.length,
      }
    }

    // RAJ-740: validate the projectId shape.
    if (!isValidProjectId(projectId)) {
      return NextResponse.json(
        { error: 'A valid project ID is required' },
        { status: 400 }
      )
    }

    if (options.authorizeProject) {
      const authError = await options.authorizeProject(projectId)
      if (authError) return authError
    }

    // RAJ-740: the project must exist before we write rows referencing it.
    if (!isAuthBypassed()) {
      const { data: project, error: projectLookupError } = await supabase
        .from('projects')
        .select('id')
        .eq('id', projectId)
        .maybeSingle()

      if (projectLookupError) throw projectLookupError
      if (!project) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 })
      }
    }

    if (messages.length > MAX_IMPORT_MESSAGES) {
      return NextResponse.json(messageLimitBody(messages.length), { status: 422 })
    }

    // Store messages in Supabase if present (batched insert to avoid PostgREST row limits)
    if (messages.length > 0) {
      const messagesToInsert = []
      const sourcesToUpsert = new Map<string, any>()

      for (const message of messages) {
        const clean = sanitizeIncomingMessage(message)
        if (!clean) {
          return NextResponse.json({ error: 'Invalid message payload' }, { status: 400 })
        }
        
        if (clean.remote_jid) {
          sourcesToUpsert.set(clean.remote_jid, {
            project_id: projectId,
            remote_jid: clean.remote_jid,
            name: clean.group_name || null,
            type: clean.is_group ? 'group' : 'dm'
          })
        }
        if (clean.source_key) {
          sourcesToUpsert.set(clean.source_key, {
            project_id: projectId,
            remote_jid: clean.source_key,
            name: clean.source_name || null,
            type: 'dm'
          })
        }

        const messageId = clean.message_id ?? deterministicMessageId(clean)
        const occurredAt = safeParseTimestamp(clean.timestamp) ?? null
        messagesToInsert.push({
          project_id: projectId,
          sender: clean.sender,
          message: clean.message,
          timestamp: clean.timestamp,
          occurred_at: occurredAt,
          processed: true,
          remote_jid: clean.remote_jid,
          receiving_session_id: clean.receiving_session_id,
          message_id: messageId,
          // Provenance: the sources row is upserted below; source_id is
          // resolved from sourceIdMap before the insert.
          source_id: null as string | null,
          _sourceKey: clean.source_key ?? null,
          conversation_id: clean.conversation_id ?? clean.remote_jid ?? null,
        })
      }

      const sourceIdMap = new Map<string, string>()
      if (sourcesToUpsert.size > 0) {
        const { data: sourcesData, error: sourcesError } = await supabase
          .from('sources')
          .upsert(Array.from(sourcesToUpsert.values()), { onConflict: 'project_id, remote_jid' })
          .select('id, remote_jid')
        
        if (sourcesError) throw sourcesError
        if (sourcesData) {
          for (const src of sourcesData) {
            sourceIdMap.set(src.remote_jid, src.id)
          }
        }
      }

      for (const msg of messagesToInsert) {
        if (msg.remote_jid && sourceIdMap.has(msg.remote_jid)) {
          (msg as any).source_id = sourceIdMap.get(msg.remote_jid)
        } else if ((msg as any)._sourceKey && sourceIdMap.has((msg as any)._sourceKey)) {
          (msg as any).source_id = sourceIdMap.get((msg as any)._sourceKey)
        }
        delete (msg as any)._sourceKey
      }

      // Idempotent upsert in batches of INSERT_BATCH_SIZE — live Baileys sync
      // and re-uploads converge instead of duplicating (unique project_id+message_id).
      for (let i = 0; i < messagesToInsert.length; i += INSERT_BATCH_SIZE) {
        const batch = messagesToInsert.slice(i, i + INSERT_BATCH_SIZE)
        const { error: batchError } = await supabase
          .from('messages')
          .upsert(batch, { onConflict: 'project_id,message_id', ignoreDuplicates: true })

        if (batchError) throw batchError
      }
    }

    // Update project metadata from the DATABASE (not the payload). Runs only for
    // non-empty imports so an empty file cannot wipe counters/metadata.
    if (messages.length > 0) {
      const metaError = await recomputeProjectMetadata(supabase, projectId, dbAnalysis)
      if (metaError) {
        console.error('Failed to update project metadata:', metaError)
        return NextResponse.json({ error: 'Failed to update project metadata' }, { status: 500 })
      }
    }

    // Automatically invalidate stale vector cache and trigger background batch indexing
    try {
      const { invalidateVectorCache } = await import('@/lib/rag/embedder')
      const { invalidateGoldenCache } = await import('@/lib/rag/learning')
      invalidateVectorCache(projectId)
      invalidateGoldenCache(projectId)
      console.log(`[RAG] Invalidated cached vectors and Golden Q&A for project ${projectId} after new upload.`)

      // Spawn non-blocking background batch-indexing worker to pre-warm vectors
      if (typeof window === 'undefined') {
        const { spawn } = await import('child_process')
        const path = await import('path')
        const scriptPath = path.join(process.cwd(), 'scripts', 'batch-index-rag.mjs')
        const child = spawn(process.execPath, [scriptPath, `--projectId=${projectId}`], {
          detached: true,
          stdio: 'ignore'
        })
        child.unref()
        console.log(`[RAG] Detached background batch indexer spawned (PID: ${child.pid}) for project ${projectId}`)
      }
    } catch (cacheErr) {
      console.warn('[RAG] Background indexing trigger warning:', cacheErr)
    }

    // RAJ-759: always respond as JSON, never a request-derived content type.
    return NextResponse.json(responsePayload, {
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('Error processing WhatsApp file:', error)
    return NextResponse.json(
      { error: 'Failed to process file' },
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
}

export function parseWhatsAppChat(text: string): WhatsAppMessage[] {
  const lines = text.split('\n')
  const messages: WhatsAppMessage[] = []

  // Enhanced WhatsApp chat parsing with multiple format support
  const patterns = [
    // [MM/DD/YY, HH:MM:SS AM/PM] Sender: Message or [DD.MM.YYYY, HH:MM:SS]
    /^\[(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4},?\s*\d{1,2}:\d{2}:?\d{0,2}(?:\s*[APap][Mm])?)\]\s*([^:]+):\s*(.+)$/,
    // MM/DD/YY, HH:MM AM/PM - Sender: Message or DD/MM/YYYY, HH:MM - Sender: Message
    /^(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4},?\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?)\s*-\s*([^:]+):\s*(.+)$/,
    // [DD/MM/YYYY, HH:MM] Sender: Message
    /^\[(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4},?\s*\d{1,2}:\d{2})\]\s*([^:]+):\s*(.+)$/,
    // DD.MM.YYYY, HH:MM - Sender: Message
    /^(\d{1,2}\.\d{1,2}\.\d{2,4},?\s*\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*([^:]+):\s*(.+)$/,
  ]

  const sysPatterns = [
    /^\[(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4},?\s*\d{1,2}:\d{2}:?\d{0,2}(?:\s*[APap][Mm])?)\]\s*([^:]+)$/,
    /^(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4},?\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?)\s*-\s*([^:]+)$/,
  ]

  let currentMsg: WhatsAppMessage | null = null

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/[\u200e\u200f\u202a-\u202e\u200b\u2060\u00ad\ufeff]/g, '')
      .replace(/[\u202f\u00a0]/g, ' ')
      .trim()
    if (!line) continue

    let matched = false
    for (const pattern of patterns) {
      const match = line.match(pattern)
      if (match) {
        if (currentMsg) {
          messages.push(currentMsg)
        }
        currentMsg = {
          timestamp: match[1],
          sender: match[2].trim(),
          message: match[3].trim(),
        }
        matched = true
        break
      }
    }

    if (!matched) {
      for (const sysPattern of sysPatterns) {
        const sysMatch = line.match(sysPattern)
        if (sysMatch) {
          if (currentMsg) {
            messages.push(currentMsg)
          }
          currentMsg = {
            timestamp: sysMatch[1],
            sender: 'System',
            message: sysMatch[2].trim(),
          }
          matched = true
          break
        }
      }
    }

    if (!matched && currentMsg) {
      // Multi-line continuation
      currentMsg.message += '\n' + line
    }
  }

  if (currentMsg) {
    messages.push(currentMsg)
  }

  return messages
}

export function generateComprehensiveAnalysis(
  messages: WhatsAppMessage[]
): ProcessingResult {
  const participants = Array.from(new Set(messages.map((m) => m.sender))).filter((s) => s !== 'System')

  // O(n) single-pass sender counting (was O(n²) with filter per participant)
  const senderCountMap = new Map<string, number>()
  for (const msg of messages) {
    senderCountMap.set(msg.sender, (senderCountMap.get(msg.sender) || 0) + 1)
  }
  const senderCounts = Array.from(senderCountMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)

  // Date range analysis
  const dates = messages.map((m) => m.timestamp).filter(Boolean)
  const dateRange =
    dates.length > 0
      ? { start: dates[0], end: dates[dates.length - 1] }
      : { start: '', end: '' }

  // Advanced keyword extraction
  const allText = messages
    .map((m) => m.message)
    .join(' ')
    .toLowerCase()
  const words = allText
    .split(/\s+/)
    .filter(
      (word) =>
        word.length > 3 &&
        !['this', 'that', 'with', 'have', 'will', 'from', 'they', 'been', 'were', 'said'].includes(
          word
        )
    )

  const wordCounts = words.reduce((acc, word) => {
    acc[word] = (acc[word] || 0) + 1
    return acc
  }, {} as Record<string, number>)

  const keywords = Object.entries(wordCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 20)
    .map(([word]) => word)

  // Financial terms detection
  const financialKeywords = [
    'payment', 'money', 'paid', 'pay', 'cost', 'price', 'expense', 'budget',
    'invoice', 'bill', 'dollar', 'rupee', 'euro', 'pound', 'yen', 'crypto',
    'bank', 'account', 'transfer', 'loan', 'debt', 'credit', 'finance',
    'upfront', '24000', '$24,000', 'thousand',
  ]

  const financialTerms = financialKeywords.filter((term) =>
    allText.includes(term.toLowerCase())
  )

  // Basic sentiment analysis (simplified)
  const positiveWords = ['good', 'great', 'awesome', 'amazing', 'love', 'excellent', 'perfect', 'wonderful']
  const negativeWords = ['bad', 'terrible', 'awful', 'hate', 'horrible', 'worst', 'problem', 'issue']

  let positive = 0,
    negative = 0,
    neutral = 0

  messages.forEach((msg) => {
    const msgLower = msg.message.toLowerCase()
    const hasPositive = positiveWords.some((word) => msgLower.includes(word))
    const hasNegative = negativeWords.some((word) => msgLower.includes(word))

    if (hasPositive && !hasNegative) positive++
    else if (hasNegative && !hasPositive) negative++
    else neutral++
  })

  // Messages by day grouping
  const messagesByDay = groupMessagesByDay(messages)

  // Guard against division by zero for empty message arrays
  const total = messages.length || 1

  return {
    totalMessages: messages.length,
    participants,
    dateRange,
    topSenders: senderCounts.slice(0, 10),
    messagesByDay,
    keywords,
    sentimentAnalysis: {
      positive: Math.round((positive / total) * 100),
      negative: Math.round((negative / total) * 100),
      neutral: Math.round((neutral / total) * 100),
    },
    financialTerms,
  }
}

function groupMessagesByDay(messages: WhatsAppMessage[]): { date: string; count: number }[] {
  const dayGroups = messages.reduce((acc, msg) => {
    try {
      // Extract date part from timestamp
      const dateMatch = msg.timestamp.match(/^(\d{1,2}\/\d{1,2}\/\d{2,4})/)
      if (dateMatch) {
        const date = dateMatch[1]
        acc[date] = (acc[date] || 0) + 1
      }
    } catch (error) {
      // Skip malformed timestamps
    }
    return acc
  }, {} as Record<string, number>)

  return Object.entries(dayGroups)
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
}

export function generateInsights(analysis: ProcessingResult): string[] {
  const insights: string[] = []

  // Participation insights
  if (analysis.participants.length > 2) {
    insights.push(`This is a group chat with ${analysis.participants.length} participants`)
  } else {
    insights.push('This is a private conversation between 2 people')
  }

  // Activity insights
  const mostActive = analysis.topSenders[0]
  if (mostActive) {
    const percentage = Math.round((mostActive.count / (analysis.totalMessages || 1)) * 100)
    insights.push(
      `${mostActive.name} is the most active participant with ${percentage}% of all messages`
    )
  }

  // Sentiment insights
  if (analysis.sentimentAnalysis.positive > 60) {
    insights.push('The overall conversation tone is very positive')
  } else if (analysis.sentimentAnalysis.negative > 40) {
    insights.push('The conversation contains some negative sentiment')
  }

  // Financial insights
  if (analysis.financialTerms.length > 0) {
    insights.push(`Financial topics discussed: ${analysis.financialTerms.slice(0, 3).join(', ')}`)
  }

  // Activity patterns
  if (analysis.messagesByDay.length > 0) {
    const avgPerDay = Math.round(analysis.totalMessages / analysis.messagesByDay.length)
    insights.push(`Average of ${avgPerDay} messages per day`)
  }

  return insights
}

/**
 * Recompute project metadata from the database after an import.
 * message_count is COUNT(*), date_range is the min/max non-null occurred_at
 * (omitted when unavailable so the previous value is kept), and participants
 * are merged case-insensitively. Returns an error message or null.
 */
export async function recomputeProjectMetadata(
  supabase: any,
  projectId: string,
  dbAnalysis: { sentiment: any; keywords: string[]; insights: string[]; participants: string[] }
): Promise<string | null> {
  const { count: dbMessageCount, error: countError } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('project_id', projectId)

  if (countError || typeof dbMessageCount !== 'number') {
    return 'Failed to count messages'
  }

  const { data: firstOccurred, error: firstError } = await supabase
    .from('messages')
    .select('occurred_at')
    .eq('project_id', projectId)
    .not('occurred_at', 'is', null)
    .order('occurred_at', { ascending: true })
    .limit(1)

  const { data: lastOccurred, error: lastError } = await supabase
    .from('messages')
    .select('occurred_at')
    .eq('project_id', projectId)
    .not('occurred_at', 'is', null)
    .order('occurred_at', { ascending: false })
    .limit(1)

  if (firstError || lastError) {
    return 'Failed to read date range'
  }

  const { data: existingProject, error: projectReadError } = await supabase
    .from('projects')
    .select('participants, analysis')
    .eq('id', projectId)
    .maybeSingle()

  if (projectReadError) {
    return 'Failed to read project metadata'
  }

  let finalAnalysis = {
    sentiment: dbAnalysis.sentiment,
    keywords: dbAnalysis.keywords,
    insights: dbAnalysis.insights,
  }
  if (
    dbAnalysis.keywords.length === 0 &&
    dbAnalysis.insights.length === 0 &&
    existingProject?.analysis &&
    (existingProject.analysis as any).keywords?.length > 0
  ) {
    finalAnalysis = existingProject.analysis as any
  }

  const existingParticipants: string[] = Array.isArray(existingProject?.participants)
    ? (existingProject?.participants as any[]).filter((p): p is string => typeof p === 'string')
    : []
  const participantMap = new Map<string, string>()
  for (const name of [...existingParticipants, ...dbAnalysis.participants]) {
    if (typeof name !== 'string') continue
    const trimmed = name.trim()
    if (!trimmed || trimmed.toLowerCase() === 'system') continue
    const key = trimmed.toLowerCase()
    if (!participantMap.has(key)) participantMap.set(key, trimmed)
  }

  const update: Record<string, unknown> = {
    message_count: dbMessageCount,
    participants: Array.from(participantMap.values()),
    analysis: finalAnalysis,
    updated_at: new Date().toISOString(),
  }

  const firstRow = Array.isArray(firstOccurred) ? firstOccurred[0] : firstOccurred
  const lastRow = Array.isArray(lastOccurred) ? lastOccurred[0] : lastOccurred
  if (firstRow?.occurred_at && lastRow?.occurred_at) {
    update.date_range = { start: firstRow.occurred_at, end: lastRow.occurred_at }
  }

  const { error: projectUpdateError } = await supabase
    .from('projects')
    .update(update)
    .eq('id', projectId)

  return projectUpdateError ? 'Failed to update project metadata' : null
}
