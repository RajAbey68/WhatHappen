/**
 * WhatHappen Live WhatsApp Sync Worker (Option C1).
 *
 * Runs under PM2 on Hermes-Dev alongside hermes-ingest.
 * Uses @org/baileys-core (extracted from WhatToDo) for session management —
 * lockout protection (401/403/429 -> 24h cooldown) and max-3 reconnect backoff
 * are enforced by the core, never here.
 *
 * Flow: Baileys inbound message -> upsert whatsapp_live_buffer (idempotent)
 *   -> heartbeat whatsapp_sync_state -> optional immediate forward to the
 *   project webhook when WHATHAPPEN_* env maps this chat to a project.
 * The dashboard Sync button (POST /api/whatsapp-sync) flushes buffered rows
 * for one chat into messages (small volumes, <100 default).
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (required),
 *   BAILEYS_AUTH_DIR (default ./memory_data), WHATSAPP_PHONE_NUMBER,
 *   WHATHAPPEN_PROJECT_ID (REQUIRED, the one project this worker feeds),
 *   WHATHAPPEN_WEBHOOK_URL / WHATHAPPEN_WEBHOOK_SECRET (optional immediate-forward pair — both or neither).
 *   WHATHAPPEN_SEND_ENABLED=true enables outbound sending (default OFF, exact "true" only).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { startOutboxDrain } from "../lib/whatsapp-live/outbox-drain.mjs";
import { requireProjectId, bufferRow, BUFFER_CONFLICT, STATE_CONFLICT } from "../lib/whatsapp-live/worker-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../.env.production") });
dotenv.config({ path: path.resolve(__dirname, "../.env.local") });
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("[live-sync] Fatal: NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY required.");
  process.exit(1);
}
const supabase = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const WEBHOOK_URL = process.env.WHATHAPPEN_WEBHOOK_URL;
const WEBHOOK_SECRET = process.env.WHATHAPPEN_WEBHOOK_SECRET;
// R5: required. One worker = one project. Throws (and the worker exits) if unset.
let PROJECT_ID;
try { PROJECT_ID = requireProjectId(); } catch (e) { console.error("[live-sync] Fatal:", e.message); process.exit(1); }
const FORWARD = Boolean(WEBHOOK_URL && WEBHOOK_SECRET);

const { BaileysSessionManager, FilePersistence } = await import("../../baileys-core/dist/index.js");

const authBaseDir = process.env.BAILEYS_AUTH_DIR || path.join(process.cwd(), "memory_data");
const manager = new BaileysSessionManager({
  authBaseDir,
  persistence: new FilePersistence(authBaseDir),
  defaultPhone: (process.env.WHATSAPP_PHONE_NUMBER || "94711730345").replace(/[^0-9]/g, ""),
  onLockout: async ({ sessionId, code, lockedOutUntil }) => {
    await supabase.from("whatsapp_sync_state").upsert({
      project_id: PROJECT_ID, session_id: sessionId, status: "need_manual_relink",
      locked_out_until: lockedOutUntil, updated_at: new Date().toISOString(),
    }, { onConflict: STATE_CONFLICT });
    console.error(`[live-sync] LOCKOUT ${sessionId} code=${code} until=${lockedOutUntil}`);
  },
});

manager.setMessageHandler(async (m) => {
  const messageId = `wa_${m.messageId}`;
  const { error: bufErr } = await supabase.from("whatsapp_live_buffer")
    .upsert(bufferRow(PROJECT_ID, m), { onConflict: BUFFER_CONFLICT, ignoreDuplicates: true });
  if (bufErr) console.error("[live-sync] buffer upsert:", bufErr.message);

  await supabase.from("whatsapp_sync_state").upsert({
    project_id: PROJECT_ID, session_id: m.sessionId, status: "open",
    last_seen_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }, { onConflict: STATE_CONFLICT });

  if (FORWARD) {
    try {
      await fetch(WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-secret": WEBHOOK_SECRET },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          messages: [{
            message_id: messageId, sender: m.senderName, message: m.text,
            timestamp: m.timestampIso, remote_jid: m.remoteJid,
            receiving_session_id: m.sessionId, is_group: m.isGroup, group_name: m.groupName,
          }],
        }),
      });
    } catch (e) { console.error("[live-sync] forward:", e.message); }
  }
});

async function heartbeat() {
  try {
    const s = manager.getStatus();
    for (const sess of s.sessions) {
      await supabase.from("whatsapp_sync_state").upsert({
        project_id: PROJECT_ID, session_id: sess.id, phone: sess.phone, status: sess.status,
        groups: manager.getGroups(sess.id).map((g) => ({ jid: g.jid, name: g.name, memberCount: g.memberCount })),
        updated_at: new Date().toISOString(),
      }, { onConflict: STATE_CONFLICT });
    }
  } catch (e) { console.error("[live-sync] heartbeat:", e.message); }
}

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

await manager.init();
setInterval(heartbeat, 30_000);
// R6: send path is OFF unless WHATHAPPEN_SEND_ENABLED === "true" (exact).
const outboxTimer = startOutboxDrain({ supabase, manager, projectId: PROJECT_ID });
console.log("[live-sync] started. Forward:", FORWARD ? "on" : "buffer-only", "| Send:", outboxTimer ? "ENABLED" : "off");
