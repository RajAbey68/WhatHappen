// R2: worker liveness. The worker beats every HEARTBEAT_INTERVAL_MS. "Stale" is computed at READ time
// from last_heartbeat_at, so a dead worker cannot leave a stored "open" status that looks healthy.
export const HEARTBEAT_INTERVAL_MS = 30_000
export const STALE_AFTER_MS = 75_000 // 2 missed beats + 15s slack

/** @returns {{ stale: boolean, ageSeconds: number|null, live: boolean }} */
export function workerHealth(row, now = Date.now()) {
  const t = row && row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : NaN
  if (!Number.isFinite(t)) return { stale: true, ageSeconds: null, live: false } // never beat = stale
  const diff = now - t // negative = beat is in the future (clock skew or bad write)
  if (diff < -STALE_AFTER_MS) return { stale: true, ageSeconds: null, live: false }
  const age = Math.max(0, diff)
  const stale = age > STALE_AFTER_MS
  return { stale, ageSeconds: Math.round(age / 1000), live: !stale && row.status === 'open' }
}

/** Pure row builder for the worker's beat upsert. */
export function heartbeatRow(projectId, sess, groups, now = new Date()) {
  const iso = now.toISOString()
  return { project_id: projectId, session_id: sess.id, phone: sess.phone, status: sess.status, groups, last_heartbeat_at: iso, updated_at: iso }
}

/** One beat for every session. Injected deps so it is testable without a WhatsApp session or DB. */
export async function runHeartbeat({ supabase, manager, projectId, conflict, logError = console.error, now = () => new Date() }) {
  try {
    for (const sess of manager.getStatus().sessions) {
      const groups = manager.getGroups(sess.id).map((g) => ({ jid: g.jid, name: g.name, memberCount: g.memberCount }))
      const { error } = await supabase.from('whatsapp_sync_state').upsert(heartbeatRow(projectId, sess, groups, now()), { onConflict: conflict })
      if (error) logError('[live-sync] heartbeat write:', error.message)
    }
  } catch (e) { logError('[live-sync] heartbeat:', e.message) }
}
