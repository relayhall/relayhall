-- Migration 199: F8 Messaging Gateway Core / Plugin Border Contract (E743, E944)
--
-- Reserved slot 199 (197 & 198 held in RESERVED for parallel lanes fce79f19 and 33329326).
-- Strictly additive DDL enforcing:
--   1. services.kind = 'gateway' with paired principal_id and two-sided Main-never triggers.
--   2. principal_credentials.credential_type = 'obo_token' and principals/identity_links epoch columns.
--   3. gateway_installations, gateway_venue_bindings (scopes CHECK), gateway_verification_challenges,
--      gateway_event_dedup, and gateway_obo_credentials + C2 group-principal guards.
--   4. Mandatory 4-surface gateway write attribution (audit_events_auth_method_check,
--      audit_events_gateway_obo_shape, task_stream_entries.via_gateway_service_id +
--      restated enforce_task_stream_immutability(), and reports gateway columns).

-- 1. Extend services.kind ('076_service_registry.sql:36', '097_registry_unification.sql:64-66')
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_kind_check;
ALTER TABLE services ADD CONSTRAINT services_kind_check
  CHECK (kind IN ('service', 'connector', 'gateway'));

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_connector_principal_required;
ALTER TABLE services ADD CONSTRAINT services_connector_principal_required
  CHECK (kind NOT IN ('connector', 'gateway') OR principal_id IS NOT NULL);

-- Two-sided hard privilege cap (E743(1), serialized under READ COMMITTED via row locks):
-- a gateway principal can NEVER hold owner_control_account_id (Main)
CREATE OR REPLACE FUNCTION refuse_gateway_main_appointment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_control_account_id IS NOT NULL THEN
    PERFORM 1 FROM services s WHERE s.principal_id = NEW.id AND s.kind = 'gateway' FOR SHARE;
    IF FOUND THEN
      RAISE EXCEPTION 'A gateway service principal may never be appointed as Main (E743)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_principals_gateway_never_main ON principals;
CREATE TRIGGER trg_principals_gateway_never_main
  BEFORE INSERT OR UPDATE OF owner_control_account_id ON principals
  FOR EACH ROW EXECUTE FUNCTION refuse_gateway_main_appointment();

CREATE OR REPLACE FUNCTION refuse_service_gateway_on_main_principal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'gateway' AND NEW.principal_id IS NOT NULL THEN
    PERFORM 1 FROM principals p WHERE p.id = NEW.principal_id AND p.owner_control_account_id IS NOT NULL FOR SHARE;
    IF FOUND THEN
      RAISE EXCEPTION 'A service of kind gateway may never bind a Main-appointed principal (E743)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_services_gateway_never_main ON services;
CREATE TRIGGER trg_services_gateway_never_main
  BEFORE INSERT OR UPDATE OF kind, principal_id ON services
  FOR EACH ROW EXECUTE FUNCTION refuse_service_gateway_on_main_principal();

-- 2. Extend principal_credentials.credential_type ('104_sso_relying_party.sql:75-77'; secret_hash NOT NULL per '062:47')
ALTER TABLE principal_credentials DROP CONSTRAINT IF EXISTS principal_credentials_credential_type_check;
ALTER TABLE principal_credentials ADD CONSTRAINT principal_credentials_credential_type_check
  CHECK (credential_type IN ('api_key', 'legacy_env', 'password', 'obo_token'));

-- 3. Extend principals & identity_links ('104_sso_relying_party.sql:204-281')
ALTER TABLE principals
  ADD COLUMN IF NOT EXISTS clearance_epoch BIGINT NOT NULL DEFAULT 1;

ALTER TABLE identity_links
  ADD COLUMN IF NOT EXISTS external_handle_hint VARCHAR(255),
  ADD COLUMN IF NOT EXISTS clearance_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS revoked_by UUID REFERENCES principals(id) ON DELETE SET NULL;

