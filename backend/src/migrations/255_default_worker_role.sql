-- Migration 255: Task 572888df — Default Worker (implementer) on Projects, Phases, and scope_default_role_profiles.
-- Forward-only and replay-safe/idempotent.

DO $$
DECLARE
  con_name text;
BEGIN
  FOR con_name IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = r.relnamespace
     WHERE n.nspname = 'public'
       AND r.relname = 'scope_default_role_profiles'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ~* '\yrole\y'
  LOOP
    EXECUTE format('ALTER TABLE scope_default_role_profiles DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;
END $$;

ALTER TABLE scope_default_role_profiles
  ADD CONSTRAINT scope_default_role_profiles_role_check
  CHECK (role IN ('implementer', 'shepherd', 'verifier'));

ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_worker_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL;
ALTER TABLE phases ADD COLUMN IF NOT EXISTS default_worker_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ix_projects_default_worker_principal
  ON projects (default_worker_principal_id) WHERE default_worker_principal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_phases_default_worker_principal
  ON phases (default_worker_principal_id) WHERE default_worker_principal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION relayhall_default_worker_fitness() RETURNS trigger AS $$
DECLARE p_row RECORD;
BEGIN
  IF NEW.default_worker_principal_id IS NULL THEN RETURN NEW; END IF;
  SELECT kind, status, parent_principal_id, bound_task_id, legacy_identity
    INTO p_row
    FROM principals
   WHERE id = NEW.default_worker_principal_id;
  IF NOT FOUND
     OR p_row.status <> 'active'
     OR p_row.bound_task_id IS NOT NULL
     OR p_row.legacy_identity
     OR NOT (
       (p_row.kind = 'human' AND p_row.parent_principal_id IS NULL)
       OR p_row.kind = 'service'
       OR p_row.kind = 'group'
     ) THEN
    RAISE EXCEPTION 'Default Worker must be an active person Account, active Group, or Service/Connector principal'
      USING ERRCODE = '23514', CONSTRAINT = 'default_worker_fitness';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_projects_default_worker ON projects;
CREATE TRIGGER trg_projects_default_worker
  BEFORE INSERT OR UPDATE OF default_worker_principal_id ON projects
  FOR EACH ROW EXECUTE FUNCTION relayhall_default_worker_fitness();

DROP TRIGGER IF EXISTS trg_phases_default_worker ON phases;
CREATE TRIGGER trg_phases_default_worker
  BEFORE INSERT OR UPDATE OF default_worker_principal_id ON phases
  FOR EACH ROW EXECUTE FUNCTION relayhall_default_worker_fitness();
