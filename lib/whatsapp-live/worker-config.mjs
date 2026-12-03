/**
 * R5: the live worker belongs to exactly ONE project. Its id comes from
 * WHATHAPPEN_PROJECT_ID, which is now REQUIRED (it used to be an optional part
 * of the webhook triple). No default, no guessing: a missing or malformed id
 * stops the worker at boot.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function requireProjectId(env = process.env) {
  const v = env?.WHATHAPPEN_PROJECT_ID
  if (typeof v !== 'string' || !UUID_RE.test(v)) {
    throw new Error('WHATHAPPEN_PROJECT_ID is required and must be a project uuid. The live worker will not start without it.')
  }
  return v
}

export function bufferRow(projectId, m) {
  return {
    project_id: projectId,
    message_id: `wa_${m.messageId}`,
    session_id: m.sessionId,
    remote_jid: m.remoteJid,
    sender_jid: m.senderJid,
    sender_name: m.senderName.slice(0, 256),
    text: m.text.slice(0, 20000),
    occurred_at: m.timestampIso,
    is_group: m.isGroup,
    group_name: m.groupName ?? null,
  }
}

export const BUFFER_CONFLICT = 'project_id,message_id'
export const STATE_CONFLICT = 'project_id,session_id'
