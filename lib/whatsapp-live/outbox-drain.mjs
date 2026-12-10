/**
 * Outbox drain, extracted from scripts/whatsapp-live-sync.mjs so it can be
 * tested with fakes. Dependencies are injected: no WhatsApp session or database
 * is created here.
 */
import { guardedSendText, isSendEnabled } from './send-gate.mjs'

export const OUTBOX_POLL_MS = 5000
export const OUTBOX_BATCH = 10

/**
 * Returns the interval handle, or null when sending is disabled (nothing is
 * scheduled, nothing is read from the outbox).
 */
export function startOutboxDrain(deps, { env = process.env, setIntervalFn = setInterval } = {}) {
  if (!isSendEnabled(env)) {
    deps.log?.('[live-sync] outbound send DISABLED (default). Outbox drain not started.')
    return null
  }
  deps.log?.('[live-sync] outbound send ENABLED. Outbox drain started.')
  return setIntervalFn(() => drainOutbox(deps, env), OUTBOX_POLL_MS)
}

export async function drainOutbox({ supabase, manager, projectId, log = console.log, logError = console.error }, env = process.env) {
  if (!isSendEnabled(env)) return { skipped: 'disabled' }
  // R5: a worker only ever drains its own project's rows. No project, no drain.
  if (!projectId) throw new Error('drainOutbox requires projectId')
  try {
    if (manager.getStatus().status !== 'open') return { skipped: 'not-open' }
  } catch { return { skipped: 'status-error' } }
  let rows
  try {
    const { data, error } = await supabase.from('whatsapp_outbox')
      .select('id, to_jid, text, attempts, max_attempts')
      .eq('project_id', projectId).eq('status', 'pending').lte('next_retry_at', new Date().toISOString())
      .order('created_at', { ascending: true }).limit(OUTBOX_BATCH)
    if (error) { logError('[live-sync] outbox read:', error.message); return { skipped: 'read-error' } }
    rows = data ?? []
  } catch (e) { logError('[live-sync] outbox read:', e.message); return { skipped: 'read-error' } }

  let sent = 0
  for (const row of rows) {
    const { error: claimErr } = await supabase.from('whatsapp_outbox')
      .update({ status: 'sending' }).eq('id', row.id).eq('project_id', projectId).eq('status', 'pending')
    if (claimErr) continue
    try {
      await guardedSendText(manager, row.to_jid, row.text, env)
      await supabase.from('whatsapp_outbox')
        .update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', row.id)
      sent++
      log(`[live-sync] sent outbox ${row.id} -> ${row.to_jid}`)
    } catch (e) {
      const attempts = (row.attempts ?? 0) + 1
      const exhausted = attempts >= (row.max_attempts ?? 3)
      await supabase.from('whatsapp_outbox').update({
        status: exhausted ? 'failed' : 'pending',
        attempts,
        last_error: String(e.message ?? e).slice(0, 500),
        next_retry_at: new Date(Date.now() + 60_000 * attempts).toISOString(),
      }).eq('id', row.id)
      logError(`[live-sync] outbox ${row.id} failed (attempt ${attempts}):`, e.message)
    }
  }
  return { sent }
}
