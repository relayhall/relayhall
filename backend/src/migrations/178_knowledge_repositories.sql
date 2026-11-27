-- 178_knowledge_repositories.sql — the core half of the repository map (slice
-- RM-1 of the repository map design, ratified by owner ruling E538): the
-- knowledge repository record, the forge host and forge credential
-- declarations, the attachments that decide a repository map's readers, and
-- three change-request targets (attach, unregister, erase). Reserved in
-- backend/src/migrations/RESERVED in the same commit.
--
-- What it creates:
--   knowledge_forge_hosts             a forge host an administrator declared:
--                                     host, port, schemes, pinned SSH host key,
--                                     allowPrivateAddress, requireCredential
--   knowledge_forge_credentials       a credential REFERENCE (a name, never a
--                                     value): host, allowed URL prefixes,
--                                     usableBy (Groups) and the audience
--                                     ceiling (Groups and Projects)
--   knowledge_repositories            one registered git repository, owned by
--                                     the knowledge Service that maps it
--   knowledge_repository_attachments  one attachment of a repository to a
--                                     Group or a Project
--
-- Store-enforced rules (the service layer answers each by name first):
--   * url, branch and credential_ref are immutable once the record has an
--     attachment or a pending attach request (REPOSITORY_LOCKED); service_id
--     and registrant never change; an unregistered record changes no more,
--     except the exporter's export_status columns;
--   * an attachment of a record that names a credential lies inside that
--     credential's audience ceiling (REPOSITORY_CEILING), and no attachment is
--     added to an unregistered record (REPOSITORY_UNREGISTERED).
--
-- approvals_target_type_check is restated BY NAME as migration 176 left it,
-- in 176's order, with exactly the three repository targets appended; 158 and
-- 176 are never reworded. Every row an earlier vocabulary admitted is admitted
-- here. One implicit transaction, no COMMIT. Replay-safe: CREATE ... IF NOT
-- EXISTS, CREATE OR REPLACE, and named DROP/ADD only. database/init.sql is
-- untouched (it ends at 042).

-- ── forge hosts ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS knowledge_forge_hosts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  host TEXT NOT NULL,
  -- NULL: the default port of each declared scheme.
  port INTEGER,
  schemes TEXT[] NOT NULL,
  ssh_host_key TEXT,
  allow_private_address BOOLEAN NOT NULL DEFAULT FALSE,
  require_credential BOOLEAN NOT NULL DEFAULT FALSE,
  declared_by UUID NOT NULL REFERENCES principals(id),
  declared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_forge_hosts_host_check CHECK (
    char_length(host) BETWEEN 1 AND 253 AND host = lower(host)
    AND host ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'),
  CONSTRAINT knowledge_forge_hosts_port_check CHECK (port IS NULL OR port BETWEEN 1 AND 65535),
  CONSTRAINT knowledge_forge_hosts_schemes_check CHECK (
    cardinality(schemes) BETWEEN 1 AND 2 AND schemes <@ ARRAY['https', 'ssh']::text[]),
  CONSTRAINT knowledge_forge_hosts_ssh_key_check CHECK (
    ssh_host_key IS NULL OR ssh_host_key ~ '^SHA256:[A-Za-z0-9+/]{43}=?$'),
  CONSTRAINT knowledge_forge_hosts_one_row UNIQUE NULLS NOT DISTINCT (host, port)
);

-- ── forge credential references ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS knowledge_forge_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  host_id UUID NOT NULL REFERENCES knowledge_forge_hosts(id),
  allowed_url_prefixes TEXT[] NOT NULL,
  usable_by UUID[] NOT NULL DEFAULT '{}',
  audience_ceiling_groups UUID[] NOT NULL DEFAULT '{}',
  audience_ceiling_projects UUID[] NOT NULL DEFAULT '{}',
  declared_by UUID NOT NULL REFERENCES principals(id),
  declared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_forge_credentials_name_check CHECK (name ~ '^forge/[a-z0-9][a-z0-9._-]{0,62}$'),
  CONSTRAINT knowledge_forge_credentials_prefixes_check CHECK (cardinality(allowed_url_prefixes) BETWEEN 1 AND 50),
  CONSTRAINT knowledge_forge_credentials_bounds_check CHECK (
    cardinality(usable_by) <= 200 AND cardinality(audience_ceiling_groups) <= 200
    AND cardinality(audience_ceiling_projects) <= 200),
  CONSTRAINT knowledge_forge_credentials_name_unique UNIQUE (name)
);

