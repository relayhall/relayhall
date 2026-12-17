-- Migration 263: Task 572888df — Eligible Groups across Worker/Shepherd/Verifier and Default Role Profile Warrants.
-- Forward-only and replay-safe/idempotent.

-- 1. Subtask 2087778: Default scope role profiles carry optional named Warrant (NULL = Auto).
ALTER TABLE scope_default_role_profiles
  ADD COLUMN IF NOT EXISTS warrant_id UUID REFERENCES warrants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ix_scope_default_role_profiles_warrant
  ON scope_default_role_profiles (warrant_id)
  WHERE warrant_id IS NOT NULL;

-- 2. Subtask 2087776: Admit active Group principals alongside parentless human Accounts
--    and Service/Connector principals on Default Shepherd & Default Verifier, matching Default Worker.
CREATE OR REPLACE FUNCTION relayhall_default_shepherd_fitness() RETURNS trigger AS $$
DECLARE p_row RECORD;
BEGIN
  IF NEW.default_shepherd_principal_id IS NULL THEN RETURN NEW; END IF;
  SELECT kind, status, parent_principal_id, bound_task_id, legacy_identity
    INTO p_row
    FROM principals
   WHERE id = NEW.default_shepherd_principal_id;
  IF NOT FOUND
     OR p_row.status <> 'active'
     OR p_row.bound_task_id IS NOT NULL
     OR p_row.legacy_identity
     OR NOT (
       (p_row.kind = 'human' AND p_row.parent_principal_id IS NULL)
       OR p_row.kind = 'service'
       OR p_row.kind = 'group'
     ) THEN
    RAISE EXCEPTION 'Default Shepherd must be an active person Account, active Group, or Service/Connector principal'
      USING ERRCODE = '23514', CONSTRAINT = 'default_shepherd_fitness';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION refuse_unfit_default_verifier() RETURNS trigger AS $$
DECLARE
  candidate RECORD;
BEGIN
  IF NEW.default_verifier_principal_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT kind, legacy_identity INTO candidate FROM principals WHERE id = NEW.default_verifier_principal_id;
  IF FOUND AND candidate.kind = 'agent' AND NOT COALESCE(candidate.legacy_identity, FALSE) THEN
    RAISE EXCEPTION 'an Agent is bound to one Task: %.default_verifier_principal_id cannot name one', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3. Subtask 2087776: Task Shepherd and Verifier admit active Group principals while
--    owner_principal_id (active claimant) and creator_principal_id continue refusing Groups.
DROP TRIGGER IF EXISTS trg_tasks_unassignable_group_principal ON tasks;
CREATE TRIGGER trg_tasks_unassignable_group_principal
  BEFORE INSERT OR UPDATE OF owner_principal_id, creator_principal_id ON tasks
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor(
    'owner_principal_id', 'creator_principal_id');
