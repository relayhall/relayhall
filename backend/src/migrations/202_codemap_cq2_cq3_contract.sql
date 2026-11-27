-- 202_codemap_cq2_cq3_contract.sql - the core control-plane addendum of the
-- CodeMap plugin (CodeMap design v2, section 4.1, slice RM-1b; ratified by
-- owner ruling E961(b) with the build notes R2-N1..R2-N3). Reserved in
-- backend/src/migrations/RESERVED as slot 202 (line written at branch cut).
-- Its exact sha256 is approved before merge (E454).
--
-- 178_knowledge_repositories.sql stays byte-identical. This file ADDS:
--   knowledge_forge_hosts        provider_type, api_base_url
--   knowledge_forge_credentials  credential_scope, provider_type, org_name
--   knowledge_repositories       owner_principal_id (backfilled from the
--                                registrant, then NOT NULL; a new or moved
--                                owner is an active top-level person Account,
--                                R2-N2), project_id, branch_mode,
--                                extra_branches, release_globs,
--                                max_tracked_branches (CQ2, section 3.1)
--   knowledge_repository_sync_state  the 1:1 mutable observability row the
--                                CodeMap service writes, kept apart from the
--                                immutability trigger
-- and REPLACES enforce_knowledge_repository_immutable() with 178's body plus
-- the six new columns: all six are terminal once a record is unregistered;
-- project_id and branch_mode join url, branch and credential_ref once the
-- record is attached or has a pending attach request.
--
-- approvals_target_type_check is restated BY NAME as migration 200 left it,
-- in 200's order, with exactly one target appended:
--   knowledge.repository_rebuild  rebuild one repository's code map now
-- 200 (and every earlier restatement) is never reworded. Every row an earlier
-- vocabulary admitted is admitted here.
--
-- One implicit transaction, no COMMIT. Replay-safe: ADD COLUMN IF NOT EXISTS,
-- CREATE ... IF NOT EXISTS, CREATE OR REPLACE, named DROP/ADD only, and the
-- one data statement (the owner backfill) is guarded on owner_principal_id IS
-- NULL, so a second run writes no row. database/init.sql is untouched.

-- ── forge hosts (section 4.1 item 1) ────────────────────────────────────────
ALTER TABLE knowledge_forge_hosts ADD COLUMN IF NOT EXISTS provider_type TEXT NOT NULL DEFAULT 'git';
ALTER TABLE knowledge_forge_hosts ADD COLUMN IF NOT EXISTS api_base_url TEXT;
ALTER TABLE knowledge_forge_hosts DROP CONSTRAINT IF EXISTS knowledge_forge_hosts_provider_type_check;
ALTER TABLE knowledge_forge_hosts ADD CONSTRAINT knowledge_forge_hosts_provider_type_check
  CHECK (provider_type IN ('gitea', 'forgejo', 'github', 'gitlab', 'git'));
ALTER TABLE knowledge_forge_hosts DROP CONSTRAINT IF EXISTS knowledge_forge_hosts_api_base_url_check;
ALTER TABLE knowledge_forge_hosts ADD CONSTRAINT knowledge_forge_hosts_api_base_url_check
  CHECK (api_base_url IS NULL OR api_base_url ~ '^https://[a-z0-9.-]+(:[0-9]{1,5})?(/.*)?$');

-- ── forge credential references (section 4.1 item 2) ────────────────────────
ALTER TABLE knowledge_forge_credentials ADD COLUMN IF NOT EXISTS credential_scope TEXT NOT NULL DEFAULT 'repo';
ALTER TABLE knowledge_forge_credentials ADD COLUMN IF NOT EXISTS provider_type TEXT NOT NULL DEFAULT 'git';
ALTER TABLE knowledge_forge_credentials ADD COLUMN IF NOT EXISTS org_name TEXT;
ALTER TABLE knowledge_forge_credentials DROP CONSTRAINT IF EXISTS knowledge_forge_credentials_scope_check;
ALTER TABLE knowledge_forge_credentials ADD CONSTRAINT knowledge_forge_credentials_scope_check
  CHECK (credential_scope IN ('org', 'repo'));
