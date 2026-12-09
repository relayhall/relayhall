-- Migration 232: per-principal quota overrides (F7-QUOTA design v1.1 section 2.2,
-- slice S2; card 5908f92c; owner ruling E179(2)).
--
-- Strictly additive and replay-safe. No row is written or rewritten, and no
-- live function or trigger is replaced:
--   1. principal_quota_overrides: one optional override per (principal, quota).
--      With no row every limit is the deployment default, as before this file.
--      limit_value 0 is a deliberate stop. An expired row is read as absent by
--      the resolver; nothing deletes it.
--   2. warrants.agent_quota: the per-Agent limits a Warrant hands to the Agents
--      minted under it (read live by the resolver; written from slice S3).
--      An empty object, the default, means "no Warrant rung".
--   3. approvals_target_type_check restated with exactly one target appended,
--      'principal.quota' (87 targets of migration 228 + 1 = 88): a Connector or
--      Agent asks for a different limit and an administrator decides it.
--
-- The table does not mirror tasks.updated_at, so no updated_at trigger is touched.

CREATE TABLE IF NOT EXISTS principal_quota_overrides (
  principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  quota TEXT NOT NULL CHECK (quota IN ('request_pending', 'request_daily', 'run_daily',
                                       'knowledge_proposals_daily', 'knowledge_commits_daily')),
  limit_value INTEGER NOT NULL CHECK (limit_value >= 0),
  source TEXT NOT NULL CHECK (source IN ('manual', 'warrant', 'blueprint')),
  source_ref UUID,
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  set_by UUID REFERENCES principals(id) ON DELETE SET NULL,
  set_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (principal_id, quota)
);

COMMENT ON TABLE principal_quota_overrides IS
  'F7-QUOTA S2 (design v1.1 section 2.2): one optional per-principal override of a core limit. No row = the deployment default. limit_value 0 = refuse all. An expired row reads as absent; the history is the audit log (quota.override.set and quota.override.clear, with before and after).';

ALTER TABLE warrants ADD COLUMN IF NOT EXISTS agent_quota JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE warrants DROP CONSTRAINT IF EXISTS warrants_agent_quota_object;
ALTER TABLE warrants ADD CONSTRAINT warrants_agent_quota_object CHECK (jsonb_typeof(agent_quota) = 'object');

COMMENT ON COLUMN warrants.agent_quota IS
  'F7-QUOTA (design v1.1 sections 1.2 and 3.4): the per-Agent limits of the Agents minted under this Warrant, keyed by the five quota names. Read live by the quota resolver as its second rung; {} = none.';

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
    'gateway.broker_audience', 'gateway.watchdog_override',
    'task.connector_selection', 'service.selectability_share',
    'task.execution_settings',
    'principal.quota'
  ));
