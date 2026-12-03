/**
 * R6: outbound WhatsApp sending is OFF unless explicitly enabled.
 *
 * Fail-closed: only the exact string "true" in WHATHAPPEN_SEND_ENABLED enables it.
 * Anything else (unset, "TRUE", "1", " true", "yes") is OFF.
 *
 * This module is the ONLY place allowed to call manager.sendText(). Every send
 * path (queue route, outbox drain, any future caller) must go through
 * guardedSendText(). __tests__/whatsapp-live/send-gate.test.ts fails the build if a
 * raw sendText(, sendMessage( or relayMessage( call appears anywhere else.
 */
export const SEND_FLAG = 'WHATHAPPEN_SEND_ENABLED'

export function isSendEnabled(env = process.env) {
  return env?.[SEND_FLAG] === 'true'
}

export class SendDisabledError extends Error {
  constructor() {
    super(`Outbound WhatsApp sending is disabled (set ${SEND_FLAG}=true to enable).`)
    this.name = 'SendDisabledError'
  }
}

export function assertSendEnabled(env = process.env) {
  if (!isSendEnabled(env)) throw new SendDisabledError()
}

export async function guardedSendText(manager, jid, text, env = process.env) {
  assertSendEnabled(env)
  return manager.sendText(null, jid, text)
}
