-- 225_task_list_read_indexes.sql
-- Card 0a0c9ef6-a4bd-44b7-959d-22439b000efc (Option B · HELD E454):
-- Partial ordering indexes on `tasks` for CTE-backed Task list & board reads.
--
-- Why existing `tasks` indexes fall short on large (>100k row) estates:
--   - `idx_tasks_created_at` indexes `(created_at DESC)` without `id DESC` and
--     without `WHERE status <> 'archived'`, forcing scans over historical
--     archived rows before reaching active rows on default `ORDER BY created_at DESC, id DESC`.
--   - `idx_tasks_status` indexes `(status)` without `(created_at DESC, id DESC)`,
--     forcing top-N sorts or filtered scans across board columns (`todo`,
--     `in-progress`, `review`, `stuck`) and `GET /tasks?status=...`.
--   - `tasks` has no active `priority` index in `init.sql`, and
--     `idx_tasks_project_id` lacks `(created_at DESC, id DESC)` and archival filtering.
--
-- Lock-risk analysis (`backend/src/db/migrate.ts` runs inside one implicit tx):
--   - `CREATE INDEX CONCURRENTLY` cannot execute inside a migration transaction.
--   - Each `CREATE INDEX IF NOT EXISTS` holds a `SHARE` lock on `tasks` for
--     the duration of its build: concurrent `SELECT` reads proceed without
--     blocking, while concurrent `INSERT`/`UPDATE`/`DELETE` writes wait.
--   - Measured on PostgreSQL 16 with 200,000 `tasks` rows (~88k active):
--     425 ms total build across all 4 indexes (~19.1 MB combined on disk).
--   - Large-estate zero-write-pause option: operators can pre-create these
--     exact 4 named indexes with `CREATE INDEX CONCURRENTLY IF NOT EXISTS`
--     before running `npm run migrate`, making 225 a sub-ms no-op.

CREATE INDEX IF NOT EXISTS idx_tasks_active_created_id
  ON tasks (created_at DESC, id DESC)
  WHERE status <> 'archived';

CREATE INDEX IF NOT EXISTS idx_tasks_active_status_created_id
  ON tasks (status, created_at DESC, id DESC)
  WHERE status <> 'archived';

CREATE INDEX IF NOT EXISTS idx_tasks_active_priority_created_id
  ON tasks (priority, created_at DESC, id DESC)
  WHERE status <> 'archived';

CREATE INDEX IF NOT EXISTS idx_tasks_active_project_created_id
  ON tasks (project_id, created_at DESC, id DESC)
  WHERE status <> 'archived' AND project_id IS NOT NULL;
