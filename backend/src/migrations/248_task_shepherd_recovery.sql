-- Migration 246: Task 1083e8af — Bounded Shepherd Recovery (up to 3 safe attempts)
-- & Escalation Blocker Metadata. Builds cleanly atop 247_task_review_controls.sql.
-- Replay-safe and idempotent.

-- 1. Widen task_stuck_escalations to record Shepherd recovery exhaustion,
-- early Shepherd escalations, and structured blocker/support/grant fields.
ALTER TABLE task_stuck_escalations
  DROP CONSTRAINT IF EXISTS task_stuck_escalations_origin_check;

ALTER TABLE task_stuck_escalations
  ADD CONSTRAINT task_stuck_escalations_origin_check
  CHECK (origin IN ('assignee_blocker', 'shepherd_recovery_exhausted', 'shepherd_early_escalation'));

ALTER TABLE task_stuck_escalations
  ADD COLUMN IF NOT EXISTS blocker_category TEXT
    CHECK (blocker_category IS NULL OR blocker_category IN ('decision_needed', 'access_missing', 'device_offline', 'external_blocker')),
  ADD COLUMN IF NOT EXISTS required_authority_hint TEXT
    CHECK (required_authority_hint IS NULL OR char_length(btrim(required_authority_hint)) BETWEEN 1 AND 500),
  ADD COLUMN IF NOT EXISTS target_service_id UUID REFERENCES services(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS support_guidance TEXT
    CHECK (support_guidance IS NULL OR char_length(btrim(support_guidance)) BETWEEN 1 AND 8000),
  ADD COLUMN IF NOT EXISTS grant_reference TEXT
    CHECK (grant_reference IS NULL OR char_length(btrim(grant_reference)) BETWEEN 1 AND 1000);

-- Preserve 245 immutability invariants while keeping new raised facts immutable
-- and allowing support_guidance / grant_reference to be written once.
CREATE OR REPLACE FUNCTION task_stuck_escalations_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.status_before IS DISTINCT FROM OLD.status_before
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.question IS DISTINCT FROM OLD.question
     OR NEW.evidence IS DISTINCT FROM OLD.evidence
     OR NEW.safe_next_step IS DISTINCT FROM OLD.safe_next_step
     OR NEW.raised_by_handle IS DISTINCT FROM OLD.raised_by_handle
     OR NEW.request_key IS DISTINCT FROM OLD.request_key
     OR NEW.raised_at IS DISTINCT FROM OLD.raised_at
     OR NEW.blocker_category IS DISTINCT FROM OLD.blocker_category
     OR NEW.required_authority_hint IS DISTINCT FROM OLD.required_authority_hint
     OR NEW.target_service_id IS DISTINCT FROM OLD.target_service_id THEN
    RAISE EXCEPTION 'A raised Stuck escalation is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.response IS NOT NULL AND (NEW.response IS DISTINCT FROM OLD.response
     OR NEW.responded_at IS DISTINCT FROM OLD.responded_at) THEN
    RAISE EXCEPTION 'A recorded Stuck response is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.support_guidance IS NOT NULL AND NEW.support_guidance IS DISTINCT FROM OLD.support_guidance THEN
    RAISE EXCEPTION 'Recorded Stuck support guidance is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.grant_reference IS NOT NULL AND NEW.grant_reference IS DISTINCT FROM OLD.grant_reference THEN
    RAISE EXCEPTION 'Recorded Stuck grant reference is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.resolved_at IS NOT NULL AND NEW.resolved_at IS DISTINCT FROM OLD.resolved_at THEN
    RAISE EXCEPTION 'A resolved Stuck escalation is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- 2. Episode tracking: an active recovery episode runs 0..3 attempts and resets
