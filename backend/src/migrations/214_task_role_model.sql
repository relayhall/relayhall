-- 214_task_role_model.sql — Task Role Model v1.4 (E1113, f069a303, E974-E977, E1032, E1057, E1086).

-- 1. Creator immutability + Account Owner shape backstop + Project owner preservation (Q9 A)
CREATE OR REPLACE FUNCTION relayhall_task_role_invariants() RETURNS trigger AS $$
DECLARE owner_row RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.creator_principal_id IS NOT NULL
     AND NEW.creator_principal_id IS DISTINCT FROM OLD.creator_principal_id
     AND NEW.creator_principal_id IS NOT NULL THEN
    RAISE EXCEPTION 'tasks.creator_principal_id is immutable once recorded'
      USING ERRCODE = '23514', CONSTRAINT = 'tasks_creator_immutable';
  END IF;
  IF NEW.account_owner_principal_id IS NOT NULL THEN
    SELECT kind, status, parent_principal_id, legacy_identity INTO owner_row FROM principals WHERE id = NEW.account_owner_principal_id;
    IF NOT FOUND OR owner_row.status <> 'active'
       OR NOT ((owner_row.kind = 'human' AND owner_row.parent_principal_id IS NULL AND NOT owner_row.legacy_identity)
               OR (owner_row.kind = 'group' AND EXISTS (SELECT 1 FROM groups g WHERE g.id = NEW.account_owner_principal_id))) THEN
      RAISE EXCEPTION 'Task account_owner_principal_id must be an active person Account or active Group principal'
        USING ERRCODE = '23514', CONSTRAINT = 'tasks_account_owner_shape';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_tasks_role_invariants ON tasks;
CREATE TRIGGER trg_tasks_role_invariants
  BEFORE INSERT OR UPDATE OF creator_principal_id, account_owner_principal_id ON tasks
  FOR EACH ROW EXECUTE FUNCTION relayhall_task_role_invariants();

CREATE OR REPLACE FUNCTION relayhall_project_owner_required_by_tasks() RETURNS trigger AS $$
BEGIN
  IF OLD.owner_principal_id IS NOT NULL AND NEW.owner_principal_id IS NULL
     AND EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = NEW.id AND t.account_owner_principal_id IS NULL) THEN
    RAISE EXCEPTION 'projects.owner_principal_id cannot be cleared while Tasks depend on it as effective owner'
      USING ERRCODE = '23514', CONSTRAINT = 'projects_owner_required_by_tasks';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_projects_owner_required_by_tasks ON projects;
CREATE TRIGGER trg_projects_owner_required_by_tasks
  BEFORE UPDATE OF owner_principal_id ON projects
  FOR EACH ROW EXECUTE FUNCTION relayhall_project_owner_required_by_tasks();

-- 2. Optional & Inherited Shepherd, Q5 A Defaults, Q7 A creator_source Backfill, Q4 A 7-Value Effort
DROP TRIGGER IF EXISTS trg_tasks_shepherd_fallback ON tasks;
ALTER TABLE tasks ALTER COLUMN shepherd_principal_id DROP NOT NULL;
ALTER TABLE task_assignments ALTER COLUMN shepherd_principal_id DROP NOT NULL;

ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_shepherd_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL;
ALTER TABLE phases ADD COLUMN IF NOT EXISTS default_shepherd_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_projects_default_shepherd_principal
  ON projects (default_shepherd_principal_id) WHERE default_shepherd_principal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_phases_default_shepherd_principal
  ON phases (default_shepherd_principal_id) WHERE default_shepherd_principal_id IS NOT NULL;

ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_max_run_retries INTEGER NOT NULL DEFAULT 3 CHECK (default_max_run_retries BETWEEN 0 AND 20);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS stall_timeout_minutes INTEGER NOT NULL DEFAULT 30 CHECK (stall_timeout_minutes BETWEEN 1 AND 1440);
ALTER TABLE phases ADD COLUMN IF NOT EXISTS stall_timeout_minutes INTEGER CHECK (stall_timeout_minutes IS NULL OR stall_timeout_minutes BETWEEN 1 AND 1440);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS shepherd_source TEXT
  CHECK (shepherd_source IS NULL OR shepherd_source IN ('explicit', 'inherited-phase', 'inherited-project'));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS creator_source TEXT;
