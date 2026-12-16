-- Migration 257: Fix auto-managed warrant Task deletion CHECK violation.
--
-- Migration 254 defined `warrants.auto_task_id` with `ON DELETE SET NULL` alongside
-- `warrants_auto_managed_fields_ck`, which required `auto_task_id IS NOT NULL`
-- whenever `auto_managed = TRUE`. Deleting any Task that ever held an
-- auto-managed Warrant triggered `ON DELETE SET NULL` and failed with
-- `DB_CHECK_VIOLATION` (`23514`), even when the Warrant had already been revoked.
--
-- Preserves immutable `auto_managed = TRUE` and `auto_role` metadata on revoked
-- or expired Warrants after their Task is deleted, ensures active/suspended
-- auto-warrants cannot remain active without a Task, and revokes any remaining
-- active/suspended auto-warrants before SQL `DELETE FROM tasks` runs.
-- Forward-only and replay-safe/idempotent.

UPDATE warrants
   SET status = 'revoked',
       revoked_at = COALESCE(revoked_at, NOW()),
       updated_at = NOW()
 WHERE auto_managed = TRUE
   AND auto_task_id IS NULL
   AND status IN ('active', 'suspended');

ALTER TABLE warrants DROP CONSTRAINT IF EXISTS warrants_auto_managed_fields_ck;
ALTER TABLE warrants
  ADD CONSTRAINT warrants_auto_managed_fields_ck CHECK (
    (auto_managed = FALSE AND auto_task_id IS NULL AND auto_role IS NULL)
    OR (
      auto_managed = TRUE
      AND auto_role IS NOT NULL
      AND (auto_task_id IS NOT NULL OR status IN ('revoked', 'expired'))
    )
  );

CREATE OR REPLACE FUNCTION warrants_revoke_auto_on_task_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE warrants
     SET status = CASE WHEN status IN ('active', 'suspended') THEN 'revoked' ELSE status END,
         revoked_at = CASE WHEN status IN ('active', 'suspended') THEN COALESCE(revoked_at, NOW()) ELSE revoked_at END,
         updated_at = NOW(),
         auto_task_id = NULL
   WHERE auto_managed = TRUE
     AND auto_task_id = OLD.id;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_revoke_auto_warrants_before_delete ON tasks;
CREATE TRIGGER trg_tasks_revoke_auto_warrants_before_delete
  BEFORE DELETE ON tasks
  FOR EACH ROW
  EXECUTE FUNCTION warrants_revoke_auto_on_task_delete();
