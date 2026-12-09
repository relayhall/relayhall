-- Migration 215 (reserved in RESERVED): F8 Messaging Gateway Completion & Hardening v1.1 (E1116)
-- Depends only on 199_gateway_core_contract.sql / 200_gateway_change_targets.sql / 202_codemap_cq2_cq3_contract.sql.
-- Replay-safe DDL; zero edits to existing rows.
-- Incorporates Q1 A, Q2 B (zero sealed token storage), Q3 A, Q4 A, Q5 A.

-- 1. Broker audiences & 3-arm entitlement allowlist (6bc12905 G-7, Q8, Appendix C.6)
CREATE TABLE IF NOT EXISTS gateway_broker_audiences (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  broker_service_id        UUID NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
  introspector_service_id  UUID NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
  gateway_service_id       UUID NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
  installation_id          UUID NOT NULL REFERENCES gateway_installations(id) ON DELETE RESTRICT,
  relevant_group_ids       UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  venue_selector_map       JSONB NOT NULL DEFAULT '{}'::jsonb,
  gateway_selector_map     JSONB NOT NULL DEFAULT '{}'::jsonb,
  subject_selector_mode    VARCHAR(32) NOT NULL DEFAULT 'opaque_account_ref'
                           CHECK (subject_selector_mode IN ('opaque_account_ref', 'group_intersection_only')),
  bound_by_principal_id    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  bound_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at               TIMESTAMPTZ,
  revoked_by_principal_id  UUID REFERENCES principals(id) ON DELETE SET NULL,
  revoke_reason            TEXT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gateway_broker_audiences_distinct_services_check CHECK (
    broker_service_id <> gateway_service_id AND introspector_service_id <> gateway_service_id
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_gateway_broker_audiences_active
  ON gateway_broker_audiences (broker_service_id, gateway_service_id, installation_id)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_gateway_broker_audiences_introspector
  ON gateway_broker_audiences (introspector_service_id, broker_service_id)
  WHERE revoked_at IS NULL;

-- 2. Extend gateway_obo_credentials with audience binding & bounded Q2-B pre-use redelivery (zero sealed token storage)
ALTER TABLE gateway_obo_credentials
  ADD COLUMN IF NOT EXISTS audience_kind VARCHAR(16) NOT NULL DEFAULT 'board'
    CHECK (audience_kind IN ('board', 'broker')),
  ADD COLUMN IF NOT EXISTS audience_service_id UUID REFERENCES services(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS broker_audience_id UUID REFERENCES gateway_broker_audiences(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS first_used_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS redelivery_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS redelivery_consumed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS operation_digest CHAR(64);

ALTER TABLE gateway_obo_credentials DROP CONSTRAINT IF EXISTS gateway_obo_credentials_audience_shape_check;
ALTER TABLE gateway_obo_credentials ADD CONSTRAINT gateway_obo_credentials_audience_shape_check CHECK (
  (audience_kind = 'board' AND audience_service_id IS NULL AND broker_audience_id IS NULL)
  OR (audience_kind = 'broker' AND audience_service_id IS NOT NULL AND broker_audience_id IS NOT NULL)
);

ALTER TABLE gateway_obo_credentials DROP CONSTRAINT IF EXISTS gateway_obo_credentials_operation_digest_check;
ALTER TABLE gateway_obo_credentials ADD CONSTRAINT gateway_obo_credentials_operation_digest_check CHECK (
  operation_digest IS NULL OR operation_digest ~ '^[0-9a-f]{64}$'
);

-- 3. Extend gateway_event_dedup for bounded source-bound Q2-B redelivery convergence
ALTER TABLE gateway_event_dedup
  ADD COLUMN IF NOT EXISTS source_credential_id UUID REFERENCES principal_credentials(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS minted_obo_credential_id UUID REFERENCES principal_credentials(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS redelivery_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS redelivery_consumed_at TIMESTAMPTZ;

-- 4. Venue clearance epoch acknowledgement & passive-reader membership watchdog (6bc12905 §2, §7.3, Q2)
CREATE TABLE IF NOT EXISTS gateway_venue_watchdog_state (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue_binding_id         UUID NOT NULL UNIQUE REFERENCES gateway_venue_bindings(id) ON DELETE CASCADE,
  last_checked_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_acknowledged_epoch  BIGINT NOT NULL DEFAULT 0,
  surplus_member_count     INTEGER NOT NULL DEFAULT 0 CHECK (surplus_member_count >= 0),
  muted_reason             VARCHAR(32) CHECK (muted_reason IN ('surplus_membership', 'stale_check', 'epoch_unacked')),
  override_until           TIMESTAMPTZ,
  override_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  override_reason          TEXT,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Digest-bound Subject-Creator confirmation (6bc12905 §4.4, Q9)
CREATE TABLE IF NOT EXISTS gateway_confirmed_operations (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gateway_service_id       UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  subject_account_id       UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  venue_ref                TEXT NOT NULL,
  operation_kind           VARCHAR(32) NOT NULL CHECK (operation_kind IN ('task.report.save', 'report.create', 'report.update', 'task.stream.append')),
  operation_digest         CHAR(64) NOT NULL CHECK (operation_digest ~ '^[0-9a-f]{64}$'),
  confirmed_event_id       VARCHAR(255),
  confirmed_at             TIMESTAMPTZ,
  consumed_at              TIMESTAMPTZ,
  expires_at               TIMESTAMPTZ NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_gateway_confirmed_ops_lookup
  ON gateway_confirmed_operations (gateway_service_id, subject_account_id, venue_ref, operation_digest)
  WHERE consumed_at IS NULL;

ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS created_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS request_source_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS operation_confirmation_id UUID REFERENCES gateway_confirmed_operations(id) ON DELETE SET NULL;

-- 6. Replica-safe OBO mint & notification endpoint rate slots
CREATE TABLE IF NOT EXISTS gateway_mint_rate (
  rate_key           TEXT PRIMARY KEY,
  window_started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mints              INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS notification_dispatch_rate (
  endpoint_id        UUID PRIMARY KEY REFERENCES notification_endpoints(id) ON DELETE CASCADE,
  last_dispatched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Outbound delivery ledger & dead-letter queue (idempotency + bounded retry 10/24h + DLQ, Q3 A)
CREATE TABLE IF NOT EXISTS gateway_outbound_deliveries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_kind      VARCHAR(32) NOT NULL CHECK (channel_kind IN ('webhook_work', 'webhook_obs', 'notification_webhook', 'gateway_callback')),
  target_id         UUID NOT NULL,
  idempotency_key   VARCHAR(255) NOT NULL,
  event_name        VARCHAR(128) NOT NULL,
  object_type       VARCHAR(64) NOT NULL,
  object_id         TEXT NOT NULL,
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts BETWEEN 1 AND 50),
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at      TIMESTAMPTZ,
  dead_lettered_at  TIMESTAMPTZ,
  last_http_status  INTEGER,
  last_error_code   VARCHAR(64),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- E1085 invariant enforced at schema boundary: outbound webhook/gateway delivery ledger NEVER accepts approval objects/events
  CONSTRAINT gateway_outbound_deliveries_no_approval_webhooks CHECK (
    object_type <> 'approval' AND event_name NOT LIKE 'approval.%'
  ),
  CONSTRAINT uq_gateway_outbound_idempotency UNIQUE (channel_kind, target_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS ix_gateway_outbound_due
  ON gateway_outbound_deliveries (next_attempt_at)
  WHERE delivered_at IS NULL AND dead_lettered_at IS NULL;

CREATE TABLE IF NOT EXISTS webhook_dead_letters (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id       UUID REFERENCES gateway_outbound_deliveries(id) ON DELETE SET NULL,
  channel_kind      VARCHAR(32) NOT NULL CHECK (channel_kind IN ('webhook_work', 'webhook_obs', 'notification_webhook', 'gateway_callback')),
  target_id         UUID NOT NULL,
  event_name        VARCHAR(128) NOT NULL,
  object_type       VARCHAR(64) NOT NULL,
  object_id         TEXT NOT NULL,
  attempts          INTEGER NOT NULL,
  last_http_status  INTEGER,
  last_error_code   VARCHAR(64),
  dead_lettered_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  replayed_at       TIMESTAMPTZ,
  replayed_by       UUID REFERENCES principals(id) ON DELETE SET NULL,
  CONSTRAINT webhook_dead_letters_no_approval_webhooks CHECK (
    object_type <> 'approval' AND event_name NOT LIKE 'approval.%'
  )
);

-- 8. Secret custody & signing constraint alignment on services (101_webhook_subscriptions.sql:281-285;
--    SSRF/URL/DNS checks are enforced at registration and dial time in TypeScript via outboundAddressPolicy)
ALTER TABLE services
  ADD COLUMN IF NOT EXISTS delivery_secret_env VARCHAR(128);

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_webhook_requires_signing;
ALTER TABLE services ADD CONSTRAINT services_webhook_requires_signing
  CHECK (
    delivery_mode <> 'webhook'
    OR (
      delivery_endpoint IS NOT NULL AND length(delivery_endpoint) > 0
      AND (
        (delivery_secret IS NOT NULL AND length(delivery_secret) > 0)
        OR NULLIF(btrim(delivery_secret_env), '') IS NOT NULL
      )
    )
  );

-- 9. C2 Group-Principal guards on new actor/subject columns ('146_group_principal_kind.sql:92, 218')
DROP TRIGGER IF EXISTS trg_gateway_broker_audiences_bound_by_not_group ON gateway_broker_audiences;
CREATE TRIGGER trg_gateway_broker_audiences_bound_by_not_group
  BEFORE INSERT OR UPDATE OF bound_by_principal_id ON gateway_broker_audiences
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('bound_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_broker_audiences_revoked_by_not_group ON gateway_broker_audiences;
CREATE TRIGGER trg_gateway_broker_audiences_revoked_by_not_group
  BEFORE INSERT OR UPDATE OF revoked_by_principal_id ON gateway_broker_audiences
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('revoked_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_venue_watchdog_override_by_not_group ON gateway_venue_watchdog_state;
CREATE TRIGGER trg_gateway_venue_watchdog_override_by_not_group
  BEFORE INSERT OR UPDATE OF override_by_principal_id ON gateway_venue_watchdog_state
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('override_by_principal_id');
DROP TRIGGER IF EXISTS trg_gateway_confirmed_ops_subject_not_group ON gateway_confirmed_operations;
CREATE TRIGGER trg_gateway_confirmed_ops_subject_not_group
  BEFORE INSERT OR UPDATE OF subject_account_id ON gateway_confirmed_operations
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_reference('subject_account_id');
DROP TRIGGER IF EXISTS trg_webhook_dead_letters_replayed_by_not_group ON webhook_dead_letters;
CREATE TRIGGER trg_webhook_dead_letters_replayed_by_not_group
  BEFORE INSERT OR UPDATE OF replayed_by ON webhook_dead_letters
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('replayed_by');
DROP TRIGGER IF EXISTS trg_reports_created_by_not_group ON reports;
CREATE TRIGGER trg_reports_created_by_not_group
  BEFORE INSERT OR UPDATE OF created_by_principal_id ON reports
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor('created_by_principal_id');
DROP TRIGGER IF EXISTS trg_reports_request_source_not_group ON reports;
CREATE TRIGGER trg_reports_request_source_not_group
  BEFORE INSERT OR UPDATE OF request_source_principal_id ON reports
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_reference('request_source_principal_id');

-- 10. Change-request target check coordination: copied from 202_codemap_cq2_cq3_contract.sql (78 targets) + 2 F8 targets = 80 total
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
    'knowledge.repository_rebuild',
    'gateway.broker_audience', 'gateway.watchdog_override'
  ));
