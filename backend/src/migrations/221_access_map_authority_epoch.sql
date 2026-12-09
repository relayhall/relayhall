-- 221_access_map_authority_epoch.sql
-- Access map v2 (E1325 / E1268, AM2-2): lock-free append-tick change counter
-- bumped by statement-level triggers on every authority, membership, role,
-- profile, credential, warrant, tool-audience, ownership, visibility, or link
-- table. Base epoch + committed COUNT(*) in authority_epoch_ticks avoids
-- single-row lock serialization across concurrent write transactions while
-- staying MVCC commit-atomic. Object creation/archive intentionally does NOT
-- bump the counter (§4.2). The counter never leaves the server.

CREATE TABLE IF NOT EXISTS public.authority_epoch (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  epoch BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.authority_epoch (id, epoch)
VALUES (TRUE, 1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.authority_epoch_ticks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bumped_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_authority_epoch_ticks_bumped_at
  ON public.authority_epoch_ticks (bumped_at);

CREATE OR REPLACE FUNCTION public.relayhall_bump_authority_epoch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.authority_epoch_ticks DEFAULT VALUES;
  RETURN NULL;
END;
$$;

-- Full statement-level triggers on authority / membership / link / audience tables
DO $$
DECLARE
  tbl TEXT;
  full_tables TEXT[] := ARRAY[
    'grants',
    'group_members',
    'group_stewards',
    'object_role_grants',
    'access_profile_assignments',
    'access_profiles',
    'access_profile_versions',
    'access_profile_rules',
    'principal_credentials',
    'warrants',
    'warrant_anchors',
    'tool_area_audiences',
    'tool_area_audience_members',
    'connector_tool_settings',
    'connector_tool_shares',
    'access_vehicle_links',
    'task_references',
    'project_skills',
    'group_knowledge_writers',
    'account_home_groups',
    'directory_group_references',
    'account_directory_group_references',
    'identity_providers',
    'knowledge_compartment_grants',
    'knowledge_public_group_writers',
    'knowledge_shared_writers',
    'knowledge_source_registrations'
  ];
BEGIN
  FOREACH tbl IN ARRAY full_tables LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_am_epoch_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_am_epoch_%I AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch()',
      tbl, tbl
    );
  END LOOP;
END $$;

-- Principals: bump on identity/status/role/parent/binding/delegation changes (exclude last_seen_at telemetry)
DROP TRIGGER IF EXISTS trg_am_epoch_principals ON public.principals;
CREATE TRIGGER trg_am_epoch_principals
  AFTER INSERT OR DELETE OR UPDATE OF kind, status, role, parent_principal_id, bound_task_id, bound_task_role, own_expression, legacy_identity, metadata, owner_control_account_id, minted_under_warrant_id, clearance_epoch
  ON public.principals
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

-- Object tables: bump on visibility / restriction / parent / owner / role-column updates (NOT creation or archive)
DROP TRIGGER IF EXISTS trg_am_epoch_projects ON public.projects;
CREATE TRIGGER trg_am_epoch_projects
  AFTER UPDATE OF visibility, owner_principal_id
  ON public.projects
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_phases ON public.phases;
CREATE TRIGGER trg_am_epoch_phases
  AFTER UPDATE OF project_id, restricted_access
  ON public.phases
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_tasks ON public.tasks;
CREATE TRIGGER trg_am_epoch_tasks
  AFTER UPDATE OF visibility, restricted_access, project_id, phase_id, owner_principal_id, shepherd_principal_id, verifier_principal_id, creator_principal_id, account_owner_principal_id, verification_none
  ON public.tasks
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_reports ON public.reports;
CREATE TRIGGER trg_am_epoch_reports
  AFTER UPDATE OF visibility, project_id, source_task_id, task_ids, author_principal_id, author_actor_id, account_owner_principal_id, auto_promoted
  ON public.reports
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_skills ON public.skills;
CREATE TRIGGER trg_am_epoch_skills
  AFTER UPDATE OF owner_principal_id
  ON public.skills
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_blueprints ON public.blueprints;
CREATE TRIGGER trg_am_epoch_blueprints
  AFTER UPDATE OF owner_principal_id, published_version_id
  ON public.blueprints
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_personalities ON public.personalities;
CREATE TRIGGER trg_am_epoch_personalities
  AFTER UPDATE OF retired_at
  ON public.personalities
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();

DROP TRIGGER IF EXISTS trg_am_epoch_services ON public.services;
CREATE TRIGGER trg_am_epoch_services
  AFTER UPDATE OF kind, status, retired_at
  ON public.services
  FOR EACH STATEMENT EXECUTE FUNCTION public.relayhall_bump_authority_epoch();
