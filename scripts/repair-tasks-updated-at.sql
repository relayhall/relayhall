-- repair-tasks-updated-at.sql (psql session script; run by repair-tasks-updated-at.sh)
--
-- Restores tasks.updated_at for Tasks whose value was overwritten in bulk by a
-- deploy backfill (migration 214 runs UPDATE tasks ... SET creator_source, which
-- fires the updated_at trigger on every row), using the pre-deploy snapshot the
-- export step took from a backup taken BEFORE that deploy.
--
-- ONE transaction. The script opens it and leaves it OPEN: the runner ends it
-- with ROLLBACK (dry run, the default) or COMMIT (--apply). Nothing here commits.
-- If the runner never sends either, the connection closing rolls everything back.
--
--   1. LOCK TABLE tasks (ACCESS EXCLUSIVE): no writer can change a Task between
--      the plan below and the UPDATE, so "not modified since the deploy" cannot
--      go stale while the repair runs.
--   2. The tasks.updated_at trigger is switched OFF inside this same
--      transaction, the repair runs, and the trigger is switched back ON before
--      the runner commits. A rollback restores it too (DDL is transactional).
--   3. Only Tasks with verdict 'repair' are written (see repair_plan). A Task is
--      repaired only when ALL hold:
--        - it is in the snapshot;
--        - its live updated_at is exactly the deploy-burst instant (so nothing
--          has touched it since the deploy: any later write moves updated_at on);
--        - its row, apart from updated_at, still hashes to the snapshot hash;
--        - no stream entry, feed event or timeline event for it is newer than
--          the snapshot instant (a Task touched between the snapshot and the
--          deploy has no recoverable value; it keeps the burst value).
--   4. The UPDATE is guarded on the planned live value, its row count must equal
--      the plan, and every other Task must come out unchanged, or the script
--      raises and the transaction is rolled back.
--
-- Re-running is a no-op: repaired Tasks then equal their snapshot value
-- ('already_correct'), so the plan is empty.
--
-- Expects, in the same session (the runner creates them):
--   repair_snapshot(id uuid PRIMARY KEY, updated_at timestamptz NOT NULL, row_hash text NOT NULL)
--   repair_params(dump_at timestamptz NOT NULL, deploy_at timestamptz NOT NULL)  -- one row
-- and pg_temp.repair_task_row_hash (repair-tasks-updated-at-hash.sql).

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '300s';
SET LOCAL idle_in_transaction_session_timeout = '600s';
SET LOCAL TIME ZONE 'UTC';

DROP TABLE IF EXISTS pg_temp.repair_burst;
DROP TABLE IF EXISTS pg_temp.repair_plan;
DROP TABLE IF EXISTS pg_temp.repair_applied;

DO $guard$
DECLARE n_params INTEGER; n_snap INTEGER; p repair_params%ROWTYPE;
BEGIN
  SELECT count(*) INTO n_params FROM repair_params;
  SELECT count(*) INTO n_snap FROM repair_snapshot;
  IF n_params <> 1 THEN RAISE EXCEPTION 'repair_params must hold exactly one row (found %)', n_params; END IF;
  IF n_snap = 0 THEN RAISE EXCEPTION 'repair_snapshot is empty'; END IF;
  SELECT * INTO p FROM repair_params;
  IF p.dump_at >= p.deploy_at THEN
    RAISE EXCEPTION 'snapshot instant % is not before the deploy instant %', p.dump_at, p.deploy_at;
  END IF;
END
$guard$;

LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE;

DO $pre$
BEGIN
  IF (SELECT tgenabled FROM pg_trigger
       WHERE tgrelid = 'public.tasks'::regclass AND tgname = 'update_tasks_updated_at') IS DISTINCT FROM 'O' THEN
    RAISE EXCEPTION 'trigger update_tasks_updated_at is missing or not enabled before the repair; refusing to guess its state';
  END IF;
END
$pre$;

-- Rule 5: the updated_at trigger is OFF for exactly this transaction.
ALTER TABLE tasks DISABLE TRIGGER update_tasks_updated_at;

-- The deploy-burst instant: the one updated_at shared by the bulk of the snapshot
-- Tasks inside the deploy window (>= 80%). If >= 80% of snapshot Tasks already
-- match their snapshot updated_at and no burst covers 80%, this is an
-- idempotent re-run (burst_at IS NULL, zero repairs).
CREATE TEMP TABLE repair_burst AS
SELECT t.updated_at AS burst_at, count(*)::integer AS n
  FROM tasks t
  JOIN repair_snapshot s ON s.id = t.id
  CROSS JOIN repair_params p
 WHERE t.updated_at BETWEEN p.deploy_at - INTERVAL '15 minutes' AND p.deploy_at + INTERVAL '30 minutes'
 GROUP BY t.updated_at
 ORDER BY count(*) DESC, t.updated_at
 LIMIT 1;

