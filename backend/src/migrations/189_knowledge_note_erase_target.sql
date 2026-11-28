-- Migration 189: the knowledge.note_erase change-request target type
--
-- Ratified design: the note erase target design note v1.4 (owner ruling E794,
-- with the answers of E785 and E786), section 7: one core migration, the CHECK
-- restatement for the new target type. Nothing else changes in the schema: the
-- signed order, its key id, nonce and expiry, the receipt summary, a refusal
-- code and the residual list live in applied_effect and audit rows; the emitted
-- nonce uses the existing knowledge_assertion_jti table.
--
-- Sequential CHECK-restating base:
--   - Builds on 187_main_t3d_e716_targets.sql (70 target types). 188 restates
--     no target vocabulary.
--   - Restates approvals_target_type_check in full by name with all 70 target
--     types from 187, in 187's order, plus the one new target type:
--       'knowledge.note_erase' (erase one note of one native knowledge source;
--       decided by the note's owner Account on its own stored login session)
--     = 71 target types in full by name.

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
      'plugin.capability',
      'knowledge.compartment', 'knowledge.shared_writer',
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
      'project.create_group_owned', 'group.home_pointer',
      'identity.terminate', 'skill.lifecycle',
      'personality.rows', 'identity_provider.policy',
      'knowledge.note_erase'));