ALTER TABLE knowledge_forge_credentials DROP CONSTRAINT IF EXISTS knowledge_forge_credentials_provider_type_check;
ALTER TABLE knowledge_forge_credentials ADD CONSTRAINT knowledge_forge_credentials_provider_type_check
  CHECK (provider_type IN ('gitea', 'forgejo', 'github', 'gitlab', 'git'));
ALTER TABLE knowledge_forge_credentials DROP CONSTRAINT IF EXISTS knowledge_forge_credentials_org_name_check;
ALTER TABLE knowledge_forge_credentials ADD CONSTRAINT knowledge_forge_credentials_org_name_check
  CHECK (credential_scope <> 'org' OR (org_name IS NOT NULL AND char_length(org_name) BETWEEN 1 AND 128));

-- ── the branch policy grammar (section 3.1, CQ2) ────────────────────────────
-- Every extra branch passes 178's branch grammar (178:105-106); the list holds
-- no duplicate. Pure functions of their argument, so a CHECK may call them.
CREATE OR REPLACE FUNCTION knowledge_repository_branch_names_ok(names TEXT[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $body$
  SELECT NOT EXISTS (
           SELECT 1 FROM unnest(names) AS n(name)
            WHERE n.name IS NULL OR char_length(n.name) NOT BETWEEN 1 AND 255
               OR n.name !~ '^[A-Za-z0-9._/-]+$'
               OR n.name ~ '(^[/.-]|\.\.|//|/$|\.lock$|\.$)')
     AND cardinality(names) = (SELECT count(DISTINCT n.name) FROM unnest(names) AS n(name))
$body$;

-- Every release glob matches the CLOSED positive allowlist (release, releases,
-- rel or hotfix with an optional one-segment namespace, then /*; v<N>[.<x>]/*;
-- or exactly prod, production or staging) and none of the refused shapes; the
-- list holds no duplicate. Anything else (*, **, feature/*, users/*, ..) is
-- refused.
CREATE OR REPLACE FUNCTION knowledge_repository_release_globs_ok(globs TEXT[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $body$
  SELECT NOT EXISTS (
           SELECT 1 FROM unnest(globs) AS g(glob)
            WHERE g.glob IS NULL
               OR NOT (g.glob ~ '^(release|releases|rel|hotfix)(/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?/\*$'
                       OR g.glob ~ '^v[0-9]+(\.[0-9xX]+)?/\*$'
                       OR g.glob ~ '^(prod|production|staging)$')
               OR g.glob ~ '(\.\.|//|\.lock|\.$|/\.)')
     AND cardinality(globs) = (SELECT count(DISTINCT g.glob) FROM unnest(globs) AS g(glob))
$body$;

-- ── repository records (section 4.1 item 3) ─────────────────────────────────
ALTER TABLE knowledge_repositories ADD COLUMN IF NOT EXISTS owner_principal_id UUID REFERENCES principals(id);
ALTER TABLE knowledge_repositories ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id);
ALTER TABLE knowledge_repositories ADD COLUMN IF NOT EXISTS branch_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE knowledge_repositories ADD COLUMN IF NOT EXISTS extra_branches TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE knowledge_repositories ADD COLUMN IF NOT EXISTS release_globs TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE knowledge_repositories ADD COLUMN IF NOT EXISTS max_tracked_branches INTEGER NOT NULL DEFAULT 3;

-- The one data statement: an existing record's owner is its registrant. It
-- runs while 178's trigger body is still installed (the owner is not one of
-- its columns), and only on rows that have no owner yet.
UPDATE knowledge_repositories SET owner_principal_id = registrant WHERE owner_principal_id IS NULL;
ALTER TABLE knowledge_repositories ALTER COLUMN owner_principal_id SET NOT NULL;

ALTER TABLE knowledge_repositories DROP CONSTRAINT IF EXISTS knowledge_repositories_branch_mode_check;
ALTER TABLE knowledge_repositories ADD CONSTRAINT knowledge_repositories_branch_mode_check
  CHECK (branch_mode IN ('auto', 'pinned'));
ALTER TABLE knowledge_repositories DROP CONSTRAINT IF EXISTS knowledge_repositories_pinned_branch_check;
ALTER TABLE knowledge_repositories ADD CONSTRAINT knowledge_repositories_pinned_branch_check
  CHECK (branch_mode <> 'pinned' OR branch IS NOT NULL);
ALTER TABLE knowledge_repositories DROP CONSTRAINT IF EXISTS knowledge_repositories_extra_branches_check;
ALTER TABLE knowledge_repositories ADD CONSTRAINT knowledge_repositories_extra_branches_check
  CHECK (cardinality(extra_branches) <= 10 AND knowledge_repository_branch_names_ok(extra_branches));
ALTER TABLE knowledge_repositories DROP CONSTRAINT IF EXISTS knowledge_repositories_release_globs_check;
ALTER TABLE knowledge_repositories ADD CONSTRAINT knowledge_repositories_release_globs_check
  CHECK (cardinality(release_globs) <= 5 AND knowledge_repository_release_globs_ok(release_globs));
ALTER TABLE knowledge_repositories DROP CONSTRAINT IF EXISTS knowledge_repositories_max_tracked_branches_check;
ALTER TABLE knowledge_repositories ADD CONSTRAINT knowledge_repositories_max_tracked_branches_check
  CHECK (max_tracked_branches BETWEEN 1 AND 10);
CREATE INDEX IF NOT EXISTS idx_knowledge_repositories_owner ON knowledge_repositories (owner_principal_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_repositories_project ON knowledge_repositories (project_id);

-- The owner's shape (section 4.1 item 3, R2-N2): a new record's owner, and an
-- owner that changes, is an active top-level person Account that is not a
-- legacy identity (197's person-owner shape). The backfill above ran before
-- this trigger exists, so it is not re-judged here.
CREATE OR REPLACE FUNCTION enforce_knowledge_repository_owner() RETURNS trigger AS $body$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.owner_principal_id IS NOT DISTINCT FROM OLD.owner_principal_id THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM principals p
                  WHERE p.id = NEW.owner_principal_id AND p.kind = 'human' AND p.status = 'active'
                    AND p.parent_principal_id IS NULL AND NOT p.legacy_identity) THEN
    RAISE EXCEPTION 'REPOSITORY_OWNER_INVALID: a knowledge repository is owned by an active person Account'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$body$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS knowledge_repositories_owner_shape ON knowledge_repositories;
CREATE TRIGGER knowledge_repositories_owner_shape
  BEFORE INSERT OR UPDATE OF owner_principal_id ON knowledge_repositories
  FOR EACH ROW EXECUTE FUNCTION enforce_knowledge_repository_owner();

-- Immutability (178's rules, section 4.1 item 3): 178's body with the six new
-- columns terminal once unregistered, and project_id and branch_mode frozen
-- with url, branch and credential_ref once attached or requested.
-- extra_branches, release_globs and max_tracked_branches stay governable.
CREATE OR REPLACE FUNCTION enforce_knowledge_repository_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.service_id IS DISTINCT FROM OLD.service_id OR NEW.registrant IS DISTINCT FROM OLD.registrant
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'REPOSITORY_LOCKED: a knowledge repository keeps its Service and registrant'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'unregistered' AND (
       NEW.state IS DISTINCT FROM OLD.state OR NEW.unregistered_at IS DISTINCT FROM OLD.unregistered_at
       OR NEW.display_name IS DISTINCT FROM OLD.display_name OR NEW.url IS DISTINCT FROM OLD.url
       OR NEW.branch IS DISTINCT FROM OLD.branch OR NEW.credential_ref IS DISTINCT FROM OLD.credential_ref
       OR NEW.interval_hours IS DISTINCT FROM OLD.interval_hours OR NEW.quiet_window IS DISTINCT FROM OLD.quiet_window
       OR NEW.enabled IS DISTINCT FROM OLD.enabled OR NEW.source_resource_id IS DISTINCT FROM OLD.source_resource_id
       OR NEW.owner_principal_id IS DISTINCT FROM OLD.owner_principal_id OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.branch_mode IS DISTINCT FROM OLD.branch_mode OR NEW.extra_branches IS DISTINCT FROM OLD.extra_branches
       OR NEW.release_globs IS DISTINCT FROM OLD.release_globs
       OR NEW.max_tracked_branches IS DISTINCT FROM OLD.max_tracked_branches) THEN
    RAISE EXCEPTION 'REPOSITORY_UNREGISTERED: an unregistered knowledge repository is terminal'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.url IS DISTINCT FROM OLD.url OR NEW.branch IS DISTINCT FROM OLD.branch
      OR NEW.credential_ref IS DISTINCT FROM OLD.credential_ref
      OR NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.branch_mode IS DISTINCT FROM OLD.branch_mode)
     AND (EXISTS (SELECT 1 FROM knowledge_repository_attachments a WHERE a.repository_id = OLD.id)
          OR EXISTS (SELECT 1 FROM approval_change_objects o
                      WHERE o.target_type = 'knowledge.repository_attach' AND o.pending
                        AND split_part(o.object_id, ':', 1) = OLD.id::text)) THEN
    RAISE EXCEPTION 'REPOSITORY_LOCKED: url, branch, credential_ref, project_id and branch_mode are immutable once attached or requested'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ── sync state (section 4.1 item 4) ─────────────────────────────────────────
-- One mutable row per repository, written by the CodeMap service's status
-- push: frequent status writes never touch the record (and its trigger). The
-- granular error codes are shown to repository administrators only (N3).
CREATE TABLE IF NOT EXISTS knowledge_repository_sync_state (
  repository_id UUID PRIMARY KEY REFERENCES knowledge_repositories(id) ON DELETE CASCADE,
  default_branch_resolved TEXT,
  tracked_branches JSONB NOT NULL DEFAULT '[]'::jsonb,
  pruned_branches JSONB NOT NULL DEFAULT '[]'::jsonb,
  sync_state TEXT NOT NULL DEFAULT 'pending',
  last_rebuild_at TIMESTAMPTZ,
  last_commit_sha TEXT,
  zero_node_file_count INTEGER NOT NULL DEFAULT 0,
  prescan_redacted_count INTEGER NOT NULL DEFAULT 0,
  branch_truncation_reason TEXT,
  last_error_code TEXT,
  last_error_redacted TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_repository_sync_state_state_check
    CHECK (sync_state IN ('pending', 'syncing', 'deferred_ci_load', 'ready', 'stale', 'error'))
);

-- ── the change-request vocabulary ───────────────────────────────────────────
--   knowledge.repository_rebuild  rebuild one repository's code map now (an
--                                 Agent's request for the step-up act, CQ4 / Q2 A)
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_target_type_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_target_type_check
  CHECK (target_type IS NULL OR target_type IN (
    'grant.rows', 'grant.edit', 'grant.revoke',
    'credential.scopes', 'credential.issue', 'credential.revoke',
    'identity.create', 'identity.role', 'identity.status',
    'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
    'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status',
    'profile.assignment',
    'project.owner', 'task.account_owner', 'report.account_owner',
    'project.default_verifier', 'phase.default_verifier',
    'task.roles', 'charter.revision', 'phase.goal', 'task.access', 'phase.access', 'report.visibility',
    'plugin.capability',
    'knowledge.compartment', 'knowledge.shared_writer',
    'knowledge.source_register', 'knowledge.source_certificate',
    'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',
    'knowledge.source_configuration',
    'service.lifecycle', 'knowledge.source_retire',
    'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
    'blueprint.lifecycle',
    'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
    'skill.owner', 'knowledge.forge_declaration',
    'identity.home_group', 'identity.main_appointment', 'connector.register',
    'connector.hold_enrolment', 'connector.hold',
    'appearance.change', 'webhook.change', 'litellm.change',
    'notification.endpoint', 'directory_group.reference', 'profile.definition',
    'task.stream_redact', 'task.native_quarantine',
    'project.create_group_owned', 'group.home_pointer',
    'identity.terminate', 'skill.lifecycle',
    'personality.rows', 'identity_provider.policy',
    'knowledge.note_erase', 'knowledge.document_erase',
    'connector.object_cap',
    'gateway.installation_bind', 'gateway.venue_override',
    'gateway.venue_bind', 'identity.platform_link_revoke',
    'knowledge.repository_rebuild'
  ));

COMMENT ON TABLE knowledge_repository_sync_state IS
  'CodeMap design v2 (E961) section 4.1 item 4: the mutable sync projection of one repository; granular error codes are administrator-only.';
