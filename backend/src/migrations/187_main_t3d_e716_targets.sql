-- Migration 187: F2-MAIN T3d (E716) change-request target types
--
-- Ratified design: MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5.md (sha256: 598c4e75,
-- owner rulings E716, E720, E721), sections 3.1, 4.4, 7 (row T3d), 8.2-8.5, 10 (OP-1).
--
-- Sequential CHECK-restating base:
--   - Builds on 180_main_s1_tranche1_targets.sql (44 target types),
--     182_main_t2a_task_targets.sql (49 target types),
--     183_main_t2b_registry_targets.sql (51 target types),
--     184_main_t3a_identity_targets.sql (56 target types),
--     185_main_t3b_config_targets.sql (62 target types), and
--     186_main_t3c_rest_targets.sql (66 target types).
--   - Restates approvals_target_type_check in full by name with all 66 target
--     types from 186 plus the 4 new T3d (E716) target types:
--       1. 'identity.terminate'       (PR7; POST /principals/:id/terminate)
--       2. 'skill.lifecycle'          (S1, X3, X4, X6; skill publish, retire, audience, delete)
--       3. 'personality.rows'         (PE1, PE2, PE3; personality create, update, retire)
--       4. 'identity_provider.policy' (R36-R41, R43-R45; SSO identity provider & link policy)
--     = 70 target types in full by name.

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
      'personality.rows', 'identity_provider.policy'));
