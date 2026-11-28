-- 197_unified_object_role_grants.sql
-- Card fce79f19: Unified object-scoped role delegation (Owner -> Admin -> Manager -> User).
-- Non-destructive forward migration: public.grants and dormant
-- public.resource_grants remain completely untouched.

-- 1. Blueprint accountable owner column (parity with projects.owner_principal_id & skills.owner_principal_id)
ALTER TABLE public.blueprints
  ADD COLUMN IF NOT EXISTS owner_principal_id UUID REFERENCES public.principals(id);

-- Backfill blueprint owner ONLY when creator is a parentless non-legacy human Account or Group.
-- Blueprints created by Service Connectors or Agents keep owner_principal_id = NULL and are
-- administered by global blueprints:admin until assigned via PUT /blueprints/:id/owner.
UPDATE public.blueprints b
   SET owner_principal_id = b.created_by_principal_id
  FROM public.principals p
 WHERE b.owner_principal_id IS NULL
   AND p.id = b.created_by_principal_id
   AND (
     (p.kind = 'human' AND p.parent_principal_id IS NULL AND NOT p.legacy_identity)
     OR p.kind = 'group'
   );

CREATE INDEX IF NOT EXISTS idx_blueprints_owner_principal_id
  ON public.blueprints(owner_principal_id)
  WHERE owner_principal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.relayhall_blueprint_owner_shape()
RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE
  owner_row RECORD;
BEGIN
  IF NEW.owner_principal_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT kind, parent_principal_id, legacy_identity INTO owner_row
    FROM public.principals WHERE id = NEW.owner_principal_id;
  IF NOT FOUND
     OR NOT ((owner_row.kind = 'human' AND owner_row.parent_principal_id IS NULL
              AND NOT owner_row.legacy_identity)
             OR owner_row.kind = 'group') THEN
    RAISE EXCEPTION 'A Blueprint owner must be a person Account or a Group principal'
      USING ERRCODE = '23514', CONSTRAINT = 'blueprints_owner_shape';
  END IF;
  RETURN NEW;
END
$body$;

DROP TRIGGER IF EXISTS blueprints_owner_shape ON public.blueprints;
CREATE TRIGGER blueprints_owner_shape
  BEFORE INSERT OR UPDATE OF owner_principal_id ON public.blueprints
  FOR EACH ROW EXECUTE FUNCTION public.relayhall_blueprint_owner_shape();

-- 2. Canonical delegated object role grants table
CREATE TABLE IF NOT EXISTS public.object_role_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  object_type TEXT NOT NULL
    CONSTRAINT object_role_grants_object_type_check
    CHECK (object_type IN ('project', 'phase', 'task', 'report', 'skill', 'blueprint')),
  object_id UUID NOT NULL,
  subject_type TEXT NOT NULL
    CONSTRAINT object_role_grants_subject_type_check
    CHECK (subject_type IN ('account', 'group')),
  subject_id UUID NOT NULL REFERENCES public.principals(id) ON DELETE CASCADE,
  role TEXT NOT NULL
    CONSTRAINT object_role_grants_role_check
    CHECK (role IN ('admin', 'manager', 'user')),
  granted_by_principal_id UUID REFERENCES public.principals(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT object_role_grants_expiry_after_create
    CHECK (expires_at IS NULL OR expires_at > created_at),
  CONSTRAINT object_role_grants_unique_subject_per_object
    UNIQUE (object_type, object_id, subject_type, subject_id)
);

-- Lookup index for point & list authorization predicates
CREATE INDEX IF NOT EXISTS idx_object_role_grants_object_lookup
  ON public.object_role_grants (object_type, object_id, role)
  INCLUDE (subject_type, subject_id, expires_at);

-- Lookup index for subject-centric queries
CREATE INDEX IF NOT EXISTS idx_object_role_grants_subject_lookup
  ON public.object_role_grants (subject_type, subject_id, object_type)
  INCLUDE (object_id, role, expires_at);

-- Partial index for finite-horizon expiry checks & diagnostics
CREATE INDEX IF NOT EXISTS idx_object_role_grants_expires_at
  ON public.object_role_grants (expires_at)
  WHERE expires_at IS NOT NULL;

-- Partial index for downstream authored-grants count on Admin/Manager revocation preview
CREATE INDEX IF NOT EXISTS idx_object_role_grants_granted_by
  ON public.object_role_grants (object_type, object_id, granted_by_principal_id)
  WHERE granted_by_principal_id IS NOT NULL;

-- 3. Kernel-enforced subject principal kind & polymorphic target existence guard
CREATE OR REPLACE FUNCTION public.enforce_object_role_grant_integrity()
RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE
  v_kind TEXT;
  v_parent UUID;
  v_legacy BOOLEAN;
  v_exists BOOLEAN;
