-- 246_board_publication_pilot.sql
-- Task 778bb8e5 (BOARD-ADMISSION-DESIGN-v2.md / Report 21e3ecbe):
-- Board-to-RelayBrain v2 publication pilot tables, authoritative withdrawal
-- ledger, single-use broker release nonces, and per-deployment authorization
-- generation guard.
--
-- SAFETY INVARIANTS:
--   1. Existing deployments have NO enabled rows by default (`enabled = FALSE`),
--      keeping Board-to-RelayBrain publication OFF until explicitly authorized.
--   2. Every authority-affecting mutation advances `authz_generation` inside its
--      own transaction via statement-level triggers (zero-row no-op when OFF).
--   3. Retained ledger and head state enable signed withdrawal decisions even
--      after the underlying Task or Report is deleted or moved.

CREATE TABLE IF NOT EXISTS board_publication_deployments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deployment_id TEXT NOT NULL UNIQUE,
  source_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  broker_service_id UUID NULL REFERENCES services(id) ON DELETE SET NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  policy_generation BIGINT NOT NULL DEFAULT 1 CHECK (policy_generation >= 1),
  authz_generation BIGINT NOT NULL DEFAULT 1 CHECK (authz_generation >= 1),
  approved_project_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[],
  compartment_map JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(compartment_map) = 'object'),
  capability_ttl_seconds INTEGER NOT NULL DEFAULT 30 CHECK (capability_ttl_seconds BETWEEN 5 AND 30),
  grant_ttl_seconds INTEGER NOT NULL DEFAULT 5 CHECK (grant_ttl_seconds BETWEEN 1 AND 5),
  last_successful_sync_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_board_pub_deployments_source
  ON board_publication_deployments (source_id)
  WHERE enabled = TRUE;

CREATE TABLE IF NOT EXISTS board_publication_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deployment_id TEXT NOT NULL REFERENCES board_publication_deployments(deployment_id) ON DELETE CASCADE,
  object_kind TEXT NOT NULL CHECK (object_kind IN ('task', 'report')),
  object_id UUID NOT NULL,
  decision_seq BIGINT NOT NULL CHECK (decision_seq >= 1),
  decision TEXT NOT NULL CHECK (decision IN ('publish', 'withdraw')),
  project_id UUID NULL,
  compartment_id UUID NULL,
  source_revision TEXT NOT NULL,
  payload_digest TEXT NULL,
  policy_generation BIGINT NOT NULL CHECK (policy_generation >= 1),
  removal_reason TEXT NULL,
  signed_decision TEXT NOT NULL,
  outbox_state TEXT NOT NULL DEFAULT 'pending' CHECK (outbox_state IN ('pending', 'acked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (deployment_id, object_kind, object_id, decision_seq),
  CHECK (
    (decision = 'publish' AND payload_digest IS NOT NULL AND project_id IS NOT NULL AND compartment_id = project_id)
    OR (decision = 'withdraw' AND payload_digest IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS ix_board_pub_ledger_outbox
  ON board_publication_ledger (deployment_id, outbox_state, decision_seq);

CREATE INDEX IF NOT EXISTS ix_board_pub_ledger_seq
  ON board_publication_ledger (deployment_id, decision_seq);

CREATE TABLE IF NOT EXISTS board_publication_heads (
  deployment_id TEXT NOT NULL REFERENCES board_publication_deployments(deployment_id) ON DELETE CASCADE,
  object_kind TEXT NOT NULL CHECK (object_kind IN ('task', 'report')),
  object_id UUID NOT NULL,
  last_decision_seq BIGINT NOT NULL CHECK (last_decision_seq >= 1),
  last_decision TEXT NOT NULL CHECK (last_decision IN ('publish', 'withdraw')),
  project_id UUID NULL,
  compartment_id UUID NULL,
  source_revision TEXT NOT NULL,
  payload_digest TEXT NULL,
  policy_generation BIGINT NOT NULL CHECK (policy_generation >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (deployment_id, object_kind, object_id)
);

CREATE INDEX IF NOT EXISTS ix_board_pub_heads_published
  ON board_publication_heads (deployment_id, project_id, object_kind, object_id)
  WHERE last_decision = 'publish';

CREATE TABLE IF NOT EXISTS board_publication_nonces (
  nonce TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES board_publication_deployments(deployment_id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS ix_board_pub_nonces_expires
  ON board_publication_nonces (expires_at);

CREATE OR REPLACE FUNCTION bump_board_publication_authz_generation()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE board_publication_deployments
     SET authz_generation = authz_generation + 1,
         updated_at = NOW()
   WHERE enabled = TRUE;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_bp_authz_grants ON grants;
CREATE TRIGGER trg_bp_authz_grants
  AFTER INSERT OR UPDATE OR DELETE ON grants
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_object_role_grants ON object_role_grants;
CREATE TRIGGER trg_bp_authz_object_role_grants
  AFTER INSERT OR UPDATE OR DELETE ON object_role_grants
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_group_members ON group_members;
CREATE TRIGGER trg_bp_authz_group_members
  AFTER INSERT OR UPDATE OR DELETE ON group_members
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_projects ON projects;
CREATE TRIGGER trg_bp_authz_projects
  AFTER INSERT OR UPDATE OR DELETE ON projects
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_phases ON phases;
CREATE TRIGGER trg_bp_authz_phases
  AFTER INSERT OR UPDATE OR DELETE ON phases
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_tasks ON tasks;
CREATE TRIGGER trg_bp_authz_tasks
  AFTER INSERT OR UPDATE OR DELETE ON tasks
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_reports ON reports;
CREATE TRIGGER trg_bp_authz_reports
  AFTER INSERT OR UPDATE OR DELETE ON reports
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_task_references ON task_references;
CREATE TRIGGER trg_bp_authz_task_references
  AFTER INSERT OR UPDATE OR DELETE ON task_references
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();

DROP TRIGGER IF EXISTS trg_bp_authz_task_assignments ON task_assignments;
CREATE TRIGGER trg_bp_authz_task_assignments
  AFTER INSERT OR UPDATE OR DELETE ON task_assignments
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();
