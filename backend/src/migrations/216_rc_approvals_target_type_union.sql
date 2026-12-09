-- 216_rc_approvals_target_type_union.sql
-- RC integration reconciliation: union of 207_tool_registry.sql (4 tool.* targets)
-- and 215_f8_messaging_gateway_completion.sql (2 gateway.* targets) over 202 (78 targets) = 84 total.
-- Replay-safe: DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT.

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
    'knowledge.note_erase', 'knowledge.document_erase',
    'connector.object_cap',
    'gateway.installation_bind', 'gateway.venue_override',
    'gateway.venue_bind', 'identity.platform_link_revoke',
    'knowledge.repository_rebuild',
    'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
    'gateway.broker_audience', 'gateway.watchdog_override'
  ));
