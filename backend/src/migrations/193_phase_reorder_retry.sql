-- 193_phase_reorder_retry.sql — the atomic Phase reorder act (card c3853d59,
-- owner ruling E832). Reserved in backend/src/migrations/RESERVED in the same
-- commit (ruling 0464ad54 section 2). 192 (card f3322b25) also extends the two
-- CHECKs below, and a fresh install applies these files in filename order, so
-- this file was regenerated on top of a line that holds 192: each list below
-- carries 192's operations as well as this file's one.
--
-- One change, one implicit transaction, no COMMIT, replay-safe: re-running this
-- file against a database that already has it changes nothing. No table, row
-- or column changes: a Phase keeps its `position` column, and the reorder act
-- rewrites it inside one transaction.
--
-- ── The retry contract gains the Phase reorder act ──
--
-- `POST /projects/:id/phases/reorder` mounts the shared retry middleware
-- (middleware/idempotency.ts) as `phase.reorder`, CREDENTIAL-scoped by ruling
-- 3's default for an operation added after the closed set, with replay
-- `return`: the stored answer is the Project's Phases in their new order.
--
-- The two named CHECKs are the closed SQL binding of the declaration table;
-- they are redefined here verbatim from 192 (the latest restatement on this
-- line) plus the one operation, the forward-amend precedent of 133, 138, 147,
-- 156, 157, 164, 166 and 192. Each redefinition replaces the whole CHECK, so
-- this one carries every operation 192 holds; a later restatement must carry
-- this one. The operation is new, so no existing row is affected.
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
                   'phase.reorder')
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
                   'phase.reorder')
     AND split_part(scope, ':', 1) IN ('cred', 'user'))
    OR
    (operation IN ('task.reference.create', 'task.note.append', 'report.create',
                   'project.create', 'project.resource.create')
     AND split_part(scope, ':', 1) IN ('prin', 'user'))
  );
