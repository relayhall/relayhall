-- 207_tool_registry.sql — F9 Tool Registry v1.5 (e624356a, E967-E973, E746, E1033, E1053, AZ-A12).
-- Replay-safe (IF NOT EXISTS / DROP TRIGGER IF EXISTS / DROP CONSTRAINT IF EXISTS).

CREATE TABLE IF NOT EXISTS connector_tool_settings (
  service_id UUID PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE, -- E746 / E973: new connectors arrive disabled; blocks unit dispatch only
  owner_principal_id UUID REFERENCES principals(id),
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  updated_by_principal_id UUID REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_connector_tool_settings_owner
  ON connector_tool_settings (owner_principal_id) WHERE owner_principal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION relayhall_connector_tool_owner_shape() RETURNS trigger AS $$
DECLARE owner_row RECORD;
BEGIN
  IF NEW.owner_principal_id IS NULL THEN RETURN NEW; END IF;
  SELECT kind, status, parent_principal_id, legacy_identity
    INTO owner_row
    FROM principals
   WHERE id = NEW.owner_principal_id;
  IF NOT FOUND OR owner_row.status <> 'active'
     OR NOT ((owner_row.kind = 'human' AND owner_row.parent_principal_id IS NULL AND NOT owner_row.legacy_identity)
             OR (owner_row.kind = 'group' AND EXISTS (SELECT 1 FROM groups g WHERE g.id = NEW.owner_principal_id))) THEN
    RAISE EXCEPTION 'A Connector tool owner must be an active person Account or an active Group principal'
      USING ERRCODE = '23514', CONSTRAINT = 'connector_tool_settings_owner_shape';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS connector_tool_settings_owner_shape ON connector_tool_settings;
CREATE TRIGGER connector_tool_settings_owner_shape
  BEFORE INSERT OR UPDATE OF owner_principal_id ON connector_tool_settings
  FOR EACH ROW EXECUTE FUNCTION relayhall_connector_tool_owner_shape();

-- Backfill existing connector Services with unit-dispatch disabled by default (E746 / E973 / E1033 Q5:
-- blocks unit dispatch only and never stops existing Connectors claiming Tasks)
INSERT INTO connector_tool_settings (service_id, is_enabled)
SELECT id, FALSE FROM services WHERE kind = 'connector'
ON CONFLICT (service_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS skill_tool_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  service_id UUID REFERENCES services(id) ON DELETE CASCADE,
  unit_ref TEXT CHECK (unit_ref IS NULL OR unit_ref ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  builtin_name TEXT CHECK (builtin_name IS NULL OR builtin_name ~ '^relayhall_[a-z][a-z0-9_]{0,95}$'),
  relation_note TEXT CHECK (relation_note IS NULL OR char_length(relation_note) <= 512),
  created_by_principal_id UUID REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT skill_tool_links_target_shape CHECK (
    (service_id IS NOT NULL AND unit_ref IS NOT NULL AND builtin_name IS NULL)
    OR (service_id IS NULL AND unit_ref IS NULL AND builtin_name IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_skill_tool_links_connector_unit
  ON skill_tool_links (skill_id, service_id, unit_ref) WHERE service_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_skill_tool_links_builtin
  ON skill_tool_links (skill_id, builtin_name) WHERE builtin_name IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_skill_tool_links_service_unit
  ON skill_tool_links (service_id, unit_ref) WHERE service_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tool_registry_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  manager_group_principal_id UUID REFERENCES principals(id),
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  updated_by_principal_id UUID REFERENCES principals(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO tool_registry_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION relayhall_tool_manager_group_shape() RETURNS trigger AS $$
DECLARE grp_row RECORD;
BEGIN
  IF NEW.manager_group_principal_id IS NULL THEN RETURN NEW; END IF;
  SELECT p.kind, p.status, g.identity_provider_id, g.external_group_ref
    INTO grp_row
    FROM principals p
    LEFT JOIN groups g ON g.id = p.id
   WHERE p.id = NEW.manager_group_principal_id;
  IF NOT FOUND OR grp_row.kind <> 'group' OR grp_row.status <> 'active'
     OR grp_row.identity_provider_id IS NOT NULL OR grp_row.external_group_ref IS NOT NULL THEN
    RAISE EXCEPTION 'Tool Managers Group must reference an active local-only Group principal'
      USING ERRCODE = '23514', CONSTRAINT = 'tool_registry_settings_manager_group_shape';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS tool_registry_settings_manager_group_shape ON tool_registry_settings;
CREATE TRIGGER tool_registry_settings_manager_group_shape
  BEFORE INSERT OR UPDATE OF manager_group_principal_id ON tool_registry_settings
  FOR EACH ROW EXECUTE FUNCTION relayhall_tool_manager_group_shape();

-- Widen grants & access_profile_rules CHECKs to include 'tool' (AZ-A12 amendment)
ALTER TABLE grants DROP CONSTRAINT IF EXISTS grants_resource_type_check;
ALTER TABLE grants ADD CONSTRAINT grants_resource_type_check
  CHECK (resource_type IN ('task', 'phase', 'project', 'report', 'skill', 'personality', 'service', 'plugin', 'surface', 'blueprint', 'tool'));

ALTER TABLE access_profile_rules DROP CONSTRAINT IF EXISTS access_profile_rules_resource_type_check;
ALTER TABLE access_profile_rules ADD CONSTRAINT access_profile_rules_resource_type_check
  CHECK (resource_type IN ('task', 'phase', 'project', 'report', 'skill', 'personality', 'service', 'plugin', 'surface', 'blueprint', 'tool'));

-- Widen feed_events_object_type_check to admit 'service' for service.units_sync_requested (F9-B3)
ALTER TABLE feed_events DROP CONSTRAINT IF EXISTS feed_events_object_type_check;
ALTER TABLE feed_events ADD CONSTRAINT feed_events_object_type_check
  CHECK (object_type IN ('task', 'phase', 'project', 'report', 'skill', 'personality', 'service'));

-- Restate approvals_target_type_check (78 types from 202_codemap_cq2_cq3_contract.sql + 4 tool.* targets = 82, F9-B1 / F9-R2-B1)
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
    'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set'
  ));

-- Restate approvals_decider_standing_check (158_universal_change_requests.sql:105-108 + 'tool-manager', F9-R3-B1)
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_decider_standing_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_decider_standing_check
  CHECK (decider_standing IS NULL OR decider_standing IN
    ('root', 'administrator', 'tool-manager', 'owner', 'group-owner', 'group-manager', 'owning-account'));