UPDATE tasks SET creator_source = 'unknown' WHERE creator_source IS NULL;
ALTER TABLE tasks ALTER COLUMN creator_source SET DEFAULT 'unknown';
ALTER TABLE tasks ALTER COLUMN creator_source SET NOT NULL;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_creator_source_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_creator_source_check
  CHECK (creator_source IN ('ui', 'rest', 'mcp', 'cli', 'blueprint', 'webhook_intake', 'api', 'unknown'));

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_thinking_budget_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_thinking_budget_check
  CHECK (thinking_budget IS NULL OR thinking_budget IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));

CREATE OR REPLACE FUNCTION relayhall_default_shepherd_fitness() RETURNS trigger AS $$
DECLARE p_row RECORD;
BEGIN
  IF NEW.default_shepherd_principal_id IS NULL THEN RETURN NEW; END IF;
  SELECT kind, status, bound_task_id, legacy_identity INTO p_row FROM principals WHERE id = NEW.default_shepherd_principal_id;
  IF NOT FOUND OR p_row.status <> 'active' OR p_row.kind NOT IN ('human', 'service')
     OR p_row.bound_task_id IS NOT NULL OR p_row.legacy_identity THEN
    RAISE EXCEPTION 'Default Shepherd must be an active person Account or Service/Connector principal'
      USING ERRCODE = '23514', CONSTRAINT = 'default_shepherd_fitness';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_projects_default_shepherd ON projects;
CREATE TRIGGER trg_projects_default_shepherd
  BEFORE INSERT OR UPDATE OF default_shepherd_principal_id ON projects
  FOR EACH ROW EXECUTE FUNCTION relayhall_default_shepherd_fitness();

DROP TRIGGER IF EXISTS trg_phases_default_shepherd ON phases;
CREATE TRIGGER trg_phases_default_shepherd
  BEFORE INSERT OR UPDATE OF default_shepherd_principal_id ON phases
  FOR EACH ROW EXECUTE FUNCTION relayhall_default_shepherd_fitness();

-- 3. Named Human Assignee (AZ-S7 amendment), Dual Retry Budgets & Advisory Stalled Signal
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS intended_assignee_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_tasks_intended_assignee_principal
  ON tasks (intended_assignee_principal_id) WHERE intended_assignee_principal_id IS NOT NULL;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_intended_assignee_verifier_separation;
ALTER TABLE tasks ADD CONSTRAINT tasks_intended_assignee_verifier_separation
  CHECK (intended_assignee_principal_id IS NULL OR verifier_principal_id IS NULL OR intended_assignee_principal_id <> verifier_principal_id);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS run_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (run_attempt_count >= 0);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS max_run_retries INTEGER NOT NULL DEFAULT 3 CHECK (max_run_retries BETWEEN 0 AND 20);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS possibly_stalled_at TIMESTAMPTZ;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS possibly_stalled_reason TEXT
  CHECK (possibly_stalled_reason IS NULL OR possibly_stalled_reason IN ('lease_expired', 'activity_stale'));

-- 4. Server-Written-Rows-Only Guard Enforcement on task_stream_entries (E1113 / E1086)
-- Per E1113: pre-migration rows remain server_written = FALSE so they NEVER let
-- a same-Connector verifier Agent approve. Only server code paths set TRUE.
ALTER TABLE task_stream_entries ADD COLUMN IF NOT EXISTS server_written BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS ix_task_stream_server_written_events
  ON task_stream_entries (task_id, event_type, stream_offset DESC)
  WHERE server_written = TRUE;

