-- R5: project separation for the live-sync tables.
--
-- Before: whatsapp_live_buffer and whatsapp_sync_state had no project_id, so any
-- caller with ANY project token could see every worker and every buffered chat.
-- whatsapp_outbox already had project_id NOT NULL; it only needs an RLS policy.
--
-- Backfill rule (fail closed): if either table already holds rows, this migration
-- ABORTS unless the operator names the project that owns them:
--     SET whathappen.backfill_project_id = '<uuid of an existing project>';
-- Production had 0 rows in both tables on 3 Dec 2026 (verified read-only), so no
-- backfill is expected; the guard exists so a surprise row can never be silently
-- assigned to the wrong project.
--
-- The live worker's project comes from env WHATHAPPEN_PROJECT_ID (now required).
--
-- NOT applied anywhere by this PR. Run on a staging copy first.

SET lock_timeout = '3s';

ALTER TABLE public.whatsapp_live_buffer ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE;
ALTER TABLE public.whatsapp_sync_state  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE;

DO $$
DECLARE
  bf_raw text := nullif(current_setting('whathappen.backfill_project_id', true), '');
  bf uuid;
  n_buf bigint;
  n_state bigint;
BEGIN
  SELECT count(*) INTO n_buf   FROM public.whatsapp_live_buffer WHERE project_id IS NULL;
  SELECT count(*) INTO n_state FROM public.whatsapp_sync_state  WHERE project_id IS NULL;
  IF n_buf + n_state = 0 THEN
    RETURN;
  END IF;
  IF bf_raw IS NULL THEN
    RAISE EXCEPTION 'R5 aborted: % buffer row(s) and % sync_state row(s) have no project. Refusing to guess. SET whathappen.backfill_project_id = ''<project uuid>'' (or delete the rows) and re-run.', n_buf, n_state;
  END IF;
  BEGIN
    bf := bf_raw::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'R5 aborted: whathappen.backfill_project_id is not a uuid';
  END;
  IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = bf) THEN
    RAISE EXCEPTION 'R5 aborted: whathappen.backfill_project_id % is not an existing project', bf;
  END IF;
  UPDATE public.whatsapp_live_buffer SET project_id = bf WHERE project_id IS NULL;
  UPDATE public.whatsapp_sync_state  SET project_id = bf WHERE project_id IS NULL;
END $$;

ALTER TABLE public.whatsapp_live_buffer ALTER COLUMN project_id SET NOT NULL;
ALTER TABLE public.whatsapp_sync_state  ALTER COLUMN project_id SET NOT NULL;

-- Uniqueness is now per project (the same WhatsApp message can belong to two projects).
ALTER TABLE public.whatsapp_live_buffer DROP CONSTRAINT IF EXISTS whatsapp_live_buffer_message_id_key;
ALTER TABLE public.whatsapp_live_buffer DROP CONSTRAINT IF EXISTS whatsapp_live_buffer_project_message_key;
ALTER TABLE public.whatsapp_live_buffer ADD CONSTRAINT whatsapp_live_buffer_project_message_key UNIQUE (project_id, message_id);

ALTER TABLE public.whatsapp_sync_state DROP CONSTRAINT IF EXISTS whatsapp_sync_state_pkey;
ALTER TABLE public.whatsapp_sync_state ADD PRIMARY KEY (project_id, session_id);

CREATE INDEX IF NOT EXISTS idx_live_buffer_project_jid ON public.whatsapp_live_buffer (project_id, remote_jid, occurred_at DESC);

-- RLS: same ownership test as the existing messages policy
-- (projects.user_id = auth.uid()). Read-only for signed-in users; all writes stay
-- service-role only (the worker and API routes use the service key, which bypasses RLS).
ALTER TABLE public.whatsapp_live_buffer ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_sync_state  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_outbox      ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users_own_whatsapp_live_buffer" ON public.whatsapp_live_buffer;
DROP POLICY IF EXISTS "users_own_whatsapp_sync_state"  ON public.whatsapp_sync_state;
DROP POLICY IF EXISTS "users_own_whatsapp_outbox"      ON public.whatsapp_outbox;

CREATE POLICY "users_own_whatsapp_live_buffer" ON public.whatsapp_live_buffer FOR SELECT TO authenticated
  USING (project_id IN (SELECT id FROM public.projects WHERE auth.uid() = user_id));
CREATE POLICY "users_own_whatsapp_sync_state" ON public.whatsapp_sync_state FOR SELECT TO authenticated
  USING (project_id IN (SELECT id FROM public.projects WHERE auth.uid() = user_id));
CREATE POLICY "users_own_whatsapp_outbox" ON public.whatsapp_outbox FOR SELECT TO authenticated
  USING (project_id IN (SELECT id FROM public.projects WHERE auth.uid() = user_id));
