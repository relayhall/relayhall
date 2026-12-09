-- 213_knowledge_board_search_indexes.sql
-- E1137: Fix RelayHall board search timeout (`ka_985ef27d5b9be3d7d8cf9bb9e52f3a6e`).
--
-- Root cause: KnowledgeBoardAdapter searches reports, tasks, and skills with
-- `ILIKE '%q%'` and `ORDER BY updated_at DESC NULLS LAST, id LIMIT N` without
-- ordering indexes (causing full-table TOAST detoasting scans + sorts and
-- per-row evidence_audience LATERAL evaluation before LIMIT), without trigram
-- GIN indexes for selective/rare ILIKE queries, and without indexes on
-- `task_native_executions(report_id)` or `task_native_reviews((verdict->>'reportId'))`.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Partial ordering indexes so common queries (e.g. q=RelayHall) scan in
-- output order and stop as soon as LIMIT authorized rows are found.
CREATE INDEX IF NOT EXISTS idx_reports_active_updated
  ON reports (updated_at DESC NULLS LAST, id)
  WHERE deleted_at IS NULL AND status <> 'deleted';

CREATE INDEX IF NOT EXISTS idx_tasks_active_updated
  ON tasks (updated_at DESC NULLS LAST, id)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_skills_updated
  ON skills (updated_at DESC NULLS LAST, id);

-- Trigram GIN indexes so selective/zero-hit ILIKE queries use BitmapOr index
-- scans instead of detoasting every report/task body.
CREATE INDEX IF NOT EXISTS idx_reports_title_trgm
  ON reports USING gin (title gin_trgm_ops)
  WHERE deleted_at IS NULL AND status <> 'deleted';

CREATE INDEX IF NOT EXISTS idx_reports_summary_trgm
  ON reports USING gin (summary gin_trgm_ops)
  WHERE deleted_at IS NULL AND status <> 'deleted';

CREATE INDEX IF NOT EXISTS idx_reports_content_trgm
  ON reports USING gin (content gin_trgm_ops)
  WHERE deleted_at IS NULL AND status <> 'deleted';

CREATE INDEX IF NOT EXISTS idx_tasks_title_trgm
  ON tasks USING gin (title gin_trgm_ops)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_description_trgm
  ON tasks USING gin (COALESCE(description, '') gin_trgm_ops)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_skills_name_trgm
  ON skills USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_skill_versions_description_trgm
  ON skill_versions USING gin (COALESCE(description, '') gin_trgm_ops);

-- Speed up AuthorizationRepository.sqlResource('report') evidence_audience
-- LATERAL NOT EXISTS probes.
CREATE INDEX IF NOT EXISTS idx_task_native_executions_report_id
  ON task_native_executions (report_id);

CREATE INDEX IF NOT EXISTS idx_task_native_reviews_report_id
  ON task_native_reviews ((verdict->>'reportId'))
  WHERE verdict ? 'reportId';
