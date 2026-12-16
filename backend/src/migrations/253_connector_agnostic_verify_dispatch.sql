-- Migration 253: Slice D — Make background verification dispatch connector-agnostic
-- (widens dispatch_channel to include 'connector', stores target_harness & execution_config).
-- Replay-safe and idempotent.

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'task_verify_dispatch_requests'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%dispatch_channel%'
  LOOP
    EXECUTE format('ALTER TABLE task_verify_dispatch_requests DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE task_verify_dispatch_requests
  ADD CONSTRAINT chk_tvdr_dispatch_channel
  CHECK (dispatch_channel IN ('connector', 'codex_cli', 'human_only', 'ineligible'));

ALTER TABLE task_verify_dispatch_requests
  ADD COLUMN IF NOT EXISTS target_harness TEXT,
  ADD COLUMN IF NOT EXISTS execution_config JSONB;