-- ── repository records ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS knowledge_repositories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id UUID NOT NULL REFERENCES services(id),
  display_name TEXT NOT NULL,
  url TEXT NOT NULL,
  -- NULL: the forge's default branch, resolved at first fetch.
  branch TEXT,
  interval_hours INTEGER NOT NULL DEFAULT 24,
  -- UTC, 'HH:MM-HH:MM'.
  quiet_window TEXT,
  credential_ref TEXT REFERENCES knowledge_forge_credentials(name),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  registrant UUID NOT NULL REFERENCES principals(id),
  source_resource_id TEXT,
  state TEXT NOT NULL DEFAULT 'registered',
  export_status TEXT,
  export_status_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  unregistered_at TIMESTAMPTZ,
  CONSTRAINT knowledge_repositories_display_name_check CHECK (char_length(display_name) BETWEEN 1 AND 256),
  CONSTRAINT knowledge_repositories_url_check CHECK (char_length(url) BETWEEN 1 AND 2000),
  CONSTRAINT knowledge_repositories_branch_check CHECK (
    branch IS NULL OR (char_length(branch) BETWEEN 1 AND 255 AND branch ~ '^[A-Za-z0-9._/-]+$'
      AND branch !~ '(^[/.-]|\.\.|//|/$|\.lock$|\.$)')),
  CONSTRAINT knowledge_repositories_interval_check CHECK (interval_hours BETWEEN 1 AND 168),
  CONSTRAINT knowledge_repositories_quiet_window_check CHECK (
    quiet_window IS NULL OR quiet_window ~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$'),
  CONSTRAINT knowledge_repositories_source_resource_check CHECK (
    source_resource_id IS NULL OR char_length(source_resource_id) BETWEEN 1 AND 200),
  CONSTRAINT knowledge_repositories_state_check CHECK (state IN ('registered', 'active', 'disabled', 'unregistered')),
  CONSTRAINT knowledge_repositories_unregistered_stamp CHECK ((state = 'unregistered') = (unregistered_at IS NOT NULL)),
  CONSTRAINT knowledge_repositories_export_status_check CHECK (
    export_status IS NULL OR export_status = 'exported' OR export_status ~ '^omitted:[a-z_]{1,40}$')
);
CREATE INDEX IF NOT EXISTS idx_knowledge_repositories_service ON knowledge_repositories (service_id, state);
CREATE INDEX IF NOT EXISTS idx_knowledge_repositories_registrant ON knowledge_repositories (registrant);

-- ── attachments ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS knowledge_repository_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES knowledge_repositories(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id UUID NOT NULL,
  -- The change request that attached it (NULL for a direct attach). Approvals
  -- are never deleted on a running board; SET NULL keeps a rolled-back replay
  -- that sets aside newer approval rows from tripping over this reference.
  approval_id UUID REFERENCES approvals(id) ON DELETE SET NULL,
  attached_by UUID NOT NULL REFERENCES principals(id),
  attached_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_repository_attachments_target_check CHECK (target_type IN ('group', 'project')),
  CONSTRAINT knowledge_repository_attachments_one_row UNIQUE (repository_id, target_type, target_id)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_repository_attachments_target
  ON knowledge_repository_attachments (target_type, target_id);

-- ── store-enforced rules ────────────────────────────────────────────────────
-- Immutability (design section 3.5): url, branch and credential_ref once the
-- record has an attachment or a pending attach request; service_id and
-- registrant always; and an unregistered record is terminal (only the
-- exporter's two export_status columns and updated_at move).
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
       OR NEW.enabled IS DISTINCT FROM OLD.enabled OR NEW.source_resource_id IS DISTINCT FROM OLD.source_resource_id) THEN
    RAISE EXCEPTION 'REPOSITORY_UNREGISTERED: an unregistered knowledge repository is terminal'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.url IS DISTINCT FROM OLD.url OR NEW.branch IS DISTINCT FROM OLD.branch
      OR NEW.credential_ref IS DISTINCT FROM OLD.credential_ref)
     AND (EXISTS (SELECT 1 FROM knowledge_repository_attachments a WHERE a.repository_id = OLD.id)
          OR EXISTS (SELECT 1 FROM approval_change_objects o
                      WHERE o.target_type = 'knowledge.repository_attach' AND o.pending
                        AND split_part(o.object_id, ':', 1) = OLD.id::text)) THEN
    RAISE EXCEPTION 'REPOSITORY_LOCKED: url, branch and credential_ref are immutable once attached or requested'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS knowledge_repositories_immutable ON knowledge_repositories;
