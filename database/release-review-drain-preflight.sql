-- Release drain preflight for migration 191 (card f3322b25, owner ruling
-- E767; ratified design E830, section 4 step 4 (ii)). READ ONLY.
--
-- Migration 191 backfills Report link rows in both directions, which changes
-- the review input of a Task. A review attempt in flight would then see input
-- that differs from the input it started with. So the release holds while any
-- LIVE review row exists, and ships once they drain. Only live rows count:
--   - native review requests still pending whose request has not expired;
--   - native review requests leased or attested whose lease has not expired;
--   - flat reviewer attempts pending or running whose deadline has not passed,
--     or that carry no deadline (after the runbook reconcile, step (i), moved
--     the abandoned ones to timed_out).
-- A stale row (an expired request or lease, a passed deadline) never holds the
-- release; the runbook reconcile settles it. Each blocking row is printed.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT kind, id, task_id, state, live_until
  FROM (
    SELECT 'native-review-request' AS kind, n.id::text AS id, n.task_id::text AS task_id, n.state,
           n.request_expires_at AS live_until
      FROM task_native_reviews n
     WHERE n.state = 'pending' AND n.request_expires_at > now()
    UNION ALL
    SELECT 'native-review-lease', n.id::text, n.task_id::text, n.state, n.lease_expires_at
      FROM task_native_reviews n
     WHERE n.state IN ('leased', 'attested') AND n.lease_expires_at > now()
    UNION ALL
    SELECT 'reviewer-attempt', a.id::text, a.task_id::text, a.status, a.deadline_at
      FROM task_review_attempts a
     WHERE a.status IN ('pending', 'running') AND (a.deadline_at > now() OR a.deadline_at IS NULL)
  ) blocking
 ORDER BY kind, task_id, id;
COMMIT;