DO $burst$
DECLARE b repair_burst%ROWTYPE; n_snap INTEGER; n_correct INTEGER;
BEGIN
  SELECT * INTO b FROM repair_burst;
  SELECT count(*) INTO n_snap FROM repair_snapshot;
  SELECT count(*) INTO n_correct FROM repair_snapshot s JOIN tasks t ON t.id = s.id WHERE t.updated_at = s.updated_at;
  IF b.burst_at IS NOT NULL AND b.n * 10 >= n_snap * 8 THEN
    RETURN;
  END IF;
  IF n_correct * 10 >= n_snap * 8 THEN
    DELETE FROM repair_burst;
    INSERT INTO repair_burst VALUES (NULL, 0);
    RETURN;
  END IF;
  IF b.burst_at IS NULL THEN
    RAISE EXCEPTION 'no deploy-burst instant found in the deploy window; refusing to repair';
  END IF;
  RAISE EXCEPTION 'deploy-burst instant % covers only % of % snapshot Tasks (need 80 percent); refusing to repair', b.burst_at, b.n, n_snap;
END
$burst$;

CREATE TEMP TABLE repair_plan AS
WITH touched AS (
  SELECT e.task_id AS id FROM task_stream_entries e, repair_params p WHERE e.created_at > p.dump_at
  UNION
  SELECT f.object_id FROM feed_events f, repair_params p
   WHERE f.object_type = 'task' AND f.occurred_at > p.dump_at
  UNION
  SELECT l.task_id FROM task_timeline_events l, repair_params p WHERE l.created_at > p.dump_at
)
SELECT s.id,
       t.updated_at AS live_updated_at,
       s.updated_at AS snapshot_updated_at,
       CASE
         WHEN t.id IS NULL THEN 'task_deleted'
         WHEN t.updated_at = s.updated_at THEN 'already_correct'
         WHEN b.burst_at IS NULL AND t.updated_at >= p.deploy_at THEN 'modified_since_deploy'
         WHEN b.burst_at IS NULL THEN 'not_in_burst'
         WHEN t.updated_at > b.burst_at THEN 'modified_since_deploy'
         WHEN t.updated_at < b.burst_at THEN 'not_in_burst'
         WHEN pg_temp.repair_task_row_hash(t) IS DISTINCT FROM s.row_hash THEN 'content_changed'
         WHEN x.id IS NOT NULL THEN 'activity_since_snapshot'
         ELSE 'repair'
       END AS verdict
  FROM repair_snapshot s
  CROSS JOIN repair_params p
  CROSS JOIN repair_burst b
  LEFT JOIN tasks t ON t.id = s.id
  LEFT JOIN touched x ON x.id = s.id;

CREATE UNIQUE INDEX repair_plan_id ON repair_plan (id);

CREATE TEMP TABLE repair_applied AS
WITH upd AS (
  UPDATE tasks t
     SET updated_at = p.snapshot_updated_at
    FROM repair_plan p
   WHERE p.verdict = 'repair' AND t.id = p.id AND t.updated_at = p.live_updated_at
  RETURNING t.id, p.live_updated_at AS before_updated_at, t.updated_at AS after_updated_at
)
SELECT * FROM upd;

DO $post$
DECLARE n_plan INTEGER; n_applied INTEGER; n_wrong INTEGER; n_drift INTEGER;
BEGIN
  SELECT count(*) INTO n_plan FROM repair_plan WHERE verdict = 'repair';
  SELECT count(*) INTO n_applied FROM repair_applied;
  IF n_plan <> n_applied THEN
    RAISE EXCEPTION 'planned % repairs but updated % Tasks', n_plan, n_applied;
  END IF;
  SELECT count(*) INTO n_wrong FROM repair_plan p JOIN tasks t ON t.id = p.id
   WHERE p.verdict = 'repair' AND t.updated_at IS DISTINCT FROM p.snapshot_updated_at;
  IF n_wrong <> 0 THEN RAISE EXCEPTION '% repaired Tasks do not carry their snapshot updated_at', n_wrong; END IF;
  SELECT count(*) INTO n_drift FROM repair_plan p JOIN tasks t ON t.id = p.id
   WHERE p.verdict <> 'repair' AND t.updated_at IS DISTINCT FROM p.live_updated_at;
  IF n_drift <> 0 THEN RAISE EXCEPTION '% Tasks outside the plan changed', n_drift; END IF;
END
$post$;

ALTER TABLE tasks ENABLE TRIGGER update_tasks_updated_at;

DO $after$
BEGIN
  IF (SELECT tgenabled FROM pg_trigger
       WHERE tgrelid = 'public.tasks'::regclass AND tgname = 'update_tasks_updated_at') IS DISTINCT FROM 'O' THEN
    RAISE EXCEPTION 'trigger update_tasks_updated_at was not switched back on';
  END IF;
END
$after$;

-- Report (the transaction is still open; the runner ends it).
SELECT 'burst' AS item, burst_at::text AS value, n::text AS detail FROM repair_burst;
SELECT 'ledger_214_executed_at' AS item, executed_at::text AS value, '' AS detail
  FROM schema_migrations WHERE name = '214_task_role_model.sql';
SELECT 'verdict' AS item, verdict AS value, count(*)::text AS detail FROM repair_plan GROUP BY verdict ORDER BY verdict;
SELECT 'tasks_not_in_snapshot' AS item, count(*)::text AS value, '' AS detail
  FROM tasks t WHERE NOT EXISTS (SELECT 1 FROM repair_snapshot s WHERE s.id = t.id);
SELECT 'repaired_rows' AS item, count(*)::text AS value,
       COALESCE(min(before_updated_at - after_updated_at)::text, '') AS detail FROM repair_applied;
