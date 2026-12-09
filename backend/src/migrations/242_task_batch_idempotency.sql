-- Migration 242 (E1546 M2): Admit task.batch.patch (PATCH /tasks/batch) into
-- operation_idempotency_records closed operation/policy/scope CHECK constraints
-- (restating 237_bulk_archive_batch_id.sql verbatim with task.batch.patch).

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
                   'phase.reorder', 'task.bulk.archive', 'task.bulk.unarchive',
                   'task.batch.patch', 'connector.drift.remap')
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
                   'phase.reorder', 'task.bulk.archive', 'task.bulk.unarchive',
                   'task.batch.patch', 'connector.drift.remap')
     AND split_part(scope, ':', 1) IN ('cred', 'user'))
    OR
    (operation IN ('task.reference.create', 'task.note.append', 'report.create',
                   'project.create', 'project.resource.create')
     AND split_part(scope, ':', 1) IN ('prin', 'user'))
  );