BEGIN
  SELECT p.kind, p.parent_principal_id, p.legacy_identity
    INTO v_kind, v_parent, v_legacy
    FROM public.principals p
   WHERE p.id = NEW.subject_id;

  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'OBJECT_ROLE_SUBJECT_NOT_FOUND: principal % does not exist', NEW.subject_id
      USING ERRCODE = '23503';
  END IF;

  IF NEW.subject_type = 'account' THEN
    IF v_kind <> 'human' OR v_parent IS NOT NULL OR v_legacy THEN
      RAISE EXCEPTION 'OBJECT_ROLE_ACCOUNT_MUST_BE_HUMAN: subject % (kind=%) is not a parentless human Account', NEW.subject_id, v_kind
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.subject_type = 'group' THEN
    IF v_kind <> 'group' OR NOT EXISTS (SELECT 1 FROM public.groups g WHERE g.id = NEW.subject_id) THEN
      RAISE EXCEPTION 'OBJECT_ROLE_GROUP_INVALID: subject % is not a Group principal', NEW.subject_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  v_exists := CASE NEW.object_type
    WHEN 'project'   THEN EXISTS (SELECT 1 FROM public.projects   WHERE id = NEW.object_id)
    WHEN 'phase'     THEN EXISTS (SELECT 1 FROM public.phases     WHERE id = NEW.object_id)
    WHEN 'task'      THEN EXISTS (SELECT 1 FROM public.tasks      WHERE id = NEW.object_id)
    WHEN 'report'    THEN EXISTS (SELECT 1 FROM public.reports    WHERE id = NEW.object_id)
    WHEN 'skill'     THEN EXISTS (SELECT 1 FROM public.skills     WHERE id = NEW.object_id)
    WHEN 'blueprint' THEN EXISTS (SELECT 1 FROM public.blueprints WHERE id = NEW.object_id)
    ELSE FALSE
  END;

  IF NOT v_exists THEN
    RAISE EXCEPTION 'OBJECT_ROLE_TARGET_NOT_FOUND: % % does not exist', NEW.object_type, NEW.object_id
      USING ERRCODE = '23503';
  END IF;

  RETURN NEW;
END
$body$;

DROP TRIGGER IF EXISTS trg_object_role_grants_integrity ON public.object_role_grants;
CREATE TRIGGER trg_object_role_grants_integrity
  BEFORE INSERT OR UPDATE ON public.object_role_grants
  FOR EACH ROW EXECUTE FUNCTION public.enforce_object_role_grant_integrity();

-- 4. Orphan cleanup trigger when hard-deletable targets are deleted
CREATE OR REPLACE FUNCTION public.cleanup_deleted_object_role_grants()
RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  DELETE FROM public.object_role_grants
   WHERE object_type = TG_ARGV[0]
     AND object_id = OLD.id;
  RETURN OLD;
END
$body$;

DROP TRIGGER IF EXISTS trg_tasks_cleanup_object_role_grants ON public.tasks;
CREATE TRIGGER trg_tasks_cleanup_object_role_grants
  AFTER DELETE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_object_role_grants('task');

DROP TRIGGER IF EXISTS trg_phases_cleanup_object_role_grants ON public.phases;
CREATE TRIGGER trg_phases_cleanup_object_role_grants
  AFTER DELETE ON public.phases
  FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_object_role_grants('phase');

DROP TRIGGER IF EXISTS trg_reports_cleanup_object_role_grants ON public.reports;
CREATE TRIGGER trg_reports_cleanup_object_role_grants
  AFTER DELETE ON public.reports
  FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_object_role_grants('report');

DROP TRIGGER IF EXISTS trg_skills_cleanup_object_role_grants ON public.skills;
CREATE TRIGGER trg_skills_cleanup_object_role_grants
  AFTER DELETE ON public.skills
  FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_object_role_grants('skill');

DROP TRIGGER IF EXISTS trg_projects_cleanup_object_role_grants ON public.projects;
CREATE TRIGGER trg_projects_cleanup_object_role_grants
  AFTER DELETE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_object_role_grants('project');

DROP TRIGGER IF EXISTS trg_blueprints_cleanup_object_role_grants ON public.blueprints;
CREATE TRIGGER trg_blueprints_cleanup_object_role_grants
  AFTER DELETE ON public.blueprints
  FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_object_role_grants('blueprint');

-- 5. Repeatability shape assertion
DO $shape$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'object_role_grants' AND column_name = 'role'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'blueprints' AND column_name = 'owner_principal_id'
  ) THEN
    RAISE EXCEPTION 'Migration 197 shape verification failed';
  END IF;
END
$shape$;
