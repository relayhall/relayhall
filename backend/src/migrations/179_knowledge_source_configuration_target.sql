-- 179_knowledge_source_configuration_target.sql — the third knowledge-source
-- management target joins the closed vocabulary of the universal change
-- request (the E597 amendment, owner ruling E612, sections 4.2 and 4.3, slice
-- KA-3): an Agent, a Connector or a person PREPARES a change to a knowledge
-- Service's owner-plane configuration as a change request, naming the "before"
-- value of every field it changes; a root session decides it on the dashboard
-- with one step-up. Reserved in backend/src/migrations/RESERVED in the same
-- commit.
--
--   knowledge.source_configuration  change the owner-plane configuration of a
--                                   knowledge Service (targetId: the Service id)
--
-- ONE statement pair, restating migration 178's CHECK by name (its 37 types,
-- in its order, the three knowledge-repository targets included) with exactly
-- the one new type appended; migrations 158, 176 and 178 are never reworded.
-- One implicit transaction, no COMMIT. Replay-safe: re-running this file
-- changes nothing (the constraint is dropped by name and re-added with the same
-- text). Every row an earlier vocabulary admitted is admitted here, so the
-- upgrade never fails on existing rows. database/init.sql is untouched (it ends
-- at 042).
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
    'knowledge.source_configuration'));
