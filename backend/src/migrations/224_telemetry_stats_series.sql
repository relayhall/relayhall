-- 224_telemetry_stats_series.sql — E1202 S1 interactive Stats (card bfdb4229, design STATS-INTERACTIVE-DESIGN-v2, slot shifted 217 -> 224).
-- Additive only: three new tables, one secondary index, one seed row in telemetry_session_days_state.
-- Note: REFERENCES principals(id) takes a brief SHARE ROW EXCLUSIVE lock on principals during CREATE TABLE.
-- No existing table, row, function or trigger is touched. Replay-safe (IF NOT EXISTS / ON CONFLICT DO NOTHING);
-- no BEGIN/COMMIT.

-- Per-day distinct active sessions per (account, connector, harness). TS-9 aggregate: no session_ref, no agent id;
-- kept like telemetry_usage_rollups_daily. The PK leads with usage_day, so root day-range reads use it.
CREATE TABLE IF NOT EXISTS telemetry_session_days (
  usage_day       DATE NOT NULL,
  account_id      UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  source_product  TEXT NOT NULL,
  sessions        BIGINT NOT NULL CHECK (sessions >= 0),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (usage_day, account_id, connector_id, source_product)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_session_days_account_day
  ON telemetry_session_days (account_id, usage_day DESC);

-- UTC days whose hourly session buckets were expired WITHOUT a freeze (forced expiry only). Read as "not recorded".
CREATE TABLE IF NOT EXISTS telemetry_session_day_gaps (
  usage_day    DATE PRIMARY KEY,
  reason       TEXT NOT NULL CHECK (reason IN ('forced_expiry')),
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One control row for the freeze step.
CREATE TABLE IF NOT EXISTS telemetry_session_days_state (
  id                    INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  recorded_from         DATE,          -- NULL until the first successful freeze; earliest complete day
  frozen_through        DATE,          -- last closed UTC day covered by the latest successful freeze
  consecutive_failures  INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_success_at       TIMESTAMPTZ,
  last_failure_at       TIMESTAMPTZ
);

INSERT INTO telemetry_session_days_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
