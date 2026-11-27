-- 183_main_t2b_registry_targets.sql — the two registry targets of F2-MAIN T2b
-- join the closed vocabulary of the universal change request (the Main-derives
-- refold design, ratified by owner ruling E721, sections 4, 7 and 8; card
-- 2994beef):
--
--   skill.owner                 set or transfer the Skill owner to an active
--                               person Account or an active Group principal
--                               (targetId: the Skill id)
--   knowledge.forge_declaration declare or change a forge host or credential
--                               reference on the repository map (targetId: the
--                               forge host or credential id on change, or the
--                               canonical host/credential key on declare)
--
-- ONE statement pair, restating migration 182's CHECK by name (its 49 types,
-- in its order, plugin.capability and knowledge.source_configuration included)
-- with the two new T2b types appended (51 types in full by name);
-- migrations 158, 176, 178, 179, 180 and 182 are never reworded. One implicit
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
    'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
    'skill.owner', 'knowledge.forge_declaration'));