-- 4. gateway_installations: root-bound (platform_provider, workspace_id) -> gateway_service_id (E743(2))
CREATE TABLE IF NOT EXISTS gateway_installations (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gateway_service_id      UUID NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
  platform_provider       VARCHAR(64) NOT NULL,
  workspace_id            VARCHAR(255) NOT NULL,
  workspace_name_hint     VARCHAR(255),
  verification_mode       VARCHAR(32) NOT NULL DEFAULT 'gateway_attested'
                          CHECK (verification_mode IN ('gateway_attested', 'discord_ed25519', 'slack_hmac_sha256')),
  verify_config_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  bound_by_principal_id   UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  bound_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at              TIMESTAMPTZ,
  revoked_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  revoke_reason           TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gateway_installations_provider_format_check CHECK (platform_provider ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
  CONSTRAINT gateway_installations_workspace_nonempty_check CHECK (length(btrim(workspace_id)) >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_gateway_installations_active_workspace
  ON gateway_installations (platform_provider, workspace_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_gateway_installations_service
  ON gateway_installations (gateway_service_id) WHERE revoked_at IS NULL;

-- 5. gateway_venue_bindings: explicit disclosure ceiling per room/channel/thread/DM (E743(2))
CREATE TABLE IF NOT EXISTS gateway_venue_bindings (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id          UUID NOT NULL REFERENCES gateway_installations(id) ON DELETE CASCADE,
  platform_provider        VARCHAR(64) NOT NULL,
  workspace_id             VARCHAR(255) NOT NULL,
  venue_kind               VARCHAR(16) NOT NULL CHECK (venue_kind IN ('dm', 'group_dm', 'channel', 'thread', 'room')),
  venue_external_id        VARCHAR(255) NOT NULL,
  parent_venue_external_id VARCHAR(255),
  venue_name_hint          VARCHAR(255),
  clearance_scopes         TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  project_filter_ids       UUID[],
  inherit_to_threads       BOOLEAN NOT NULL DEFAULT FALSE,
  clearance_epoch          BIGINT NOT NULL DEFAULT 1,
  bound_by_principal_id    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  bound_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at               TIMESTAMPTZ,
  revoked_by_principal_id  UUID REFERENCES principals(id) ON DELETE SET NULL,
  revoke_reason            TEXT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gateway_venue_bindings_scopes_subset_check CHECK (clearance_scopes <@ ARRAY[
    'projects:read', 'phases:read', 'tasks:read', 'reports:read',
    'knowledge-contents:read', 'tasks:write', 'reports:write'
  ]::TEXT[])
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_gateway_venue_bindings_active_tuple
  ON gateway_venue_bindings (platform_provider, workspace_id, venue_kind, venue_external_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_gateway_venue_bindings_installation
  ON gateway_venue_bindings (installation_id) WHERE revoked_at IS NULL;

-- 6. gateway_verification_challenges: Two-Sided Browser + Chat Confirm (E661, r3-F4)
CREATE TABLE IF NOT EXISTS gateway_verification_challenges (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gateway_service_id         UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  installation_id            UUID NOT NULL REFERENCES gateway_installations(id) ON DELETE CASCADE,
  platform_provider          VARCHAR(64) NOT NULL,
  workspace_id               VARCHAR(255) NOT NULL,
  external_user_id           VARCHAR(255) NOT NULL,
  external_handle_hint       VARCHAR(255),
  venue_kind                 VARCHAR(16) NOT NULL CHECK (venue_kind IN ('dm', 'group_dm', 'channel', 'thread', 'room')),
  venue_external_id          VARCHAR(255) NOT NULL,
  url_secret_sha256          CHAR(64) NOT NULL,
  state                      VARCHAR(24) NOT NULL DEFAULT 'pending_browser'
                             CHECK (state IN ('pending_browser', 'pending_chat_confirm', 'confirmed', 'expired', 'cancelled')),
  account_principal_id       UUID REFERENCES principals(id) ON DELETE CASCADE,
  confirm_code_sha256        CHAR(64),
  confirm_attempts           INTEGER NOT NULL DEFAULT 0,
  browser_approved_at        TIMESTAMPTZ,
  browser_session_id         UUID,
  confirmed_at               TIMESTAMPTZ,
  resulting_identity_link_id UUID REFERENCES identity_links(id) ON DELETE SET NULL,
  expires_at                 TIMESTAMPTZ NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gateway_verification_challenges_confirm_arm_check CHECK (
    (state = 'pending_browser' AND account_principal_id IS NULL AND confirm_code_sha256 IS NULL)
    OR (state IN ('pending_chat_confirm', 'confirmed') AND account_principal_id IS NOT NULL AND confirm_code_sha256 IS NOT NULL)
    OR (state IN ('expired', 'cancelled'))
  )
);
CREATE INDEX IF NOT EXISTS ix_gateway_verification_challenges_lookup
  ON gateway_verification_challenges (gateway_service_id, platform_provider, workspace_id, external_user_id, state)
  WHERE state IN ('pending_browser', 'pending_chat_confirm');

-- 7. gateway_event_dedup: Replay protection (r1-F12, r2-F2)
CREATE TABLE IF NOT EXISTS gateway_event_dedup (
  platform_provider  VARCHAR(64) NOT NULL,
  workspace_id       VARCHAR(255) NOT NULL,
  event_id           VARCHAR(255) NOT NULL,
  gateway_service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (platform_provider, workspace_id, event_id)
);
CREATE INDEX IF NOT EXISTS ix_gateway_event_dedup_expires_at ON gateway_event_dedup (expires_at);

-- 8. gateway_obo_credentials: Per-user, per-venue OBO metadata (principal_credentials.principal_id = gatewayPrincipalId)
CREATE TABLE IF NOT EXISTS gateway_obo_credentials (
  credential_id        UUID PRIMARY KEY REFERENCES principal_credentials(id) ON DELETE CASCADE,
  source_credential_id UUID NOT NULL REFERENCES principal_credentials(id) ON DELETE CASCADE,
  gateway_service_id   UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  installation_id      UUID NOT NULL REFERENCES gateway_installations(id) ON DELETE CASCADE,
  subject_account_id   UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  identity_link_id     UUID NOT NULL REFERENCES identity_links(id) ON DELETE CASCADE,
  venue_binding_id     UUID REFERENCES gateway_venue_bindings(id) ON DELETE CASCADE,
  platform_provider    VARCHAR(64) NOT NULL,
  workspace_id         VARCHAR(255) NOT NULL,
  venue_kind           VARCHAR(16) NOT NULL CHECK (venue_kind IN ('dm', 'group_dm', 'channel', 'thread', 'room')),
  venue_external_id    VARCHAR(255) NOT NULL,
  project_filter_ids   UUID[],
  clearance_epoch      BIGINT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_gateway_obo_credentials_source_credential ON gateway_obo_credentials (source_credential_id);
CREATE INDEX IF NOT EXISTS ix_gateway_obo_credentials_identity_link ON gateway_obo_credentials (identity_link_id);
CREATE INDEX IF NOT EXISTS ix_gateway_obo_credentials_venue_binding ON gateway_obo_credentials (venue_binding_id);
CREATE INDEX IF NOT EXISTS ix_gateway_obo_credentials_subject_account ON gateway_obo_credentials (subject_account_id);
CREATE INDEX IF NOT EXISTS ix_gateway_obo_credentials_gateway_service ON gateway_obo_credentials (gateway_service_id);

-- 9. C2 Group-Principal Guards ('146_group_principal_kind.sql:92, 218')
DROP TRIGGER IF EXISTS trg_identity_links_revoked_by_not_group ON identity_links;
CREATE TRIGGER trg_identity_links_revoked_by_not_group BEFORE INSERT OR UPDATE OF revoked_by ON identity_links
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('revoked_by');
DROP TRIGGER IF EXISTS trg_gateway_installations_bound_by_not_group ON gateway_installations;
CREATE TRIGGER trg_gateway_installations_bound_by_not_group BEFORE INSERT OR UPDATE OF bound_by_principal_id ON gateway_installations
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('bound_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_installations_revoked_by_not_group ON gateway_installations;
CREATE TRIGGER trg_gateway_installations_revoked_by_not_group BEFORE INSERT OR UPDATE OF revoked_by_principal_id ON gateway_installations
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('revoked_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_venue_bindings_bound_by_not_group ON gateway_venue_bindings;
CREATE TRIGGER trg_gateway_venue_bindings_bound_by_not_group BEFORE INSERT OR UPDATE OF bound_by_principal_id ON gateway_venue_bindings
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('bound_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_venue_bindings_revoked_by_not_group ON gateway_venue_bindings;
CREATE TRIGGER trg_gateway_venue_bindings_revoked_by_not_group BEFORE INSERT OR UPDATE OF revoked_by_principal_id ON gateway_venue_bindings
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('revoked_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_verification_challenges_account_not_group ON gateway_verification_challenges;
CREATE TRIGGER trg_gateway_verification_challenges_account_not_group BEFORE INSERT OR UPDATE OF account_principal_id ON gateway_verification_challenges
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_reference('account_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_obo_credentials_subject_not_group ON gateway_obo_credentials;
CREATE TRIGGER trg_gateway_obo_credentials_subject_not_group BEFORE INSERT OR UPDATE OF subject_account_id ON gateway_obo_credentials
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_reference('subject_account_id');

-- 10. Mandatory Gateway Write Attribution Columns & Constraints (E743(4), mirroring '174_cli_handoffs.sql:189-215')
ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_auth_method_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_auth_method_check
  CHECK (auth_method IN (
    'local_admin', 'dashboard_jwt', 'principal_api_key', 'legacy_api_key',
    'reports_read_key', 'session', 'system', 'unknown', 'cli_session', 'gateway_obo'
  ));

ALTER TABLE audit_events
  ADD COLUMN IF NOT EXISTS via_gateway_service_id UUID REFERENCES services(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS gateway_obo_credential_id UUID,
  ADD COLUMN IF NOT EXISTS gateway_venue_ref TEXT;

ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_gateway_obo_shape;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_gateway_obo_shape
  CHECK (
    (auth_method <> 'gateway_obo'
      OR (actor_principal_id IS NOT NULL AND via_gateway_service_id IS NOT NULL
          AND gateway_obo_credential_id IS NOT NULL AND gateway_venue_ref IS NOT NULL))
    AND (auth_method = 'gateway_obo'
      OR (via_gateway_service_id IS NULL AND gateway_obo_credential_id IS NULL AND gateway_venue_ref IS NULL))
  );

ALTER TABLE task_stream_entries
  ADD COLUMN IF NOT EXISTS via_gateway_service_id UUID REFERENCES services(id) ON DELETE RESTRICT;

-- Full restatement of '086_task_element_substrate.sql:323-377' adding via_gateway_service_id to the immutable tuple (S7)
CREATE OR REPLACE FUNCTION enforce_task_stream_immutability()
RETURNS TRIGGER AS $$
DECLARE
  actor UUID;
  mode_value TEXT;
  reason_value TEXT;
  fingerprint TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Task stream entries are append-only';
  END IF;
  actor := NULLIF(current_setting('relayhall.stream_redaction_actor', TRUE), '')::uuid;
  mode_value := NULLIF(current_setting('relayhall.stream_redaction_mode', TRUE), '');
  reason_value := NULLIF(current_setting('relayhall.stream_redaction_reason', TRUE), '');
  fingerprint := NULLIF(current_setting('relayhall.stream_redaction_hmac', TRUE), '');
  IF actor IS NULL OR mode_value IS NULL OR reason_value IS NULL OR fingerprint IS NULL THEN
    RAISE EXCEPTION 'Task stream entries are immutable outside attributed redaction';
  END IF;
  IF mode_value NOT IN ('span', 'tombstone', 'author-erasure')
     OR reason_value NOT IN ('secret-hygiene', 'personal-data', 'owner-order')
     OR fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid Task stream redaction context';
  END IF;
  IF OLD.redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Task stream entry is already redacted';
  END IF;
  IF (NEW.id, NEW.stream_offset, NEW.task_id, NEW.provenance, NEW.event_type,
      NEW.outpost_service_id, NEW.outpost_visibility_tier, NEW.referenced_entry_id,
      NEW.report_id, NEW.quarantine_id, NEW.auto_promoted, NEW.safety_signal, NEW.metadata,
      NEW.legacy_source, NEW.legacy_source_id, NEW.created_at, NEW.via_gateway_service_id)
     IS DISTINCT FROM
     (OLD.id, OLD.stream_offset, OLD.task_id, OLD.provenance, OLD.event_type,
      OLD.outpost_service_id, OLD.outpost_visibility_tier, OLD.referenced_entry_id,
      OLD.report_id, OLD.quarantine_id, OLD.auto_promoted, OLD.safety_signal, OLD.metadata,
      OLD.legacy_source, OLD.legacy_source_id, OLD.created_at, OLD.via_gateway_service_id) THEN
    RAISE EXCEPTION 'Redaction may change content/author display only';
  END IF;
  IF mode_value IN ('span', 'tombstone') AND
     (NEW.author_principal_id, NEW.author_handle, NEW.author_role)
       IS DISTINCT FROM
     (OLD.author_principal_id, OLD.author_handle, OLD.author_role) THEN
    RAISE EXCEPTION 'Content redaction may not alter author attribution';
  END IF;
  IF mode_value = 'author-erasure' AND NEW.content IS DISTINCT FROM OLD.content THEN
    RAISE EXCEPTION 'Author erasure may not alter entry content';
  END IF;
  NEW.redacted_at := NOW();
  NEW.redacted_by_principal_id := actor;
  NEW.redaction_mode := mode_value;
  INSERT INTO task_stream_redactions (
    stream_entry_id, redacted_by_principal_id, mode, reason_category, destroyed_bytes_hmac
  ) VALUES (OLD.id, actor, mode_value, reason_value, fingerprint);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS via_gateway_service_id UUID REFERENCES services(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_updated_via_gateway_service_id UUID REFERENCES services(id) ON DELETE SET NULL;
