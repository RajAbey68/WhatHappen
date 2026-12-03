-- R4: sync must advance past the first 100 buffered rows.
--
-- Before: POST /api/whatsapp-sync read the oldest `limit` buffer rows every time and
-- never marked them done, so once 100 rows were copied each later press re-read the
-- same 100 and added nothing.
--
-- Now: rows are CLAIMED, copied and MARKED in one transaction by this function.
--  * Rows are never deleted. They get processed_at when copied.
--  * A unique-index conflict on messages (project_id, message_id) means the message
--    is already there: that counts as processed.
--  * Any other error leaves the row unprocessed, records attempts + last_error, and
--    after p_max_attempts parks it (parked_at) so one bad row cannot stall the queue.
--    Parked rows are excluded from later runs and stay visible for a human.
--  * Overlapping runs use FOR UPDATE SKIP LOCKED, so two runs never take the same row.
--
-- Depends on R5 (buffer.project_id). NOT applied anywhere by this PR.

SET lock_timeout = '3s';

ALTER TABLE public.whatsapp_live_buffer
  ADD COLUMN IF NOT EXISTS processed_at timestamptz,
  ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS parked_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_live_buffer_pending
  ON public.whatsapp_live_buffer (project_id, remote_jid, occurred_at)
  WHERE processed_at IS NULL AND parked_at IS NULL;

CREATE OR REPLACE FUNCTION public.whatsapp_flush_buffer(
  p_project_id uuid,
  p_remote_jid text,
  p_limit int DEFAULT 100,
  p_max_attempts int DEFAULT 5
)
RETURNS TABLE (claimed int, inserted int, already_present int, failed int, parked int, remaining int)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  r record;
  v_src uuid;
  v_n int;
  v_attempts int;
  c_claimed int := 0;
  c_inserted int := 0;
  c_already int := 0;
  c_failed int := 0;
  c_parked int := 0;
BEGIN
  IF p_project_id IS NULL OR p_remote_jid IS NULL THEN
    RAISE EXCEPTION 'whatsapp_flush_buffer: project and chat are required';
  END IF;
  p_limit := least(greatest(coalesce(p_limit, 100), 1), 500);
  p_max_attempts := greatest(coalesce(p_max_attempts, 5), 1);

  FOR r IN
    SELECT * FROM public.whatsapp_live_buffer b
    WHERE b.project_id = p_project_id
      AND b.remote_jid = p_remote_jid
      AND b.processed_at IS NULL
      AND b.parked_at IS NULL
    ORDER BY b.occurred_at ASC, b.id ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    c_claimed := c_claimed + 1;
    BEGIN
      -- Look up the source first. Only insert when it is missing, and never UPDATE it:
      -- an upsert-update would row-lock the shared source until this transaction ends and
      -- make overlapping runs on the same chat wait for each other.
      SELECT s.id INTO v_src FROM public.sources s
       WHERE s.project_id = p_project_id AND s.remote_jid = p_remote_jid;
      IF v_src IS NULL THEN
        INSERT INTO public.sources (project_id, remote_jid, name, type)
        VALUES (p_project_id, p_remote_jid, r.group_name, CASE WHEN r.is_group THEN 'group' ELSE 'dm' END)
        ON CONFLICT (project_id, remote_jid) DO NOTHING;
        SELECT s.id INTO v_src FROM public.sources s
         WHERE s.project_id = p_project_id AND s.remote_jid = p_remote_jid;
      END IF;

      INSERT INTO public.messages
        (project_id, sender, message, "timestamp", occurred_at, processed, remote_jid, message_id, source_id, receiving_session_id)
      VALUES
        (p_project_id, left(r.sender_name, 256), left(r.text, 20000),
         to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000+00:00"'),
         r.occurred_at, true, r.remote_jid, r.message_id, v_src, r.session_id)
      ON CONFLICT (project_id, message_id) DO NOTHING;
      GET DIAGNOSTICS v_n = ROW_COUNT;

      IF v_n = 1 THEN c_inserted := c_inserted + 1; ELSE c_already := c_already + 1; END IF;

      UPDATE public.whatsapp_live_buffer
         SET processed_at = now(), last_error = NULL
       WHERE id = r.id;
    EXCEPTION
    WHEN lock_not_available OR deadlock_detected OR serialization_failure THEN
      -- 55P03 / 40P01 / 40001 are contention, not bad data. Re-raise so the whole call fails and the
      -- caller retries; never burn an attempt on a healthy row.
      RAISE;
    WHEN OTHERS THEN
      -- Real data error. The sub-transaction undid this row's partial writes. Record the failure.
      v_attempts := r.attempts + 1;
      UPDATE public.whatsapp_live_buffer
         SET attempts = v_attempts,
             last_error = left(SQLERRM, 500),
             parked_at = CASE WHEN v_attempts >= p_max_attempts THEN now() ELSE NULL END
       WHERE id = r.id;
      c_failed := c_failed + 1;
      IF v_attempts >= p_max_attempts THEN c_parked := c_parked + 1; END IF;
    END;
  END LOOP;

  RETURN QUERY
    SELECT c_claimed, c_inserted, c_already, c_failed, c_parked,
      (SELECT count(*)::int FROM public.whatsapp_live_buffer b
        WHERE b.project_id = p_project_id AND b.remote_jid = p_remote_jid
          AND b.processed_at IS NULL AND b.parked_at IS NULL);
END;
$$;

-- Server-side only: the route calls this with the service role after its project-token check.
REVOKE ALL ON FUNCTION public.whatsapp_flush_buffer(uuid, text, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.whatsapp_flush_buffer(uuid, text, int, int) FROM anon;
REVOKE ALL ON FUNCTION public.whatsapp_flush_buffer(uuid, text, int, int) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_flush_buffer(uuid, text, int, int) TO service_role;