-- ONLY when verified progress closes it into 'recovered' or 'superseded'.
CREATE TABLE IF NOT EXISTS task_shepherd_recovery_episodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  episode_no INTEGER NOT NULL CHECK (episode_no >= 1),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'recovered', 'escalated', 'superseded')),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('true_stuck', 'inactivity_in_progress', 'stalled_dispatch')),
  attempts_used INTEGER NOT NULL DEFAULT 0 CHECK (attempts_used BETWEEN 0 AND 3),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts = 3),
  cooldown_until TIMESTAMPTZ,
  remaining_blocker TEXT CHECK (remaining_blocker IS NULL OR char_length(btrim(remaining_blocker)) BETWEEN 1 AND 4000),
  next_eligible_action TEXT CHECK (next_eligible_action IS NULL OR char_length(btrim(next_eligible_action)) BETWEEN 1 AND 500),
  escalated_escalation_id UUID REFERENCES task_stuck_escalations(id) ON DELETE SET NULL,
  verified_progress_kind TEXT,
  verified_progress_ref TEXT CHECK (verified_progress_ref IS NULL OR char_length(btrim(verified_progress_ref)) BETWEEN 1 AND 500),
  verified_progress_at TIMESTAMPTZ,
  verified_progress_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  last_ack_at TIMESTAMPTZ,
  last_ack_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  opened_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_tsre_task_episode UNIQUE (task_id, episode_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tsre_one_active_per_task
  ON task_shepherd_recovery_episodes (task_id)
  WHERE status IN ('open', 'escalated');

CREATE INDEX IF NOT EXISTS ix_tsre_task_recent
  ON task_shepherd_recovery_episodes (task_id, episode_no DESC);

-- 3. Bounded attempt ledger (1..3): concurrent 4th attempt or duplicate request/notification
-- delivery is strictly excluded at database constraint level.
CREATE TABLE IF NOT EXISTS task_shepherd_recovery_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  episode_id UUID NOT NULL REFERENCES task_shepherd_recovery_episodes(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no SMALLINT NOT NULL CHECK (attempt_no BETWEEN 1 AND 3),
  request_key TEXT NOT NULL CHECK (char_length(request_key) BETWEEN 8 AND 128),
  notification_key TEXT CHECK (notification_key IS NULL OR char_length(notification_key) BETWEEN 4 AND 128),
  actor_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  actor_handle TEXT NOT NULL,
  actor_harness TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK (action_kind IN (
    'factual_answer', 'precision_question', 'unclaimed_todo_rearm', 'diagnostic_nudge', 'early_escalation'
  )),
  outcome TEXT NOT NULL CHECK (outcome IN ('recovered', 'progressed', 'no_progress', 'escalated')),
  summary TEXT NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 4000),
  question TEXT CHECK (question IS NULL OR char_length(btrim(question)) BETWEEN 1 AND 4000),
  remaining_blocker TEXT CHECK (remaining_blocker IS NULL OR char_length(btrim(remaining_blocker)) BETWEEN 1 AND 4000),
  next_eligible_action TEXT CHECK (next_eligible_action IS NULL OR char_length(btrim(next_eligible_action)) BETWEEN 1 AND 500),
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_tsra_episode_attempt_no UNIQUE (episode_id, attempt_no),
  CONSTRAINT uq_tsra_task_request_key UNIQUE (task_id, request_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tsra_episode_notification_key
  ON task_shepherd_recovery_attempts (episode_id, notification_key)
  WHERE notification_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_tsra_task_created
  ON task_shepherd_recovery_attempts (task_id, created_at DESC, attempt_no DESC);

CREATE OR REPLACE FUNCTION task_shepherd_recovery_attempts_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Shepherd recovery attempts are append-only history' USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS trg_task_shepherd_recovery_attempts_append_only ON task_shepherd_recovery_attempts;
CREATE TRIGGER trg_task_shepherd_recovery_attempts_append_only
  BEFORE UPDATE OR DELETE ON task_shepherd_recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION task_shepherd_recovery_attempts_append_only();

COMMENT ON TABLE task_shepherd_recovery_episodes IS
  'Task 1083e8af: bounded Shepherd recovery episodes (max 3 attempts; resets only on verified progress).';
COMMENT ON TABLE task_shepherd_recovery_attempts IS
  'Task 1083e8af: idempotent, append-only Shepherd recovery attempt history (1..3).';
