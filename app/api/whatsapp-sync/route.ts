import { NextRequest, NextResponse } from 'next/server'
import { getServiceClient } from '@/lib/auth'
import { workerHealth, STALE_AFTER_MS } from '@/lib/whatsapp-live/heartbeat.mjs'
import { PROJECT_TOKEN_HEADER, isAuthBypassed, isValidProjectId, requireProjectAccess } from '@/lib/api-auth'

export const maxDuration = 120
const SYNC_BATCH = 500

function authed(request: NextRequest) {
  return (
    isAuthBypassed() ||
    request.headers.has(PROJECT_TOKEN_HEADER) ||
    request.headers.get('authorization')?.startsWith('Bearer ')
  )
}

/**
 * GET ?projectId= — live-sync status: worker heartbeat, lockout state, groups,
 * and per-chat buffered counts. Project-scoped auth (same gate as in-app upload).
 */
export async function GET(request: NextRequest) {
  const projectId = new URL(request.url).searchParams.get('projectId') ?? ''
  if (!isValidProjectId(projectId)) {
    return NextResponse.json({ error: 'Invalid projectId' }, { status: 400 })
  }
  if (!authed(request)) {
    return NextResponse.json({ error: 'Unauthorized: missing project access token' }, { status: 401 })
  }
  const denied = await requireProjectAccess(request, projectId)
  if (denied) return denied

  const supabase = getServiceClient()
  const [{ data: state }, { data: recent }] = await Promise.all([
    supabase.from('whatsapp_sync_state')
      .select('session_id, phone, status, last_seen_at, last_heartbeat_at, groups, locked_out_until, updated_at')
      .eq('project_id', projectId), // R5: never list other projects' workers
    supabase.from('whatsapp_live_buffer')
      .select('remote_jid, group_name, is_group, occurred_at')
      .eq('project_id', projectId) // R5
      .order('occurred_at', { ascending: false })
      .limit(2000),
  ])

  const chats = new Map<string, { remoteJid: string; groupName: string | null; isGroup: boolean; buffered: number; latest: string | null }>()
  for (const r of recent ?? []) {
    const cur = chats.get(r.remote_jid) ?? { remoteJid: r.remote_jid, groupName: r.group_name, isGroup: r.is_group, buffered: 0, latest: null }
    cur.buffered++
    if (!cur.latest) cur.latest = r.occurred_at
    chats.set(r.remote_jid, cur)
  }

  return NextResponse.json({
    // R2: staleness is computed here, at read time, from last_heartbeat_at (stale after STALE_AFTER_MS).
    // Auth is the same project gate as above (project token or bearer + requireProjectAccess).
    staleAfterSeconds: STALE_AFTER_MS / 1000,
    live: (state ?? []).some((w) => workerHealth(w).live),
    workers: (state ?? []).map((w) => ({ ...w, ...workerHealth(w) })),
    chats: [...chats.values()].sort((a, b) => (b.latest ?? '').localeCompare(a.latest ?? '')),
  })
}

/**
 * POST { projectId, remoteJid, limit? } — flush buffered rows for one chat into
 * messages via idempotent upsert (default 100, max 500). Small-volume path;
 * large volumes use the zip export/upload flow.
 */
export async function POST(request: NextRequest) {
  if (!authed(request)) {
    return NextResponse.json({ error: 'Unauthorized: missing project access token' }, { status: 401 })
  }
  let body: any
  try { body = await request.json() } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const { projectId, remoteJid, limit } = body ?? {}
  if (!isValidProjectId(projectId)) {
    return NextResponse.json({ error: 'Invalid projectId' }, { status: 400 })
  }
  if (typeof remoteJid !== 'string' || !remoteJid.includes('@')) {
    return NextResponse.json({ error: 'Invalid remoteJid' }, { status: 400 })
  }
  const denied = await requireProjectAccess(request, projectId)
  if (denied) return denied

  const take = Math.min(Math.max(Number(limit) || 100, 1), SYNC_BATCH)
  const supabase = getServiceClient()
  // R4: claim + copy + mark processed in ONE transaction (see migration
  // 20261203_0002). Rows are never deleted; a unique conflict counts as processed;
  // a failing row is retried then parked so it cannot stall later runs.
  const { data, error } = await supabase.rpc('whatsapp_flush_buffer', {
    p_project_id: projectId,
    p_remote_jid: remoteJid,
    p_limit: take,
  })
  if (error) return NextResponse.json({ error: 'Sync failed' }, { status: 500 })
  const r = (Array.isArray(data) ? data[0] : data) ?? {}
  const synced = (r.inserted ?? 0) + (r.already_present ?? 0)
  return NextResponse.json({
    synced,
    total: r.claimed ?? 0,
    inserted: r.inserted ?? 0,
    alreadyPresent: r.already_present ?? 0,
    failed: r.failed ?? 0,
    parked: r.parked ?? 0,
    remaining: r.remaining ?? 0,
    remoteJid,
  })
}
