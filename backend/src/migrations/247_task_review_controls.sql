-- Card 1f225c9f: explain Stuck, count rework once, let a human extend the limit.
--
-- Two append-only ledgers beside the existing review-attempt counter
-- (tasks.attempt_count / tasks.max_retries, migration 051) and the separate
-- run-retry counter (tasks.run_attempt_count / tasks.max_run_retries, 214).
-- Neither ledger adds a column to `tasks`, so the server-written column
-- contract is unchanged.
--
--  * task_stuck_escalations: a direct Stuck raised by the assignee or
--    implementer before submission. It records the reason, the specific human
--    question, current evidence and a safe next step, who raised it and when,
--    and the owner's response. It consumes no review attempt and no run retry.
--  * task_review_limit_extensions: an authorized human's bounded addition to
--    the review-attempt limit, with prior/new limit, attempts consumed,
--    remaining before/after, actor, channel and reason. Rows are never
--    rewritten; resuming the Task is a separate authorized act.

CREATE TABLE IF NOT EXISTS task_stuck_escalations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT 'assignee_blocker' CHECK (origin IN ('assignee_blocker')),
  status_before TEXT NOT NULL CHECK (status_before IN ('todo', 'in-progress')),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 4000),
  question TEXT NOT NULL CHECK (char_length(btrim(question)) BETWEEN 1 AND 4000),
  evidence TEXT NOT NULL CHECK (char_length(btrim(evidence)) BETWEEN 1 AND 8000),
  safe_next_step TEXT NOT NULL CHECK (char_length(btrim(safe_next_step)) BETWEEN 1 AND 4000),
  raised_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  raised_by_handle TEXT NOT NULL,
  request_key TEXT NOT NULL CHECK (char_length(request_key) BETWEEN 8 AND 128),
  raised_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  response TEXT CHECK (response IS NULL OR char_length(btrim(response)) BETWEEN 1 AND 8000),
  responded_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  responded_by_handle TEXT,
  responded_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  resolved_by_handle TEXT,
  CONSTRAINT task_stuck_escalations_request_key_unique UNIQUE (task_id, request_key),
  CONSTRAINT task_stuck_escalations_response_shape CHECK (
    (response IS NULL AND responded_at IS NULL AND responded_by_handle IS NULL)
    OR (response IS NOT NULL AND responded_at IS NOT NULL AND responded_by_handle IS NOT NULL)
  ),
  CONSTRAINT task_stuck_escalations_resolution_shape CHECK (
    (resolved_at IS NULL AND resolved_by_handle IS NULL)
    OR (resolved_at IS NOT NULL AND resolved_by_handle IS NOT NULL)
  )
);

-- At most one open (unresolved) direct Stuck per Task.
CREATE UNIQUE INDEX IF NOT EXISTS ux_task_stuck_escalations_open
  ON task_stuck_escalations (task_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_task_stuck_escalations_task
  ON task_stuck_escalations (task_id, raised_at DESC);

-- The raised facts are immutable; only the response and the resolution are
-- filled in, once each.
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
     OR NEW.raised_at IS DISTINCT FROM OLD.raised_at THEN
    RAISE EXCEPTION 'A raised Stuck escalation is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.response IS NOT NULL AND (NEW.response IS DISTINCT FROM OLD.response
     OR NEW.responded_at IS DISTINCT FROM OLD.responded_at) THEN
    RAISE EXCEPTION 'A recorded Stuck response is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.resolved_at IS NOT NULL AND NEW.resolved_at IS DISTINCT FROM OLD.resolved_at THEN
    RAISE EXCEPTION 'A resolved Stuck escalation is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_stuck_escalations_guard ON task_stuck_escalations;
CREATE TRIGGER trg_task_stuck_escalations_guard
  BEFORE UPDATE ON task_stuck_escalations
  FOR EACH ROW EXECUTE FUNCTION task_stuck_escalations_guard();

CREATE TABLE IF NOT EXISTS task_review_limit_extensions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('panel', 'main_connector')),
  actor_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  actor_handle TEXT NOT NULL,
  instructed_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  instructed_by_handle TEXT,
  instruction TEXT CHECK (instruction IS NULL OR char_length(btrim(instruction)) BETWEEN 1 AND 4000),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 4000),
  guidance TEXT CHECK (guidance IS NULL OR char_length(btrim(guidance)) BETWEEN 1 AND 8000),
  prior_limit INTEGER NOT NULL CHECK (prior_limit BETWEEN 1 AND 10),
  new_limit INTEGER NOT NULL CHECK (new_limit BETWEEN 1 AND 10),
  attempts_used INTEGER NOT NULL CHECK (attempts_used >= 0),
  remaining_before INTEGER NOT NULL CHECK (remaining_before >= 0),
  remaining_after INTEGER NOT NULL CHECK (remaining_after >= 0),
  request_key TEXT NOT NULL CHECK (char_length(request_key) BETWEEN 8 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT task_review_limit_extensions_request_key_unique UNIQUE (task_id, request_key),
  CONSTRAINT task_review_limit_extensions_bounded CHECK (new_limit > prior_limit AND new_limit - prior_limit <= 3),
  CONSTRAINT task_review_limit_extensions_arithmetic CHECK (
    remaining_before = GREATEST(prior_limit - attempts_used, 0)
    AND remaining_after = GREATEST(new_limit - attempts_used, 0)
  ),
  CONSTRAINT task_review_limit_extensions_main_instruction CHECK (
    channel <> 'main_connector' OR (instruction IS NOT NULL AND instructed_by_handle IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ix_task_review_limit_extensions_task
  ON task_review_limit_extensions (task_id, created_at DESC);

CREATE OR REPLACE FUNCTION task_review_limit_extensions_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Review limit extensions are append-only history' USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS trg_task_review_limit_extensions_append_only ON task_review_limit_extensions;
CREATE TRIGGER trg_task_review_limit_extensions_append_only
  BEFORE UPDATE ON task_review_limit_extensions
  FOR EACH ROW EXECUTE FUNCTION task_review_limit_extensions_append_only();

COMMENT ON TABLE task_stuck_escalations IS
  'Card 1f225c9f: direct Stuck raised by the assignee/implementer before submission; consumes no review attempt or run retry.';
COMMENT ON TABLE task_review_limit_extensions IS
  'Card 1f225c9f: append-only authorized human additions to tasks.max_retries (review attempts), never self-extension.';
