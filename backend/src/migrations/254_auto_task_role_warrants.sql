-- Migration 254: Task 6b8cd289 — Auto-Warrants for Task Worker, Shepherd, and Verifier roles.
-- Forward-only and replay-safe/idempotent.

ALTER TABLE warrants
  ADD COLUMN IF NOT EXISTS auto_managed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS auto_task_id UUID NULL REFERENCES tasks(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS auto_role TEXT NULL;

ALTER TABLE warrants DROP CONSTRAINT IF EXISTS warrants_auto_role_ck;
ALTER TABLE warrants
  ADD CONSTRAINT warrants_auto_role_ck
  CHECK (auto_role IS NULL OR auto_role IN ('implementer', 'shepherd', 'verifier'));

ALTER TABLE warrants DROP CONSTRAINT IF EXISTS warrants_auto_managed_fields_ck;
ALTER TABLE warrants
  ADD CONSTRAINT warrants_auto_managed_fields_ck CHECK (
    (auto_managed = FALSE AND auto_task_id IS NULL AND auto_role IS NULL)
    OR (auto_managed = TRUE AND auto_task_id IS NOT NULL AND auto_role IS NOT NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_warrants_auto_active
  ON warrants (auto_task_id, auto_role, holder_principal_id)
  WHERE auto_managed = TRUE AND status = 'active';

CREATE INDEX IF NOT EXISTS idx_warrants_auto_active_task
  ON warrants (auto_task_id)
  WHERE auto_managed = TRUE AND status = 'active';
