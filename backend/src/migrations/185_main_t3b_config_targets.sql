-- 185_main_t3b_config_targets.sql — the six new configuration targets of
-- F2-MAIN T3b join the closed vocabulary of the universal change request
-- (the Main-derives refold design, ratified by owner ruling E721, sections 3.1,
-- 4, 7 and 8; card 38f33673; plugin.capability is already present from 176/179
-- at index 26 and is not duplicated):
--
--   appearance.change          save, reset, revert, or upload an appearance
--                              asset (targetId: 'appearance')
--   webhook.change             create, update, or delete a webhook subscription
--                              (targetId: 'webhook' on create, or the
--                              subscription id on update/delete)
--   litellm.change             create/delete a LiteLLM model or generate/delete
--                              a LiteLLM virtual key (targetId: 'litellm' or
--                              the model/key identifier)
--   notification.endpoint      create/update or delete a notification delivery
--                              endpoint (targetId: 'notification-endpoint' on
--                              upsert, or the endpoint id on delete)
--   directory_group.reference  bind an imported directory group reference to a
--                              featured Group or delete the reference
--                              (targetId: the directory group reference id)
--   profile.definition         create, update, delete, create a version of, or
--                              publish an access profile (targetId: 'profile'
--                              on create, or the profile id)
--
-- ONE statement pair, restating migration 184's CHECK by name (its 56 types,
-- in its order, plugin.capability and knowledge.source_configuration included)
-- with the six new T3b types appended (62 types in full by name);
-- migrations 158, 176, 178, 179, 180, 182, 183 and 184 are never reworded. One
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
    'connector.hold_enrolment', 'connector.hold',
    'appearance.change', 'webhook.change', 'litellm.change',
    'notification.endpoint', 'directory_group.reference', 'profile.definition'));
