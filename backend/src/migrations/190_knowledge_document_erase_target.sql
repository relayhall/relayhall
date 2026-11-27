-- Migration 190: the knowledge.document_erase change-request target type
--
-- Ratified design: the document door design v1.2 (owner ruling E536) section
-- 10 and section 16 slice DD-7: the erasure change-request kind for documents
-- on the note erase machinery (note erase design v1.4, E794; migration 189).
-- One core migration, the CHECK restatement for the new target type. Nothing
-- else changes in the schema: the signed order, its key id, nonce and expiry,
-- the receipt summary, a refusal code and the residual list live in
-- applied_effect and audit rows, exactly as for a note.
--
-- Sequential CHECK-restating base:
--   - Builds on 189_knowledge_note_erase_target.sql (71 target types).
--   - Restates approvals_target_type_check in full by name with all 71 target
--     types from 189, in 189's order, plus the one new target type:
--       'knowledge.document_erase' (erase one original document of one native
--       knowledge source; decided by the document's owner Account on its own
--       stored login session)
--     = 72 target types in full by name.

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
      'knowledge.note_erase',
      'knowledge.document_erase'));
