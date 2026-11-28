-- 194_mcp_action_log_board_write.sql — whether an MCP call wrote to the board
-- (card 62fc7bef, owner ruling E864: the task-activity contract v2). Reserved in
-- backend/src/migrations/RESERVED as slot 194 in the commit before this file
-- (ruling 0464ad54 section 2). Migration 161 is not edited.
--
-- One column and one index on mcp_action_log, one implicit transaction, no
-- COMMIT, replay-safe (IF NOT EXISTS on both). database/init.sql is untouched.
--
--   board_write  TRUE when the call's tool is a change tool and the call made at
--                least one 2xx non-GET board request whose body was not a dry
--                run; FALSE otherwise. Written by the MCP server at settle
--                (McpSessionTelemetry.logAction). Rows written before this
--                migration stay NULL and never count as a write. The row still
--                holds no argument: the column is one boolean.
--
-- Nullable with no default, so ADD COLUMN changes the catalogue only and
-- rewrites no row. At creation no row has board_write TRUE, so the partial
-- index below stores no entry: its build is one read of the table that writes
-- nothing (the table is bounded by the 90-day telemetry retention). Writers to
-- this table only append through a fire-and-forget logger, so a call made
-- while the migration holds its lock loses at most its log row, never its
-- answer.
--
-- The index serves GET /tasks/agent-writes: one probe per Task for its newest
-- ok write (target_id, newest observed_at first, id as the tie-break).
ALTER TABLE mcp_action_log ADD COLUMN IF NOT EXISTS board_write BOOLEAN;

CREATE INDEX IF NOT EXISTS idx_mcp_action_log_task_write
  ON mcp_action_log (target_id, observed_at DESC, id DESC)
  WHERE target_type = 'task' AND outcome = 'ok' AND board_write IS TRUE;

COMMENT ON COLUMN mcp_action_log.board_write IS
  'Card 62fc7bef (E864): TRUE when a change tool made at least one 2xx non-GET board request that was not a dry run; FALSE otherwise; NULL for rows written before migration 194, which never count.';
