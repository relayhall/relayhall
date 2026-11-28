-- 176_knowledge_source_change_targets.sql — two knowledge-source management
-- targets join the closed vocabulary of the universal change request (the
-- E597 amendment, owner ruling E612, section 4.2, slice KA-2): an Agent, a
-- Connector or a person PREPARES the registration of a knowledge source, or the
-- replacement of a pinned source's endpoint certificate, as a change request;
-- a person decides it on the dashboard with one step-up and a fingerprint
-- confirmation. Reserved in backend/src/migrations/RESERVED in the same commit.
--
--   knowledge.source_register     register a knowledge source from an
--                                 installer's bundle (no targetId; the pending
--                                 key is the bundle's certificate fingerprint)
--   knowledge.source_certificate  replace the endpoint certificate of a pinned
--                                 source (targetId: the Service id)
--
-- ONE statement pair, restating migration 158's CHECK by name with exactly the
-- two new types appended; migration 158 is never reworded. One implicit
-- transaction, no COMMIT. Replay-safe: re-running this file changes nothing
-- (the constraint is dropped by name and re-added with the same text). Every
-- row an earlier vocabulary admitted is admitted here, so the upgrade never
-- fails on existing rows. database/init.sql is untouched (it ends at 042).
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
    'knowledge.source_register', 'knowledge.source_certificate'));
