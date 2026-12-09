-- 231_work_metric_rollups.sql — Stats v2 slice S3 (card 529a9c61, design STATS-V2 v0.2 §5.1, §5.2 frozen-day rule C4).
-- Number reserved in RESERVED in the same commit (230 is OL-3's, card e8abb985).
--
-- Additive only: four new tables, one seed row in work_metric_state, and two secondary indexes on existing tables.
-- No existing column, constraint, row, function or trigger is changed, and no trigger is added to any table.
-- Replay-safe (IF NOT EXISTS / ON CONFLICT DO NOTHING); no BEGIN/COMMIT (the runner wraps each file in one transaction).
--
-- LOCKS: the runner has no CONCURRENTLY, so each CREATE INDEX on an existing table holds a SHARE lock on that table
-- (reads go on, writes wait) for the build time. The measured build times on a TST-size copy are in the approval
-- packet. REFERENCES principals(id) takes a brief SHARE ROW EXCLUSIVE lock on principals during CREATE TABLE.
--
-- Who writes these tables: the nightly freeze in the hourly retention loop (WorkMetricRollupService.freeze) and the
-- operator backfill CLI (dist/scripts/workMetricBackfill.js). Nothing else.

-- One row per (UTC day, metric, Account, Connector, Project, detail) with a non-zero count.
-- A day that has a work_metric_days row and no row here for a metric counted zero for it.
CREATE TABLE IF NOT EXISTS work_metric_daily (
  usage_day     DATE NOT NULL,
  metric        TEXT NOT NULL CHECK (metric IN (
                  'task_created', 'task_completed', 'report_created', 'report_handover',
                  'comment', 'handover_finish', 'mcp_action', 'mcp_action_error',
                  'knowledge_note', 'knowledge_document', 'knowledge_search')),
  account_id    UUID REFERENCES principals(id) ON DELETE RESTRICT,   -- NULL = unattributed
  connector_id  UUID REFERENCES principals(id) ON DELETE RESTRICT,   -- NULL = the Account's own act
  project_id    UUID,                                                -- no FK; NULL = none
  detail        TEXT NOT NULL DEFAULT '',                            -- the MCP tool name for mcp_action*; '' otherwise
  value         BIGINT NOT NULL CHECK (value >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_metric_daily_detail_shape CHECK (
    (metric IN ('mcp_action', 'mcp_action_error') AND detail ~ '^relayhall_[a-z][a-z0-9_]{0,95}$')
    OR (metric NOT IN ('mcp_action', 'mcp_action_error') AND detail = '')),
  CONSTRAINT work_metric_daily_key
    UNIQUE NULLS NOT DISTINCT (usage_day, metric, account_id, connector_id, project_id, detail)
);

CREATE INDEX IF NOT EXISTS idx_work_metric_daily_account_day
  ON work_metric_daily (account_id, usage_day DESC);
CREATE INDEX IF NOT EXISTS idx_work_metric_daily_day
  ON work_metric_daily (usage_day);

-- One control row for the freeze and the backfill.
CREATE TABLE IF NOT EXISTS work_metric_state (
  id                    INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  recorded_from         DATE,          -- the first day the freeze wrote; NULL until the first successful freeze
  frozen_through        DATE,          -- the last closed UTC day the freeze covers; every later day is read live
  backfilled_through    DATE,          -- the latest day the backfill wrote; always before recorded_from
  consecutive_failures  INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_success_at       TIMESTAMPTZ,
  last_failure_at       TIMESTAMPTZ
);

INSERT INTO work_metric_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- One row per written day, and how it was written. A day is written once and never rewritten (C4).
CREATE TABLE IF NOT EXISTS work_metric_days (
  usage_day  DATE PRIMARY KEY,
  origin     TEXT NOT NULL CHECK (origin IN ('frozen', 'backfilled')),
  frozen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Written days whose MCP actions were already past the action log's retention when the day was written.
-- Their mcp_action and mcp_action_error figures are "not recorded", never zero.
CREATE TABLE IF NOT EXISTS work_metric_day_gaps (
  usage_day    DATE PRIMARY KEY,
  reason       TEXT NOT NULL CHECK (reason IN ('mcp_action_log_expired')),
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Day-range reads of comments and handovers (today the stream has per-Task indexes only).
CREATE INDEX IF NOT EXISTS idx_task_stream_entries_created_at
  ON task_stream_entries (created_at);

-- Day-range reads of Task completions (today there is no index on completed_at).
CREATE INDEX IF NOT EXISTS idx_tasks_completed_at
  ON tasks (completed_at) WHERE completed_at IS NOT NULL;
