-- Migration 220: CC-1 (430db0a2) Content-change channel (D-S3 §3.1, §4; Q1 a E1326, Q11 a E1339)
-- Server-written per-(Task, role, Connector) content consent columns on task_role_namings,
-- per-run claim fingerprint table (task_run_content_fingerprints), and erasure/lifecycle cleanup triggers.
--
-- Strictly additive & replay-safe. No holds or refusals added here (CC-3).
-- Reserved slot 220 in backend/src/migrations/RESERVED.

-- 1. Server-written consent record columns on task_role_namings (created in 219)
ALTER TABLE task_role_namings
  ADD COLUMN IF NOT EXISTS consented_fields JSONB,
  ADD COLUMN IF NOT EXISTS consented_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS consented_at TIMESTAMPTZ;

ALTER TABLE task_role_namings DROP CONSTRAINT IF EXISTS task_role_namings_consented_fields_object_check;
ALTER TABLE task_role_namings ADD CONSTRAINT task_role_namings_consented_fields_object_check
  CHECK (consented_fields IS NULL OR jsonb_typeof(consented_fields) = 'object');

ALTER TABLE task_role_namings DROP CONSTRAINT IF EXISTS task_role_namings_consented_task_only_check;
ALTER TABLE task_role_namings ADD CONSTRAINT task_role_namings_consented_task_only_check
  CHECK (
    target_type = 'task'
    OR (consented_fields IS NULL AND consented_by_principal_id IS NULL AND consented_at IS NULL)
  );

CREATE INDEX IF NOT EXISTS ix_task_role_namings_consented_by
  ON task_role_namings (consented_by_principal_id)
  WHERE consented_by_principal_id IS NOT NULL;

-- 2. Per-run claim fingerprint table (D-S3 §3.4, §4): fingerprints only, never plaintext.
CREATE TABLE IF NOT EXISTS task_run_content_fingerprints (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('implementer', 'shepherd', 'verifier')),
  service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  claimant_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  lease_id UUID REFERENCES task_execution_leases(id) ON DELETE CASCADE,
  sealed_fingerprints JSONB NOT NULL CHECK (jsonb_typeof(sealed_fingerprints) = 'object'),
  sealed_digest TEXT NOT NULL CHECK (sealed_digest ~ '^[0-9a-f]{64}$'),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_task_run_content_fp_task_role
  ON task_run_content_fingerprints (task_id, role, service_id);

CREATE INDEX IF NOT EXISTS ix_task_run_content_fp_active
  ON task_run_content_fingerprints (task_id, claimed_at DESC)
  WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_task_run_content_fp_lease
  ON task_run_content_fingerprints (lease_id)
  WHERE lease_id IS NOT NULL;

-- 3. Cleanup triggers:
--    - Deleting a Task (or Project/Phase) removes polymorphic task_role_namings (and kept text copies).
--    - Switching service_id on a naming row resets stale consent unless replaced in the same statement.
--    - Switching a Connector to 'shared' or transferring its owner clears consent records (§7).
CREATE OR REPLACE FUNCTION relayhall_cleanup_task_role_namings_on_target_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  DELETE FROM task_role_namings
   WHERE target_type = TG_ARGV[0]
     AND target_id = OLD.id;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_cleanup_role_namings ON tasks;
CREATE TRIGGER trg_tasks_cleanup_role_namings
  AFTER DELETE ON tasks
  FOR EACH ROW EXECUTE FUNCTION relayhall_cleanup_task_role_namings_on_target_delete('task');

DROP TRIGGER IF EXISTS trg_projects_cleanup_role_namings ON projects;
CREATE TRIGGER trg_projects_cleanup_role_namings
  AFTER DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION relayhall_cleanup_task_role_namings_on_target_delete('project');

DROP TRIGGER IF EXISTS trg_phases_cleanup_role_namings ON phases;
CREATE TRIGGER trg_phases_cleanup_role_namings
  AFTER DELETE ON phases
  FOR EACH ROW EXECUTE FUNCTION relayhall_cleanup_task_role_namings_on_target_delete('phase');

CREATE OR REPLACE FUNCTION relayhall_reset_consent_on_naming_service_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.service_id IS DISTINCT FROM OLD.service_id
     AND NEW.consented_fields IS NOT DISTINCT FROM OLD.consented_fields THEN
    NEW.consented_fields := NULL;
    NEW.consented_by_principal_id := NULL;
    NEW.consented_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_role_namings_reset_consent ON task_role_namings;
CREATE TRIGGER trg_task_role_namings_reset_consent
  BEFORE UPDATE OF service_id ON task_role_namings
  FOR EACH ROW EXECUTE FUNCTION relayhall_reset_consent_on_naming_service_change();

CREATE OR REPLACE FUNCTION relayhall_clear_consent_on_service_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (NEW.selectability = 'shared' AND OLD.selectability IS DISTINCT FROM 'shared')
     OR (NEW.principal_id IS DISTINCT FROM OLD.principal_id) THEN
    UPDATE task_role_namings
       SET consented_fields = NULL,
           consented_by_principal_id = NULL,
           consented_at = NULL
     WHERE service_id = NEW.id
       AND (consented_fields IS NOT NULL OR consented_by_principal_id IS NOT NULL OR consented_at IS NOT NULL);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_services_clear_consent_on_change ON services;
CREATE TRIGGER trg_services_clear_consent_on_change
  AFTER UPDATE OF selectability, principal_id ON services
  FOR EACH ROW EXECUTE FUNCTION relayhall_clear_consent_on_service_change();

CREATE OR REPLACE FUNCTION relayhall_clear_consent_on_principal_parent_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.parent_principal_id IS DISTINCT FROM OLD.parent_principal_id THEN
    WITH RECURSIVE subtree AS (
      SELECT NEW.id AS id, 0 AS depth
      UNION ALL
      SELECT p.id, s.depth + 1
        FROM principals p
        JOIN subtree s ON p.parent_principal_id = s.id
       WHERE s.depth < 16
    )
    UPDATE task_role_namings n
       SET consented_fields = NULL,
           consented_by_principal_id = NULL,
           consented_at = NULL
      FROM services svc
      JOIN subtree sub ON sub.id = svc.principal_id
     WHERE n.service_id = svc.id
       AND (n.consented_fields IS NOT NULL OR n.consented_by_principal_id IS NOT NULL OR n.consented_at IS NOT NULL);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_principals_clear_consent_on_parent_change ON principals;
CREATE TRIGGER trg_principals_clear_consent_on_parent_change
  AFTER UPDATE OF parent_principal_id ON principals
  FOR EACH ROW EXECUTE FUNCTION relayhall_clear_consent_on_principal_parent_change();
