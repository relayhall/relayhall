-- 182_main_t2a_task_targets.sql — the five task/phase/report targets of F2-MAIN
-- T2a join the closed vocabulary of the universal change request (the
-- Main-derives refold design, ratified by owner ruling E721, sections 4, 7 and
-- 8; card 07f81357):
--
--   task.archive           archive or restore a Task across account-ownership
--                          or project-archive lock (targetId: the Task id)
--   task.delete            permanently delete a Task (targetId: the Task id)
--   phase.delete           permanently delete an empty non-inbox Phase
--                          (targetId: the Phase id)
--   report.delete          soft-delete or hard-delete a Report (targetId: the
--                          Report id)
--   task.owner_completion  mark a Subtask completed under account-control
--                          authority (targetId: the Task id)
--
-- ONE statement pair, restating migration 180's CHECK by name (its 44 types,
-- in its order, plugin.capability and knowledge.source_configuration included)
-- with the five new T2a types appended (49 types in full by name);
-- migrations 158, 176, 178, 179 and 180 are never reworded. One implicit
-- transaction, no COMMIT. Replay-safe: re-running this file changes nothing.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_target_type_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_target_type_check
  CHECK (target_type IS NULL OR target_type IN (
    'grant.rows', 'grant.edit', 'grant.revoke',
    'credential.scopes', 'credential.issue', 'credential.revoke',
    'identity.create', 'identity.role', 'identity.status',
    'warrant.create', 'warrant.edit', 'warrant.revoke', 'warrant.resume',
    'group.member', 'group.steward', 'group.lifecycle', 'group.ownership_status',
    'profile.assignment',
    'project.owner', 'task.account_owner', 'report.account_owner',
    'project.default_verifier', 'phase.default_verifier',
    'task.roles', 'charter.revision', 'phase.goal', 'task.access', 'phase.access', 'report.visibility',
    'plugin.capability', 'knowledge.compartment', 'knowledge.shared_writer',
    'knowledge.source_register', 'knowledge.source_certificate',
    'knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase',
    'knowledge.source_configuration',
    'service.lifecycle', 'knowledge.source_retire',
    'knowledge.repository_register', 'knowledge.repository_update', 'knowledge.repository_detach',
    'blueprint.lifecycle',
    'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion'));
