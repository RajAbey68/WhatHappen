export function requireProjectId(env?: Record<string, string | undefined>): string
export function bufferRow(projectId: string, m: {
  messageId: string; sessionId: string; remoteJid: string; senderJid: string; senderName: string;
  text: string; timestampIso: string; isGroup: boolean; groupName?: string | null
}): Record<string, unknown>
export const BUFFER_CONFLICT: 'project_id,message_id'
export const STATE_CONFLICT: 'project_id,session_id'
