export const SEND_FLAG: 'WHATHAPPEN_SEND_ENABLED'
export function isSendEnabled(env?: Record<string, string | undefined>): boolean
export class SendDisabledError extends Error {}
export function assertSendEnabled(env?: Record<string, string | undefined>): void
export function guardedSendText(
  manager: { sendText(sessionId: null, jid: string, text: string): Promise<unknown> },
  jid: string,
  text: string,
  env?: Record<string, string | undefined>
): Promise<unknown>
