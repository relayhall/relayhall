-- 184_main_t3a_identity_targets.sql — the five identity and connector targets
-- of F2-MAIN T3a join the closed vocabulary of the universal change request
-- (the Main-derives refold design, ratified by owner ruling E721, sections 4,
-- 7 and 8; card 1fd0327e):
--
--   identity.home_group         set the Account's home Group pointer to a
--                               featured Group the Account belongs to
--                               (targetId: the Account principal id)
--   identity.main_appointment   appoint an active Connector as the Account's
--                               main Connector (targetId: the Connector
--                               principal id; appoint only)
--   connector.register          register a Connector Service and paired
--                               principal under an Account, optionally with an
--                               initial credential subject to the *:admin cap
--                               (targetId: the owning Account principal id)
--   connector.hold_enrolment    enrol an Account in or leave Budgets connector
--                               holds (targetId: the Account principal id)
--   connector.hold              set, clear, or release connector quota holds
--                               (targetId: the Account principal id on
--                               set/clear, or the hold id on release)
--
-- ONE statement pair, restating migration 183's CHECK by name (its 51 types,
-- in its order, plugin.capability and knowledge.source_configuration included)
-- with the five new T3a types appended (56 types in full by name);
-- migrations 158, 176, 178, 179, 180, 182 and 183 are never reworded. One
-- implicit transaction, no COMMIT. Replay-safe: re-running this file changes
-- nothing.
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
    'connector.hold_enrolment', 'connector.hold'));
