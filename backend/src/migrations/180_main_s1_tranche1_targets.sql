-- 180_main_s1_tranche1_targets.sql — the six tranche-1 targets of F2-MAIN S1
-- join the closed vocabulary of the universal change request (the Main-derives
-- refold design, ratified by owner ruling E721, sections 3.7, 3.8, 7 and 8.4;
-- card f631af29):
--
--   service.lifecycle              retire a Connector Service, retire a
--                                  descriptor version, or delete a retired
--                                  Connector Service (targetId: the Service id)
--   knowledge.source_retire        retire a knowledge-source Service (built-in
--                                  board source included), retire a descriptor
--                                  version, or delete a retired knowledge-source
--                                  Service (targetId: the Service id)
--   knowledge.repository_register  register a knowledge repository on a
--                                  knowledge Service (targetId: the Service id)
--   knowledge.repository_update    update a knowledge repository's mutable or
--                                  unlocked fields (targetId: the repository id)
--   knowledge.repository_detach    detach a knowledge repository from a Group
--                                  or Project (targetId: the repository id)
--   blueprint.lifecycle            publish, reject or retire a Blueprint
--                                  version (targetId: the Blueprint id)
--
-- ONE statement pair, restating migration 179's CHECK by name (its 38 types,
-- in its order, plugin.capability and knowledge.source_configuration included)
-- with the six new tranche-1 types appended (44 types in full by name);
-- migrations 158, 176, 178 and 179 are never reworded. One implicit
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
    'blueprint.lifecycle'));
