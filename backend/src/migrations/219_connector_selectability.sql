-- Migration 219: SD-C1 Shepherd Delta §3(c) — Connector selectability modes, role naming record,
-- approvals target types (task.connector_selection, service.selectability_share), and enforcement switch (OFF).
--
-- Strictly additive & replay-safe (E1298, E1274 Q1 A): enforcement starts FALSE; nothing is refused here.
-- Reserved slot 219 in backend/src/migrations/RESERVED (218 held for LC-L3).

-- 1. services.selectability ('personal' default for every row, 'on_approval', 'shared') + audit columns
ALTER TABLE services
  ADD COLUMN IF NOT EXISTS selectability TEXT NOT NULL DEFAULT 'personal',
  ADD COLUMN IF NOT EXISTS selectability_set_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS selectability_set_at TIMESTAMPTZ;

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_selectability_check;
ALTER TABLE services ADD CONSTRAINT services_selectability_check
  CHECK (selectability IN ('personal', 'on_approval', 'shared'));

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_selectability_kind_check;
ALTER TABLE services ADD CONSTRAINT services_selectability_kind_check
  CHECK (kind IN ('connector', 'gateway') OR selectability = 'personal');

-- 2. task_role_namings: server-written record of every named Connector service per (target, role)
CREATE TABLE IF NOT EXISTS task_role_namings (
  target_type TEXT NOT NULL CHECK (target_type = ANY (ARRAY['task', 'project', 'phase'])),
  target_id UUID NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('implementer', 'shepherd', 'verifier')),
  service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  named_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  basis TEXT NOT NULL CHECK (basis IN ('owner', 'shared', 'approved', 'admin', 'legacy')),
  approval_id UUID REFERENCES approvals(id) ON DELETE SET NULL,
  named_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (target_type, target_id, role)
);

CREATE INDEX IF NOT EXISTS ix_task_role_namings_service
  ON task_role_namings (service_id);
CREATE INDEX IF NOT EXISTS ix_task_role_namings_approval
  ON task_role_namings (approval_id) WHERE approval_id IS NOT NULL;

-- 3. Idempotent 'legacy' backfill for every existing Connector/Gateway naming on tasks, projects, phases, and role profiles
INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT 'task', t.id, 'implementer', s.id, NULL, 'legacy', NULL, COALESCE(t.updated_at, t.created_at, NOW())
  FROM tasks t
  JOIN services s ON s.id = t.execution_service_id
 WHERE t.execution_service_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT DISTINCT ON (t.id)
       'task', t.id, 'shepherd', s.id, NULL, 'legacy', NULL, COALESCE(t.updated_at, t.created_at, NOW())
  FROM tasks t
  JOIN services s ON s.principal_id = t.shepherd_principal_id
 WHERE t.shepherd_principal_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
 ORDER BY t.id, s.created_at ASC, s.id ASC
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT DISTINCT ON (t.id)
       'task', t.id, 'verifier', s.id, NULL, 'legacy', NULL, COALESCE(t.updated_at, t.created_at, NOW())
  FROM tasks t
  JOIN services s ON s.principal_id = t.verifier_principal_id
 WHERE t.verifier_principal_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
 ORDER BY t.id, s.created_at ASC, s.id ASC
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT 'task', trp.task_id, trp.role, s.id, NULL, 'legacy', NULL, COALESCE(trp.updated_at, NOW())
  FROM task_role_profiles trp
  JOIN services s ON s.id = trp.service_id
 WHERE trp.service_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT DISTINCT ON (p.id)
       'project', p.id, 'shepherd', s.id, NULL, 'legacy', NULL, COALESCE(p.updated_at, p.created_at, NOW())
  FROM projects p
  JOIN services s ON s.principal_id = p.default_shepherd_principal_id
 WHERE p.default_shepherd_principal_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
 ORDER BY p.id, s.created_at ASC, s.id ASC
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT DISTINCT ON (p.id)
       'project', p.id, 'verifier', s.id, NULL, 'legacy', NULL, COALESCE(p.updated_at, p.created_at, NOW())
  FROM projects p
  JOIN services s ON s.principal_id = p.default_verifier_principal_id
 WHERE p.default_verifier_principal_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
 ORDER BY p.id, s.created_at ASC, s.id ASC
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT DISTINCT ON (ph.id)
       'phase', ph.id, 'shepherd', s.id, NULL, 'legacy', NULL, COALESCE(ph.updated_at, ph.created_at, NOW())
  FROM phases ph
  JOIN services s ON s.principal_id = ph.default_shepherd_principal_id
 WHERE ph.default_shepherd_principal_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
 ORDER BY ph.id, s.created_at ASC, s.id ASC
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT DISTINCT ON (ph.id)
       'phase', ph.id, 'verifier', s.id, NULL, 'legacy', NULL, COALESCE(ph.updated_at, ph.created_at, NOW())
  FROM phases ph
  JOIN services s ON s.principal_id = ph.default_verifier_principal_id
 WHERE ph.default_verifier_principal_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
 ORDER BY ph.id, s.created_at ASC, s.id ASC
ON CONFLICT (target_type, target_id, role) DO NOTHING;

INSERT INTO task_role_namings (target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at)
SELECT sdrp.scope_type, sdrp.scope_id, sdrp.role, s.id, NULL, 'legacy', NULL, COALESCE(sdrp.updated_at, NOW())
  FROM scope_default_role_profiles sdrp
  JOIN services s ON s.id = sdrp.service_id
 WHERE sdrp.service_id IS NOT NULL
   AND s.kind IN ('connector', 'gateway')
ON CONFLICT (target_type, target_id, role) DO NOTHING;

-- 4. Restate approvals_target_type_check (84 targets from 216 + task.connector_selection, service.selectability_share = 86 total)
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
    'task.connector_selection', 'service.selectability_share'
  ));

-- 5. Singleton server setting for connectorSelectabilityEnforced (starts FALSE per E1274 Q1 A)
CREATE TABLE IF NOT EXISTS connector_selectability_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  connector_selectability_enforced BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO connector_selectability_settings (id, connector_selectability_enforced)
VALUES (TRUE, FALSE)
ON CONFLICT (id) DO NOTHING;
