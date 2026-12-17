-- 262_session_events_usage_attribution_backfill_index.sql
-- Wave 18 (task e9535832): partial ascending index supporting the bounded
-- background backfill sweeper and pending-backfill count on historical
-- session_events without scanning non-model or unattributed events.
-- Idempotent and replay-safe within one implicit transaction (no BEGIN/COMMIT).

CREATE INDEX IF NOT EXISTS idx_session_events_usage_attribution_backfill
  ON session_events (observed_at ASC, event_id ASC)
  WHERE account_id IS NOT NULL
    AND connector_id IS NOT NULL
    AND event_kind IN ('model_call', 'usage', 'turn', 'agent_step', 'session', 'tool_call');