CREATE TRIGGER knowledge_repositories_immutable
  BEFORE UPDATE ON knowledge_repositories
  FOR EACH ROW EXECUTE FUNCTION enforce_knowledge_repository_immutable();

-- The audience ceiling (design section 3.4), never waived: an attachment of a
-- record that names a credential lies inside that credential's ceiling when it
-- is written. No attachment is added to an unregistered record, and an
-- attachment never changes its record or target. (A ceiling narrowed later is
-- applied by the exporter, which ships no grant outside the current ceiling.)
CREATE OR REPLACE FUNCTION enforce_knowledge_repository_attachment() RETURNS trigger AS $$
DECLARE
  record_row RECORD;
  credential_row RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.repository_id IS DISTINCT FROM OLD.repository_id
      OR NEW.target_type IS DISTINCT FROM OLD.target_type OR NEW.target_id IS DISTINCT FROM OLD.target_id) THEN
    RAISE EXCEPTION 'REPOSITORY_LOCKED: an attachment never changes its record or target'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Only approval_id moves (to NULL, when its approval row is set aside); the
    -- attachment itself was checked when it was written.
    RETURN NEW;
  END IF;
  SELECT state, credential_ref INTO record_row FROM knowledge_repositories WHERE id = NEW.repository_id FOR SHARE;
  IF record_row.state = 'unregistered' THEN
    RAISE EXCEPTION 'REPOSITORY_UNREGISTERED: an unregistered knowledge repository takes no attachment'
      USING ERRCODE = 'check_violation';
  END IF;
  IF record_row.credential_ref IS NOT NULL THEN
    SELECT audience_ceiling_groups, audience_ceiling_projects INTO credential_row
      FROM knowledge_forge_credentials WHERE name = record_row.credential_ref FOR SHARE;
    IF NOT ((NEW.target_type = 'group' AND NEW.target_id = ANY(credential_row.audience_ceiling_groups))
         OR (NEW.target_type = 'project' AND NEW.target_id = ANY(credential_row.audience_ceiling_projects))) THEN
      RAISE EXCEPTION 'REPOSITORY_CEILING: the target lies outside the audience ceiling of %', record_row.credential_ref
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS knowledge_repository_attachments_ceiling ON knowledge_repository_attachments;
CREATE TRIGGER knowledge_repository_attachments_ceiling
  BEFORE INSERT OR UPDATE ON knowledge_repository_attachments
  FOR EACH ROW EXECUTE FUNCTION enforce_knowledge_repository_attachment();

-- ── the change-request vocabulary ───────────────────────────────────────────
--   knowledge.repository_attach      attach a repository to a Group or a Project
--   knowledge.repository_unregister  unregister a repository
--   knowledge.repository_erase       erase an unregistered repository's map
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
    'plugin.capability', 'knowledge.compartment', 'knowledge.shared_writer',
    'knowledge.source_register', 'knowledge.source_certificate',
    'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase'));

COMMENT ON TABLE knowledge_repositories IS
  'Repository map design (E538) section 3.1: one registered git repository, owned by the knowledge Service that maps it; readers come only from its attachments.';
COMMENT ON TABLE knowledge_repository_attachments IS
  'Repository map design (E538) section 3.4: an attachment to a Group or a Project, made with two authorities (record and target) inside the credential ceiling.';
COMMENT ON TABLE knowledge_forge_hosts IS
  'Repository map design (E538) section 3.3: a forge host declared by an administrator; names and policy only.';
COMMENT ON TABLE knowledge_forge_credentials IS
  'Repository map design (E538) section 3.3: a forge credential reference (a name, never a value) with usableBy and the audience ceiling.';