-- 5. Per-Role Execution Profiles (implementer | shepherd | verifier; Q4 A 7-value effort)
CREATE TABLE IF NOT EXISTS task_role_profiles (
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('implementer', 'shepherd', 'verifier')),
  service_id UUID REFERENCES services(id) ON DELETE RESTRICT,
  descriptor_version INTEGER CHECK (descriptor_version IS NULL OR descriptor_version >= 1),
  unit_ref TEXT CHECK (unit_ref IS NULL OR unit_ref ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
  model TEXT CHECK (model IS NULL OR char_length(model) <= 128),
  effort TEXT CHECK (effort IS NULL OR effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
  personality_id UUID REFERENCES personalities(id) ON DELETE SET NULL,
  set_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (task_id, role),
  CONSTRAINT task_role_profiles_service_version CHECK (
    (service_id IS NULL AND descriptor_version IS NULL)
    OR (service_id IS NOT NULL AND descriptor_version IS NOT NULL)
  )
);

-- 6. Scope Default Role Profiles (Project / Phase) with Polymorphic Existence & Cleanup Triggers (TRM-B2)
CREATE TABLE IF NOT EXISTS scope_default_role_profiles (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('project', 'phase')),
  scope_id UUID NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('shepherd', 'verifier')),
  service_id UUID REFERENCES services(id) ON DELETE RESTRICT,
  descriptor_version INTEGER CHECK (descriptor_version IS NULL OR descriptor_version >= 1),
  unit_ref TEXT CHECK (unit_ref IS NULL OR unit_ref ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
  model TEXT CHECK (model IS NULL OR char_length(model) <= 128),
  effort TEXT CHECK (effort IS NULL OR effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
  personality_id UUID REFERENCES personalities(id) ON DELETE SET NULL,
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope_type, scope_id, role),
  CONSTRAINT scope_default_role_profiles_service_version CHECK (
    (service_id IS NULL AND descriptor_version IS NULL)
    OR (service_id IS NOT NULL AND descriptor_version IS NOT NULL)
  )
);

CREATE OR REPLACE FUNCTION relayhall_scope_default_role_profile_target() RETURNS trigger AS $$
BEGIN
  IF NEW.scope_type = 'project' AND NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.scope_id) THEN
    RAISE EXCEPTION 'scope_default_role_profiles project % does not exist', NEW.scope_id
      USING ERRCODE = '23503', CONSTRAINT = 'scope_default_role_profiles_target';
  ELSIF NEW.scope_type = 'phase' AND NOT EXISTS (SELECT 1 FROM phases WHERE id = NEW.scope_id) THEN
    RAISE EXCEPTION 'scope_default_role_profiles phase % does not exist', NEW.scope_id
      USING ERRCODE = '23503', CONSTRAINT = 'scope_default_role_profiles_target';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_scope_default_role_profiles_target ON scope_default_role_profiles;
CREATE TRIGGER trg_scope_default_role_profiles_target
  BEFORE INSERT OR UPDATE OF scope_type, scope_id ON scope_default_role_profiles
  FOR EACH ROW EXECUTE FUNCTION relayhall_scope_default_role_profile_target();

CREATE OR REPLACE FUNCTION relayhall_cleanup_scope_default_role_profiles() RETURNS trigger AS $$
BEGIN
  DELETE FROM scope_default_role_profiles WHERE scope_type = TG_ARGV[0] AND scope_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_projects_cleanup_scope_default_role_profiles ON projects;
CREATE TRIGGER trg_projects_cleanup_scope_default_role_profiles
  AFTER DELETE ON projects FOR EACH ROW EXECUTE FUNCTION relayhall_cleanup_scope_default_role_profiles('project');

DROP TRIGGER IF EXISTS trg_phases_cleanup_scope_default_role_profiles ON phases;
CREATE TRIGGER trg_phases_cleanup_scope_default_role_profiles
  AFTER DELETE ON phases FOR EACH ROW EXECUTE FUNCTION relayhall_cleanup_scope_default_role_profiles('phase');
