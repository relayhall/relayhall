-- 186_main_t3c_rest_targets.sql — the four remaining targets of F2-MAIN T3c
-- join the closed vocabulary of the universal change request (the Main-derives
-- refold design, ratified by owner ruling E721, sections 3.1, 4.4, 6, 7 row
-- T3c and 8; card 58966fa8):
--
--   task.stream_redact         redact a Task stream entry (targetId: the Task
--                              id; change names entryId, mode, reason, target)
--   task.native_quarantine     import or dry-run a legacy native-execution
--                              quarantine snapshot (targetId: the Task id)
--   project.create_group_owned create a Group-owned Project in one transaction
--                              (targetId: the allocated Project id)
--   group.home_pointer         clear all Account home Group pointers to a Group
--                              (targetId: the Group id)
--
-- ONE statement pair, restating migration 185's CHECK by name (its 62 types,
-- in its order) with the four new T3c types appended (66 types in full by
-- name); migrations 158, 176, 178, 179, 180, 182, 183, 184 and 185 are never
-- reworded. One implicit transaction, no COMMIT. Replay-safe: re-running this
-- file changes nothing.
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
    'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
    'skill.owner', 'knowledge.forge_declaration',
    'identity.home_group', 'identity.main_appointment', 'connector.register',
    'connector.hold_enrolment', 'connector.hold',
    'appearance.change', 'webhook.change', 'litellm.change',
    'notification.endpoint', 'directory_group.reference', 'profile.definition',
    'task.stream_redact', 'task.native_quarantine',
    'project.create_group_owned', 'group.home_pointer'));
