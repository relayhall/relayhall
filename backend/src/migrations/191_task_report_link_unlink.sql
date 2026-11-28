-- Migration 191: a Task's Report link becomes a soft, reversible fact
--
-- Ratified design: the Task Report link and unlink design note v3 (owner
-- ruling E830, card f3322b25), section 4. "Linked" means at least one LIVE
-- row (unlinked_at IS NULL) in task_references with kind 'report'. Two
-- invariants hold after every write: I1, each live row implies the Task is in
-- the Report's task_ids; I2, each Task in a Report's task_ids implies a live
-- row, except native verdict Reports, which keep task_ids only by design.
--
-- 1. Four unlink columns plus an all-or-none CHECK. No unique index: duplicate
--    live rows stay (readers use EXISTS; unlink marks every live row), so the
--    legacy mirror rows and the author-created rows both survive.
-- 2. Forward backfill (I2): a row for each (Task, Report) pair in task_ids
--    that has none, created_by NULL (the created_by read arm is not widened),
--    created_at = the Report's creation time (the protected side for the
--    evidence-of-record attempt comparison). Native verdict Reports are
--    excluded: they stay out of the next native review's input.
-- 3. Reverse backfill (I1): the Task joins task_ids for each report row whose
--    target is a live Report and is missing from it.
--
-- This migration holds no drain guard and never raises on in-flight review
-- rows: migrations run at container boot. The drain is a read-only release
-- preflight run before ship, outside the migration.

ALTER TABLE task_references
  ADD COLUMN IF NOT EXISTS unlinked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS unlinked_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS unlink_basis TEXT
    CONSTRAINT task_references_unlink_basis_check
    CHECK (unlink_basis IS NULL OR unlink_basis IN ('linker', 'task-writer', 'shepherd', 'verifier', 'account-owner')),
  ADD COLUMN IF NOT EXISTS unlink_reason TEXT;

ALTER TABLE task_references DROP CONSTRAINT IF EXISTS task_references_unlink_all_or_none;
ALTER TABLE task_references ADD CONSTRAINT task_references_unlink_all_or_none CHECK (
  (unlinked_at IS NULL AND unlinked_by_principal_id IS NULL AND unlink_basis IS NULL AND unlink_reason IS NULL)
  OR (unlinked_at IS NOT NULL AND unlinked_by_principal_id IS NOT NULL AND unlink_basis IS NOT NULL AND unlink_reason IS NOT NULL)
);

COMMENT ON COLUMN task_references.unlinked_at IS
  'Card f3322b25 (E767): set when a report link is unlinked; a row with NULL here is live. Unlink is soft and reversible: a relink writes a new live row.';

-- 2. Forward backfill (I2).
INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id, created_at)
SELECT DISTINCT ON (t.id, r.id)
       t.id, 'report', r.id, '/reports/' || r.id::text, COALESCE(NULLIF(r.title, ''), 'Report'),
       jsonb_build_object('source', 'task_ids-backfill'), NULL::uuid, r.created_at
  FROM reports r
 CROSS JOIN LATERAL unnest(r.task_ids) AS linked(task_id)
  JOIN tasks t ON t.id = linked.task_id
 WHERE r.deleted_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM task_references tr
      WHERE tr.task_id = t.id AND tr.kind = 'report' AND tr.target_id = r.id)
   AND NOT EXISTS (
     SELECT 1 FROM task_native_reviews verdicts
      WHERE verdicts.verdict->>'reportId' = r.id::text)
 ORDER BY t.id, r.id;

-- 3. Reverse backfill (I1).
WITH missing AS (
  SELECT tr.target_id AS report_id, array_agg(DISTINCT tr.task_id ORDER BY tr.task_id) AS task_ids
    FROM task_references tr
    JOIN reports r ON r.id = tr.target_id AND r.deleted_at IS NULL
   WHERE tr.kind = 'report'
     AND tr.unlinked_at IS NULL
     AND NOT (tr.task_id = ANY(COALESCE(r.task_ids, '{}'::uuid[])))
   GROUP BY tr.target_id
)
UPDATE reports r
   SET task_ids = COALESCE(r.task_ids, '{}'::uuid[]) || missing.task_ids
  FROM missing
 WHERE r.id = missing.report_id;
