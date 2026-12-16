-- Migration 247: Task 89b72105 — Independent Background Verification Dispatch
-- for Tasks and individual Subtasks (Codex CLI routing, occurrence-once ack,
-- stale-evidence/revocation/role-change reconciliation, and Action Center buckets).
-- Replay-safe and idempotent.

CREATE TABLE IF NOT EXISTS task_verify_dispatch_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id INTEGER REFERENCES subtasks(id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('task', 'subtask')),
  scope_key TEXT NOT NULL CHECK (char_length(scope_key) BETWEEN 4 AND 64),
  occurrence_key TEXT NOT NULL CHECK (char_length(btrim(occurrence_key)) BETWEEN 8 AND 128),
  request_key TEXT NOT NULL CHECK (char_length(btrim(request_key)) BETWEEN 8 AND 128),
  evidence_revision TEXT NOT NULL CHECK (char_length(btrim(evidence_revision)) BETWEEN 1 AND 256),
  evidence_digest TEXT NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  permitted_actions JSONB NOT NULL DEFAULT '["inspect","approve","reject","escalate"]'::jsonb,
  parent_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  verifier_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  service_id UUID REFERENCES services(id) ON DELETE SET NULL,
  requested_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  dispatch_channel TEXT NOT NULL CHECK (dispatch_channel IN ('codex_cli', 'human_only', 'ineligible')),
  codex_run_id TEXT,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued',
    'acknowledged',
    'running',
    'passed',
    'rejected',
    'escalated',
    'stale_evidence',
    'revoked',
    'role_changed',
    'owner_intervened',
    'cancelled'
  )),
  queue_bucket TEXT NOT NULL CHECK (queue_bucket IN ('agent_pending', 'agent_working', 'human_required', 'resolved')),
  human_required_reason TEXT,
  checks_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  ack_count INTEGER NOT NULL DEFAULT 0 CHECK (ack_count >= 0),
  acked_at TIMESTAMPTZ,
  acked_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  verdict JSONB,
  verdict_evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  rework_feedback TEXT,
  reconciliation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tvdr_subtask_scope CHECK (
    (scope_kind = 'task' AND subtask_id IS NULL)
    OR (scope_kind = 'subtask' AND subtask_id IS NOT NULL)
  ),
  CONSTRAINT uq_tvdr_task_scope_occurrence UNIQUE (task_id, scope_key, occurrence_key),
  CONSTRAINT uq_tvdr_task_request_key UNIQUE (task_id, request_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tvdr_one_active_per_scope
  ON task_verify_dispatch_requests (task_id, scope_key)
  WHERE state IN ('queued', 'acknowledged', 'running');

CREATE INDEX IF NOT EXISTS ix_tvdr_bucket_lookup
  ON task_verify_dispatch_requests (queue_bucket, updated_at DESC, task_id);

CREATE INDEX IF NOT EXISTS ix_tvdr_task_created
  ON task_verify_dispatch_requests (task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_verify_dispatch_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dispatch_id UUID NOT NULL REFERENCES task_verify_dispatch_requests(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event_kind TEXT NOT NULL CHECK (event_kind IN (
    'requested',
    'acknowledged',
    'started',
    'reconnected',
    'deduped',
    'stale_evidence',
    'revoked',
    'role_changed',
    'owner_intervened',
    'verdict_passed',
    'verdict_rejected',
    'verdict_escalated',
    'cancelled'
  )),
  actor_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  actor_handle TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_tvde_dispatch
  ON task_verify_dispatch_events (dispatch_id, created_at ASC);

CREATE OR REPLACE FUNCTION task_verify_dispatch_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Verify dispatch events are append-only history' USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS trg_task_verify_dispatch_events_append_only ON task_verify_dispatch_events;
CREATE TRIGGER trg_task_verify_dispatch_events_append_only
  BEFORE UPDATE OR DELETE ON task_verify_dispatch_events
  FOR EACH ROW EXECUTE FUNCTION task_verify_dispatch_events_append_only();

COMMENT ON TABLE task_verify_dispatch_requests IS
  'Task 89b72105: Scoped task/subtask independent verification dispatch with Codex CLI routing, once-per-occurrence ack, and reconciliation.';
COMMENT ON TABLE task_verify_dispatch_events IS
  'Task 89b72105: Append-only audit trail for verification dispatches, acks, reconnects, revocations, stale evidence, and independent verdicts.';
