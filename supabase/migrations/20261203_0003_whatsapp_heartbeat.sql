-- R2: dedicated heartbeat timestamp (message traffic also bumps updated_at, so it cannot prove the beat loop is alive).
ALTER TABLE public.whatsapp_sync_state ADD COLUMN IF NOT EXISTS last_heartbeat_at timestamptz;
