-- 203_task_bulk_archive_retry.sql — the keyed bulk archive retry (card 2bc7b303,
-- subtask 2085113; owner ruling E960 item 3, option A). Reserved in
-- backend/src/migrations/RESERVED in the same commit (ruling 0464ad54
-- section 2). 199 to 202 are held for parallel lanes; this file was written on
-- a line whose latest restatement of the two CHECKs below is 193.
--
-- One change, one implicit transaction, no COMMIT, replay-safe: re-running this
-- file against a database that already has it changes nothing. No table, row
-- or column changes: the per-Task results of a keyed bulk archive live in the
-- operation's own stored answer (`response_body`), which a same-key retry
-- reads so that it applies only the Tasks not yet archived.
--
-- ── The retry contract gains the keyed bulk archive ──
--
-- `POST /tasks/bulk-archive` mounts the shared retry middleware
-- (middleware/idempotency.ts) as `task.bulk.archive`, CREDENTIAL-scoped by
-- ruling 3's default for an operation added after the closed set, with replay
-- `return`: the stored answer is the ordered per-Task result list. A same-key
-- retry whose stored list still holds a Task that was not archived resumes:
-- the route checks every Task again under current authority, acts only on the
-- ones not yet archived, and stores the merged list in the same record.
--
-- The two named CHECKs are the closed SQL binding of the declaration table;
-- they are redefined here verbatim from 193 (the latest restatement on this
-- line) plus the one operation, the forward-amend precedent of 133, 138, 147,
-- 156, 157, 164, 166, 192 and 193. Each redefinition replaces the whole CHECK,
-- so this one carries every operation 193 holds; a later restatement must
-- carry this one. The operation is new, so no existing row is affected.
-- DROP ... IF EXISTS keeps a replay of this file a no-op.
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
                   'task.report.link', 'task.report.unlink',
                   'phase.reorder', 'task.bulk.archive')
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
                   'task.report.link', 'task.report.unlink',
                   'phase.reorder', 'task.bulk.archive')
     AND split_part(scope, ':', 1) IN ('cred', 'user'))
    OR
    (operation IN ('task.reference.create', 'task.note.append', 'report.create',
                   'project.create', 'project.resource.create')
     AND split_part(scope, ':', 1) IN ('prin', 'user'))
  );
