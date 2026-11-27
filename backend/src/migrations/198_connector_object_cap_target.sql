-- 198_connector_object_cap_target.sql
--
-- D1 Option A2 (card 33329326, owner ruling E945, DQ3 Option A):
--   - Restates approvals_target_type_check in full by name with all 72 target
--     types admitted by 190_knowledge_document_erase_target.sql in exact order,
--     plus 'connector.object_cap' (73 total).
--   - Additive only: zero existing rows are touched and no grants row is altered.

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
      'knowledge.document_erase',
      'connector.object_cap'));
