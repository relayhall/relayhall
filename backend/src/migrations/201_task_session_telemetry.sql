-- 201_task_session_telemetry.sql — session-to-Task linkage (cards dac2ca71 / 5854f0d6;
-- telemetry design v3 section 4.2, owner ruling E961 with TQ2 A, TQ4 A and TQ5 A). Reserved
-- in backend/src/migrations/RESERVED as slot 201 in the same commit as this file (ruling
-- 0464ad54 section 2). The migration's exact sha256 is approved by the owner before merge
-- (E454).
--
-- One row = one pseudonymous telemetry session that touched one Task, written by exactly two
-- server-side doors and nothing else:
--
--   mcp_read / mcp_write   the MCP action log (McpSessionTelemetry): an admitted, successful
--                          tools/call whose allowlisted target is a Task; mcp_write when the
--                          call made a real board write (migration 194's board_write).
--   envelope_correlation   a stored rh.ai.telemetry/1.2 envelope whose correlation.task_ids
--                          survived the attribution gate (TaskAttributionAuthorityService)
--                          BEFORE the Tier-0 policy ran: a bound Agent may name only its own
--                          bound Task, a Connector only Tasks its selector covers.
--
--   task_id         the Task.
--   account_id      the Account the session was written under, connector_id its Connector and
--   connector_id    agent_id its Agent (when the writer is a Connector-descended Agent), all
--   agent_id        three derived from the caller's authenticated chain, exactly as the
--                   session's own session_events rows carry them. account_id is part of the
--                   key, so a Connector re-parented to another Account keeps the old Account's
--                   history under the old Account and starts a new row under the new one.
--   source_product  the session's product key (the ingest product grammar, lower case).
--   session_ref     the session pseudonym (the telemetry pseudonym grammar).
--   link_source     the strongest door that linked this pair: mcp_write > envelope_correlation
--                   > mcp_read (the writer upgrades, never downgrades).
--   first_linked_at / last_linked_at   when the pair was first and last linked.
--   last_write_at   the last MCP board write in this session on this Task, or NULL.
--   last_event_at   the newest event time seen for the pair; retention keys on it.
--
-- Never free text: every text column is held to a closed vocabulary or a fixed grammar below.
--
-- Retention: TelemetryRetentionService sweeps this table hourly as class session_task_links,
-- with a receipt in session_retention_receipts, at the telemetry event retention bound
-- (RELAYHALL_TELEMETRY_RETENTION_DAYS, default 90 days).
--
-- One table, three indexes and a comment, one implicit transaction, no COMMIT. Every statement
-- is replay-safe. database/init.sql is untouched.
CREATE TABLE IF NOT EXISTS session_task_links (
  id BIGSERIAL PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  agent_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  source_product TEXT NOT NULL,
  session_ref TEXT NOT NULL,
  link_source TEXT NOT NULL,
  first_linked_at TIMESTAMPTZ NOT NULL,
  last_linked_at TIMESTAMPTZ NOT NULL,
  last_write_at TIMESTAMPTZ,
  last_event_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT session_task_links_source_product_shape CHECK (source_product ~ '^[a-z][a-z0-9._-]{0,63}$'),
  CONSTRAINT session_task_links_session_ref_shape CHECK (session_ref ~ '^rhp_[A-Za-z0-9_-]{27}$'),
  CONSTRAINT session_task_links_link_source_check
    CHECK (link_source IN ('mcp_read', 'mcp_write', 'envelope_correlation')),
  CONSTRAINT session_task_links_linked_order CHECK (first_linked_at <= last_linked_at),
  CONSTRAINT session_task_links_unique UNIQUE (task_id, account_id, connector_id, source_product, session_ref)
);

-- Task -> sessions, narrowed by the viewer's Account first (GET /tasks/session-activity and
-- GET /tasks/{id}/sessions).
CREATE INDEX IF NOT EXISTS idx_session_task_links_task
  ON session_task_links (task_id, account_id, last_event_at DESC, id DESC);

-- Session -> Tasks, narrowed by the viewer's Account first (GET /telemetry/sessions linkedTasks).
CREATE INDEX IF NOT EXISTS idx_session_task_links_session
  ON session_task_links (account_id, connector_id, source_product, session_ref, last_linked_at DESC);

-- The retention sweep's read.
CREATE INDEX IF NOT EXISTS idx_session_task_links_retention
  ON session_task_links (last_event_at);

COMMENT ON TABLE session_task_links IS
  'Cards dac2ca71/5854f0d6 (E961, telemetry design v3 section 4.2): Tier-0 correlation between pseudonymous telemetry sessions and Tasks, written only from the MCP action log (mcp_read, mcp_write) and from attribution-gated envelope correlation.task_ids (envelope_correlation). Keyed with the write-time account_id so a re-parented Connector keeps each Account''s history. Swept with a receipt as class session_task_links at the telemetry event retention bound (default 90 days).';
