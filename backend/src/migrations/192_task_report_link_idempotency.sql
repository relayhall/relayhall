-- 192_task_report_link_idempotency.sql — the retry contract gains the two
-- Task Report link acts (card f3322b25; ratified design E830 section 2.7,
-- "Writes need an Idempotency-Key"; steering decision on the build's stop
-- point: restate the checks in a second migration). Reserved in
-- backend/src/migrations/RESERVED in the same commit. 191 holds the link
-- columns and backfills; this file holds only the retry contract.
--
-- `POST /tasks/:id/report-links` and `POST /tasks/:id/report-links/:reportId/unlink`
-- mount the shared retry middleware (middleware/idempotency.ts) as
-- `task.report.link` and `task.report.unlink`. Each is CREDENTIAL-scoped by
-- ruling 3's default for an operation added after the closed set: the handler
-- decides link and unlink standing (Report read, Task write/Shepherd/Verifier,
-- the implementation seat, evidence of record), which the guard chain does not,
-- so a second identity of the same principal is never served the first one's
-- answer; a login session scopes as `user:<handle>`. Replay `return`: the same
-- key and request return the original receipt; a different request with that
-- key is refused with IDEMPOTENCY_KEY_REUSED (409).
--
-- The two named CHECKs are the closed SQL binding of the declaration table;
-- they are redefined here verbatim from 166 (the latest restatement on this
-- line) plus the two operations, the forward-amend precedent of 133, 138, 147,
-- 156, 157, 164 and 166. Each redefinition replaces the whole CHECK, so this
-- one carries every operation 166 holds; a later restatement must carry these
-- two. The operations are new, so no existing row is affected. DROP ... IF
-- EXISTS keeps a replay of this file a no-op. No drain guard; it never raises
-- at boot.
ALTER TABLE operation_idempotency_records
  DROP CONSTRAINT IF EXISTS operation_idempotency_operation_policy;
ALTER TABLE operation_idempotency_records
  ADD CONSTRAINT operation_idempotency_operation_policy
  CHECK (
    (operation IN ('task.create', 'task.stream.append', 'task.reference.create',
                   'task.note.append', 'task.patch', 'report.create',
                   'project.create', 'project.resource.create', 'phase.create',
                   'knowledge.note.commit', 'project.groupowned.create',
                   'knowledge.sharedwriter.add', 'knowledge.sharedwriter.remove',
                   'task.subtask.create', 'task.subtask.reorder', 'task.subtask.text',
                   'plugin.settings.account.put', 'plugin.choice.put', 'plugin.policy.put',
                   'plugin.settings.deployment.put', 'plugin.settings.cleanup',
                   'task.report.link', 'task.report.unlink')
     AND replay_policy = 'return')
    OR
    (operation IN ('agent.mint.request', 'agent.mint.collect', 'task.report.save')
     AND replay_policy = 'refuse')
  );

ALTER TABLE operation_idempotency_records
  DROP CONSTRAINT IF EXISTS operation_idempotency_operation_scope;
ALTER TABLE operation_idempotency_records
  ADD CONSTRAINT operation_idempotency_operation_scope
  CHECK (
    (operation IN ('task.create', 'task.patch', 'task.stream.append',
                   'agent.mint.request', 'agent.mint.collect', 'phase.create', 'task.report.save',
                   'knowledge.note.commit', 'project.groupowned.create',
                   'knowledge.sharedwriter.add', 'knowledge.sharedwriter.remove',
                   'task.subtask.create', 'task.subtask.reorder', 'task.subtask.text',
                   'plugin.settings.account.put', 'plugin.choice.put', 'plugin.policy.put',
                   'plugin.settings.deployment.put', 'plugin.settings.cleanup',
                   'task.report.link', 'task.report.unlink')
     AND split_part(scope, ':', 1) IN ('cred', 'user'))
    OR
    (operation IN ('task.reference.create', 'task.note.append', 'report.create',
                   'project.create', 'project.resource.create')
     AND split_part(scope, ':', 1) IN ('prin', 'user'))
  );
