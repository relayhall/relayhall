-- 252_action_queue_reconciliation.sql
-- Card 68396ce9: Action Center — Backlog reconciliation, per-project opt-in staged
-- agent rollout policy (strictly disabled by default), immutable rollout audit
-- log, and verifiable baseline / pre-rollout / post-rollout / rollback snapshots.
--
-- Replay-safe (`IF NOT EXISTS`), zero mutations to existing tasks/actions/roles.
-- Slots 246 and 247 are reserved in RESERVED for sibling lanes (1083e8af/e40a192e
-- and 89b72105). No COMMIT statement.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Per-Project Opt-In Staged Agent Rollout Policies (Default Disabled)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS project_agent_rollout_policies (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  rollout_mode TEXT NOT NULL DEFAULT 'disabled',
  approved_test_device_id UUID,
  allow_verifier_role BOOLEAN NOT NULL DEFAULT FALSE,
  allow_shepherd_role BOOLEAN NOT NULL DEFAULT FALSE,
  allow_worker_role BOOLEAN NOT NULL DEFAULT FALSE,
  preserve_explicit_human_requests BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  updated_by_handle TEXT,
  update_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT project_agent_rollout_mode_check
    CHECK (rollout_mode IN ('disabled', 'preview_only', 'enabled'))
);

-- ---------------------------------------------------------------------------
-- 2. Immutable Action Queue Reconciliation Snapshots (Baseline & Audit Trail)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS action_queue_reconciliation_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  captured_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  captured_by_handle TEXT NOT NULL,
  snapshot_kind TEXT NOT NULL,
  total_items INTEGER NOT NULL CHECK (total_items >= 0),
  human_required_count INTEGER NOT NULL CHECK (human_required_count >= 0),
  agent_eligible_count INTEGER NOT NULL CHECK (agent_eligible_count >= 0),
  bucket_counts JSONB NOT NULL,
  summary JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT action_queue_snapshot_kind_check
    CHECK (snapshot_kind IN ('baseline', 'reconciliation', 'pre_rollout', 'post_rollout', 'rollback'))
);

CREATE INDEX IF NOT EXISTS idx_aqrs_project_created
  ON action_queue_reconciliation_snapshots (project_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_aqrs_actor_created
  ON action_queue_reconciliation_snapshots (captured_by_principal_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 3. Immutable Per-Project Rollout & Isolation Audit Log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS project_agent_rollout_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  actor_handle TEXT NOT NULL,
  action TEXT NOT NULL,
  previous_policy JSONB NOT NULL,
  next_policy JSONB NOT NULL,
  affected_task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT project_agent_rollout_audit_action_check
    CHECK (action IN ('preview_generated', 'opt_in_enabled', 'disabled_rollback', 'isolated_role_verified'))
);

CREATE INDEX IF NOT EXISTS idx_para_project_created
  ON project_agent_rollout_audit (project_id, created_at DESC);
