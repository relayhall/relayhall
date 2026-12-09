/**
 * ConnectorSelectabilitySettingsService — SD-C1 / SD-C3 (§3(c), E1274 Q1 A,
 * Amendment 1 E1380 & §1–§3).
 *
 * Holds the board-wide enforcement switch (`connector_selectability_enforced`),
 * which defaults to FALSE and stays FALSE until an administrator login session
 * with single-use step-up explicitly flips it via `PUT /api/services/selectability/settings`.
 *
 * Also implements:
 *   - `preflightEnforcementSwitch(q)`: lists every post-clearing Project/Phase default
 *     and open Task naming (with pass/clear projection & target real basis), every open Task
 *     with no effective owner, and every open Task whose Verifier is still empty.
 *   - `setEnforcementSwitch(client, input)`: requires administrator login session + single-use
 *     step-up bound to (`service.selectability.enforce`, `connector-selectability-settings`).
 *     When enabling (`true`), atomically re-validates every post-clearing default and open Task
 *     naming: passing rows receive their real basis; failing defaults are cleared (stopping new
 *     Tasks) and notify their owner; failing Task namings are cleared at the switch (preserving
 *     person roles and model/effort/personality) and notify BOTH the Task's effective owner
 *     (Q6 B fallback) AND the person who made the naming (`named_by_principal_id`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import type { AuthorizationActor } from './AuthorizationService';
import { feedEventService } from './FeedEventService';
import { stepUpRequiredError, stepUpService } from './StepUpService';
import type { NamingRole, RoleNamingBasis } from './ConnectorSelectabilityService';
import { isLoginSessionKind } from '../utils/administratorSession';
import { RequestFaultError } from '../utils/httpErrors';

export const SELECTABILITY_ENFORCE_STEP_UP_ACTION = 'service.selectability.enforce' as const;
export const SELECTABILITY_SETTINGS_STEP_UP_TARGET = 'connector-selectability-settings' as const;

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

export interface ConnectorSelectabilitySettings {
  connectorSelectabilityEnforced: boolean;
  updatedAt: string | null;
  updatedByPrincipalId: string | null;
}

export interface PreflightDefaultNamingItem {
  targetType: 'project' | 'phase';
  targetId: string;
  targetName: string;
  projectId: string;
  role: NamingRole;
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
  ownerPrincipalId: string | null;
  namedByPrincipalId: string | null;
  currentBasis: RoleNamingBasis;
  wouldPass: boolean;
  wouldBasis: RoleNamingBasis | null;
  approvalId: string | null;
  reason: string | null;
}

export interface PreflightTaskNamingItem {
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  projectId: string | null;
  role: NamingRole;
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
  effectiveOwnerId: string | null;
  namedByPrincipalId: string | null;
  currentBasis: RoleNamingBasis;
  wouldPass: boolean;
  wouldBasis: RoleNamingBasis | null;
  approvalId: string | null;
  reason: string | null;
}

export interface PreflightOwnerlessTaskItem {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
}

export interface PreflightEmptyVerifierTaskItem {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
  effectiveOwnerId: string | null;
}

export interface SwitchPreflightReport {
  connectorSelectabilityEnforced: boolean;
  counts: {
    postClearingDefaultCount: number;
    passingDefaultCount: number;
    failingDefaultCount: number;
    postClearingTaskNamingCount: number;
    passingTaskNamingCount: number;
    failingTaskNamingCount: number;
    legacyOpenTaskNamingCount: number;
    tasksWithoutEffectiveOwnerCount: number;
    tasksWithEmptyVerifierCount: number;
  };
  postClearingDefaults: PreflightDefaultNamingItem[];
  postClearingTaskNamings: PreflightTaskNamingItem[];
  tasksWithoutEffectiveOwner: PreflightOwnerlessTaskItem[];
  tasksWithEmptyVerifier: PreflightEmptyVerifierTaskItem[];
}

export interface SwitchEnableOutcome {
  settings: ConnectorSelectabilitySettings;
  alreadyEnforced: boolean;
  defaultsUpdatedToBasis: Array<{ targetType: 'project' | 'phase'; targetId: string; role: NamingRole; serviceId: string; basis: RoleNamingBasis }>;
  defaultsCleared: Array<{ targetType: 'project' | 'phase'; targetId: string; role: NamingRole; serviceId: string; notifyPrincipalId: string | null }>;
  tasksUpdatedToBasis: Array<{ taskId: string; role: NamingRole; serviceId: string; basis: RoleNamingBasis }>;
  tasksCleared: Array<{ taskId: string; role: NamingRole; serviceId: string; effectiveOwnerId: string | null; namedByPrincipalId: string | null }>;
}

const OPEN_TASK_PREDICATE = `t.status NOT IN ('completed', 'archived') AND t.archived_at IS NULL`;

function lower(value: string): string {
  return value.toLowerCase();
}

function selectabilityHelpers() {
  /* eslint-disable @typescript-eslint/no-var-requires */
  return require('./ConnectorSelectabilityService') as typeof import('./ConnectorSelectabilityService');
}

function clearingHelpers() {
  /* eslint-disable @typescript-eslint/no-var-requires */
  return require('./ConnectorSelectabilityClearingService') as typeof import('./ConnectorSelectabilityClearingService');
}

async function resolveTaskQ6FallbackRecipient(
  q: Queryable,
  projectId: string | null,
  effectiveOwnerId: string | null,
): Promise<string | null> {
  if (effectiveOwnerId) {
    const activeEff = await q.query(
      `SELECT id::text AS id FROM principals WHERE id = $1::uuid AND status = 'active' LIMIT 1`,
      [effectiveOwnerId],
    );
    if (activeEff.rows[0]?.id) return String(activeEff.rows[0].id);
  }
  if (projectId) {
    const projMgr = await q.query(
      `SELECT org.subject_id::text AS id
         FROM object_role_grants org
         JOIN principals p ON p.id = org.subject_id
        WHERE org.object_type = 'project'
          AND org.object_id = $1::uuid
          AND org.role IN ('admin', 'manager')
          AND (org.expires_at IS NULL OR org.expires_at > NOW())
          AND p.status = 'active'
        ORDER BY CASE org.role WHEN 'admin' THEN 0 ELSE 1 END, org.created_at ASC
        LIMIT 1`,
      [projectId],
    );
    if (projMgr.rows[0]?.id) return String(projMgr.rows[0].id);
  }
  const adm = await q.query(
    `SELECT id::text AS id
       FROM principals
      WHERE kind = 'human'
        AND status = 'active'
        AND role IN ('admin', 'operator')
        AND NOT legacy_identity
      ORDER BY created_at ASC
      LIMIT 1`,
  );
  return adm.rows[0]?.id ? String(adm.rows[0].id) : null;
}

async function evaluateSwitchCandidate(
  q: Queryable,
  candidate: {
    targetType: 'task' | 'project' | 'phase';
    targetId: string;
    role: NamingRole;
    serviceId: string;
    namedByPrincipalId: string | null;
    currentBasis: RoleNamingBasis;
    approvalId: string | null;
  },
): Promise<{ wouldPass: boolean; wouldBasis: RoleNamingBasis | null; approvalId: string | null; reason: string | null }> {
  const { resolveConnectorService, resolvePrincipalRoot } = selectabilityHelpers();
  const svc = await resolveConnectorService(q, { serviceId: candidate.serviceId });
  if (!svc) {
    return { wouldPass: false, wouldBasis: null, approvalId: null, reason: 'connector_not_found' };
  }

  if (candidate.currentBasis === 'admin' && svc.ownerRootKind !== 'human') {
    return { wouldPass: true, wouldBasis: 'admin', approvalId: null, reason: null };
  }

  if (svc.ownerRootKind === 'human' && svc.ownerRootId && candidate.namedByPrincipalId) {
    const namerRoot = await resolvePrincipalRoot(q, candidate.namedByPrincipalId);
    if (namerRoot && namerRoot.rootKind === 'human' && namerRoot.rootId === svc.ownerRootId) {
      return { wouldPass: true, wouldBasis: 'owner', approvalId: null, reason: null };
    }
  }

  if (svc.selectability === 'shared') {
    return { wouldPass: true, wouldBasis: 'shared', approvalId: null, reason: null };
  }

  if (candidate.approvalId) {
    const apById = await q.query(
      `SELECT id::text AS id
         FROM approvals
        WHERE id = $1::uuid
          AND target_type = 'task.connector_selection'
          AND status = 'approved'
          AND reverted_at IS NULL
        LIMIT 1`,
      [candidate.approvalId],
    );
    if (apById.rows[0]?.id) {
      return { wouldPass: true, wouldBasis: 'approved', approvalId: String(apById.rows[0].id), reason: null };
    }
  }

  const apByTarget = await q.query(
    `SELECT id::text AS id
       FROM approvals
      WHERE kind = 'change'
        AND target_type = 'task.connector_selection'
        AND status = 'approved'
        AND reverted_at IS NULL
        AND change_spec->'requested'->>'targetType' = $1
        AND lower(COALESCE(change_spec->'requested'->>'targetId', '')) = lower($2)
        AND change_spec->'requested'->>'role' = $3
        AND lower(COALESCE(change_spec->'requested'->>'serviceId', '')) = lower($4)
      ORDER BY decided_at DESC NULLS LAST, updated_at DESC
      LIMIT 1`,
    [candidate.targetType, candidate.targetId, candidate.role, candidate.serviceId],
  );
  if (apByTarget.rows[0]?.id) {
    return { wouldPass: true, wouldBasis: 'approved', approvalId: String(apByTarget.rows[0].id), reason: null };
  }

  return {
    wouldPass: false,
    wouldBasis: null,
    approvalId: null,
    reason: svc.selectability === 'on_approval' ? 'on_approval_without_approval' : 'personal_not_owned',
  };
}

export class ConnectorSelectabilitySettingsService {
  async getSettings(queryable: Queryable = pool): Promise<ConnectorSelectabilitySettings> {
    const res = await queryable.query(
      `SELECT connector_selectability_enforced, updated_at, updated_by_principal_id::text AS updated_by_principal_id
         FROM connector_selectability_settings
        WHERE id = TRUE`,
    );
    const row = res.rows[0];
    return {
      connectorSelectabilityEnforced: row?.connector_selectability_enforced === true,
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
      updatedByPrincipalId: row?.updated_by_principal_id ? String(row.updated_by_principal_id) : null,
    };
  }

  async isEnforced(queryable: Queryable = pool): Promise<boolean> {
    const settings = await this.getSettings(queryable);
    return settings.connectorSelectabilityEnforced === true;
  }

  /**
   * Read-only switch-on preflight report (SD-C3, Amendment 1 §1–§3).
   */
  async preflightEnforcementSwitch(q: Queryable = pool): Promise<SwitchPreflightReport> {
    const current = await this.getSettings(q);

    // 1. Collect all Project & Phase defaults referencing a Connector (task_role_namings, default_* columns, scope_default_role_profiles).
    const defaultRowsRes = await q.query(
      `WITH default_candidates AS (
         SELECT trn.target_type,
                trn.target_id,
                trn.role,
                trn.service_id,
                trn.named_by_principal_id,
                trn.basis,
                trn.approval_id,
                1 AS prio
           FROM task_role_namings trn
          WHERE trn.target_type IN ('project', 'phase')
         UNION ALL
         SELECT 'project', p.id, 'shepherd', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM projects p
           JOIN services s ON s.principal_id = p.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT 'project', p.id, 'verifier', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM projects p
           JOIN services s ON s.principal_id = p.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT 'phase', ph.id, 'shepherd', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM phases ph
           JOIN services s ON s.principal_id = ph.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT 'phase', ph.id, 'verifier', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM phases ph
           JOIN services s ON s.principal_id = ph.default_verifier_principal_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT sdp.scope_type, sdp.scope_id, sdp.role, s.id, sdp.updated_by_principal_id, 'legacy', NULL::uuid, 3
           FROM scope_default_role_profiles sdp
           JOIN services s ON s.id = sdp.service_id AND s.kind IN ('connector', 'gateway')
       ),
       dedup AS (
         SELECT DISTINCT ON (target_type, target_id, role)
                target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id
           FROM default_candidates
          ORDER BY target_type, target_id, role, prio ASC
       )
       SELECT d.target_type,
              d.target_id::text AS target_id,
              d.role,
              d.service_id::text AS service_id,
              d.named_by_principal_id::text AS named_by_principal_id,
              d.basis,
              d.approval_id::text AS approval_id,
              s.slug AS service_slug,
              s.name AS service_name,
              CASE WHEN d.target_type = 'project' THEN p.name ELSE ph.name END AS target_name,
              CASE WHEN d.target_type = 'project' THEN p.id::text ELSE php.id::text END AS project_id,
              CASE WHEN d.target_type = 'project' THEN p.owner_principal_id::text ELSE php.owner_principal_id::text END AS owner_principal_id
         FROM dedup d
         JOIN services s ON s.id = d.service_id
         LEFT JOIN projects p ON d.target_type = 'project' AND p.id = d.target_id
         LEFT JOIN phases ph ON d.target_type = 'phase' AND ph.id = d.target_id
         LEFT JOIN projects php ON ph.project_id = php.id
        WHERE (d.target_type = 'project' AND p.id IS NOT NULL)
           OR (d.target_type = 'phase' AND ph.id IS NOT NULL)
        ORDER BY d.target_type ASC, d.target_id ASC, d.role ASC`,
    );

    const postClearingDefaults: PreflightDefaultNamingItem[] = [];
    for (const r of defaultRowsRes.rows) {
      const targetType = String(r.target_type) as 'project' | 'phase';
      const targetId = lower(String(r.target_id));
      const role = String(r.role) as NamingRole;
      const serviceId = lower(String(r.service_id));
      const namedByPrincipalId = r.named_by_principal_id ? lower(String(r.named_by_principal_id)) : null;
      const currentBasis = String(r.basis) as RoleNamingBasis;
      const approvalId = r.approval_id ? lower(String(r.approval_id)) : null;
      const ev = await evaluateSwitchCandidate(q, {
        targetType,
        targetId,
        role,
        serviceId,
        namedByPrincipalId,
        currentBasis,
        approvalId,
      });
      postClearingDefaults.push({
        targetType,
        targetId,
        targetName: String(r.target_name ?? ''),
        projectId: lower(String(r.project_id)),
        role,
        serviceId,
        serviceSlug: String(r.service_slug ?? ''),
        serviceName: String(r.service_name ?? ''),
        ownerPrincipalId: r.owner_principal_id ? lower(String(r.owner_principal_id)) : null,
        namedByPrincipalId,
        currentBasis,
        wouldPass: ev.wouldPass,
        wouldBasis: ev.wouldBasis,
        approvalId: ev.approvalId,
        reason: ev.reason,
      });
    }

    // 2. Collect all open Task Connector role namings (task_role_namings + task columns + task_role_profiles).
    const taskRowsRes = await q.query(
      `WITH task_candidates AS (
         SELECT trn.target_id AS task_id,
                trn.role,
                trn.service_id,
                trn.named_by_principal_id,
                trn.basis,
                trn.approval_id,
                1 AS prio
           FROM task_role_namings trn
          WHERE trn.target_type = 'task'
         UNION ALL
         SELECT t.id, 'implementer', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM tasks t
           JOIN services s ON s.id = t.execution_service_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT t.id, 'shepherd', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM tasks t
           JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT t.id, 'verifier', s.id, NULL::uuid, 'legacy', NULL::uuid, 2
           FROM tasks t
           JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway')
         UNION ALL
         SELECT trp.task_id, trp.role, s.id, trp.set_by_principal_id, 'legacy', NULL::uuid, 3
           FROM task_role_profiles trp
           JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')
       ),
       dedup AS (
         SELECT DISTINCT ON (task_id, role)
                task_id, role, service_id, named_by_principal_id, basis, approval_id
           FROM task_candidates
          ORDER BY task_id, role, prio ASC
       )
       SELECT d.task_id::text AS task_id,
              t.title AS task_title,
              t.status AS task_status,
              t.project_id::text AS project_id,
              d.role,
              d.service_id::text AS service_id,
              d.named_by_principal_id::text AS named_by_principal_id,
              d.basis,
              d.approval_id::text AS approval_id,
              s.slug AS service_slug,
              s.name AS service_name,
              COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_owner_id
         FROM dedup d
         JOIN tasks t ON t.id = d.task_id
         JOIN services s ON s.id = d.service_id
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE ${OPEN_TASK_PREDICATE}
        ORDER BY t.id ASC, d.role ASC`,
    );

    const postClearingTaskNamings: PreflightTaskNamingItem[] = [];
    for (const r of taskRowsRes.rows) {
      const taskId = lower(String(r.task_id));
      const role = String(r.role) as NamingRole;
      const serviceId = lower(String(r.service_id));
      const namedByPrincipalId = r.named_by_principal_id ? lower(String(r.named_by_principal_id)) : null;
      const currentBasis = String(r.basis) as RoleNamingBasis;
      const approvalId = r.approval_id ? lower(String(r.approval_id)) : null;
      const ev = await evaluateSwitchCandidate(q, {
        targetType: 'task',
        targetId: taskId,
        role,
        serviceId,
        namedByPrincipalId,
        currentBasis,
        approvalId,
      });
      postClearingTaskNamings.push({
        taskId,
        taskTitle: String(r.task_title ?? ''),
        taskStatus: String(r.task_status ?? ''),
        projectId: r.project_id ? lower(String(r.project_id)) : null,
        role,
        serviceId,
        serviceSlug: String(r.service_slug ?? ''),
        serviceName: String(r.service_name ?? ''),
        effectiveOwnerId: r.effective_owner_id ? lower(String(r.effective_owner_id)) : null,
        namedByPrincipalId,
        currentBasis,
        wouldPass: ev.wouldPass,
        wouldBasis: ev.wouldBasis,
        approvalId: ev.approvalId,
        reason: ev.reason,
      });
    }

    // 3. Open Tasks with no effective owner + open Tasks whose Verifier is still empty + legacy naming row count.
    const [ownerlessRes, emptyVerifierRes, legacyRes] = await Promise.all([
      q.query(
        `SELECT t.id::text AS id, t.title, t.status, t.project_id::text AS project_id
           FROM tasks t
           LEFT JOIN projects p ON p.id = t.project_id
          WHERE ${OPEN_TASK_PREDICATE}
            AND COALESCE(t.account_owner_principal_id, p.owner_principal_id) IS NULL
          ORDER BY t.created_at ASC, t.id ASC`,
      ),
      q.query(
        `SELECT t.id::text AS id, t.title, t.status, t.project_id::text AS project_id,
                COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_owner_id
           FROM tasks t
           LEFT JOIN projects p ON p.id = t.project_id
          WHERE ${OPEN_TASK_PREDICATE}
            AND t.verifier_principal_id IS NULL
          ORDER BY t.created_at ASC, t.id ASC`,
      ),
      q.query(
        `SELECT COUNT(*)::int AS c
           FROM task_role_namings trn
           JOIN tasks t ON t.id = trn.target_id
          WHERE trn.target_type = 'task'
            AND trn.basis = 'legacy'
            AND ${OPEN_TASK_PREDICATE}`,
      ),
    ]);

    const tasksWithoutEffectiveOwner: PreflightOwnerlessTaskItem[] = ownerlessRes.rows.map((r) => ({
      id: lower(String(r.id)),
      title: String(r.title ?? ''),
      status: String(r.status ?? ''),
      projectId: r.project_id ? lower(String(r.project_id)) : null,
    }));

    const tasksWithEmptyVerifier: PreflightEmptyVerifierTaskItem[] = emptyVerifierRes.rows.map((r) => ({
      id: lower(String(r.id)),
      title: String(r.title ?? ''),
      status: String(r.status ?? ''),
      projectId: r.project_id ? lower(String(r.project_id)) : null,
      effectiveOwnerId: r.effective_owner_id ? lower(String(r.effective_owner_id)) : null,
    }));

    const passingDefaultCount = postClearingDefaults.filter((d) => d.wouldPass).length;
    const failingDefaultCount = postClearingDefaults.length - passingDefaultCount;
    const passingTaskNamingCount = postClearingTaskNamings.filter((t) => t.wouldPass).length;
    const failingTaskNamingCount = postClearingTaskNamings.length - passingTaskNamingCount;

    return {
      connectorSelectabilityEnforced: current.connectorSelectabilityEnforced,
      counts: {
        postClearingDefaultCount: postClearingDefaults.length,
        passingDefaultCount,
        failingDefaultCount,
        postClearingTaskNamingCount: postClearingTaskNamings.length,
        passingTaskNamingCount,
        failingTaskNamingCount,
        legacyOpenTaskNamingCount: Number(legacyRes.rows[0]?.c ?? 0),
        tasksWithoutEffectiveOwnerCount: tasksWithoutEffectiveOwner.length,
        tasksWithEmptyVerifierCount: tasksWithEmptyVerifier.length,
      },
      postClearingDefaults,
      postClearingTaskNamings,
      tasksWithoutEffectiveOwner,
      tasksWithEmptyVerifier,
    };
  }

  /**
   * Administrator-only switch act (`PUT /api/services/selectability/settings`).
   * Requires a login session, platform administrator authority, and a fresh single-use
   * step-up bound to (`service.selectability.enforce`, `connector-selectability-settings`).
   */
  async setEnforcementSwitch(
    client: PoolClient,
    input: {
      enforced: boolean;
      actorPrincipalId: string | null;
      actor: AuthorizationActor | null;
      auditActor: AuditActor;
      authMethod: string | null | undefined;
      scopes?: readonly string[] | null;
      sessionRole?: string | null;
      stepUpToken: unknown;
    },
  ): Promise<SwitchEnableOutcome> {
    if (!isLoginSessionKind(input.authMethod ?? undefined)) {
      throw new RequestFaultError(403, 'SESSION_ONLY', 'Changing Connector selectability enforcement requires a signed-in login session');
    }
    const { isPlatformAdminSession, connectorSelectabilityService } = selectabilityHelpers();
    const { clearConnectorNamingForTaskRoleTx, clearDefaultConnectorRoleTx } = clearingHelpers();

    if (
      !input.actorPrincipalId
      || !isPlatformAdminSession({
        actor: input.actor,
        authMethod: input.authMethod,
        scopes: input.scopes,
        sessionRole: input.sessionRole,
      })
    ) {
      throw new RequestFaultError(
        403,
        'CONNECTOR_ADMIN_SESSION_REQUIRED',
        'Changing Connector selectability enforcement requires an administrator login session',
      );
    }

    if (typeof input.stepUpToken !== 'string' || input.stepUpToken.length === 0) {
      throw await stepUpRequiredError(
        input.actorPrincipalId,
        SELECTABILITY_ENFORCE_STEP_UP_ACTION,
        SELECTABILITY_SETTINGS_STEP_UP_TARGET,
        'Changing Connector selectability enforcement requires a fresh single-use step-up token bound to (service.selectability.enforce, connector-selectability-settings)',
        client,
      );
    }

    const stepUp = await stepUpService.consume(client, {
      token: input.stepUpToken,
      principalId: input.actorPrincipalId,
      action: SELECTABILITY_ENFORCE_STEP_UP_ACTION,
      targetId: SELECTABILITY_SETTINGS_STEP_UP_TARGET,
      authMethod: input.authMethod ?? undefined,
    });

    const beforeRes = await client.query(
      `SELECT connector_selectability_enforced
         FROM connector_selectability_settings
        WHERE id = TRUE
        FOR UPDATE`,
    );
    const wasEnforced = beforeRes.rows[0]?.connector_selectability_enforced === true;

    const defaultsUpdatedToBasis: SwitchEnableOutcome['defaultsUpdatedToBasis'] = [];
    const defaultsCleared: SwitchEnableOutcome['defaultsCleared'] = [];
    const tasksUpdatedToBasis: SwitchEnableOutcome['tasksUpdatedToBasis'] = [];
    const tasksCleared: SwitchEnableOutcome['tasksCleared'] = [];

    if (!input.enforced) {
      await client.query(
        `UPDATE connector_selectability_settings
            SET connector_selectability_enforced = FALSE,
                updated_at = NOW(),
                updated_by_principal_id = $1::uuid
          WHERE id = TRUE`,
        [input.actorPrincipalId],
      );
      await auditService.record(
        {
          action: 'service.selectability.disabled',
          actor: input.auditActor,
          resourceType: 'system',
          resourceId: SELECTABILITY_SETTINGS_STEP_UP_TARGET,
          metadata: {
            wasEnforced,
            stepUpTokenId: stepUp.tokenId,
            stepUpMethod: stepUp.method,
          },
        },
        client,
      );
      return {
        settings: await this.getSettings(client),
        alreadyEnforced: false,
        defaultsUpdatedToBasis,
        defaultsCleared,
        tasksUpdatedToBasis,
        tasksCleared,
      };
    }

    // Re-validate every post-clearing default and open Task naming atomically.
    const preflight = await this.preflightEnforcementSwitch(client);

    for (const def of preflight.postClearingDefaults) {
      if (def.wouldPass && def.wouldBasis) {
        await connectorSelectabilityService.writeNaming(client, {
          targetType: def.targetType,
          targetId: def.targetId,
          role: def.role,
          serviceId: def.serviceId,
          namedByPrincipalId: def.namedByPrincipalId,
          basis: def.wouldBasis,
          approvalId: def.approvalId,
        });
        defaultsUpdatedToBasis.push({
          targetType: def.targetType,
          targetId: def.targetId,
          role: def.role,
          serviceId: def.serviceId,
          basis: def.wouldBasis,
        });
      } else {
        await clearDefaultConnectorRoleTx(client, def.targetType, def.targetId, def.role, input.auditActor);
        const notifyPrincipalId = await resolveTaskQ6FallbackRecipient(client, def.projectId, def.ownerPrincipalId);
        await auditService.record(
          {
            action: `${def.targetType}.default_connector_cleared_at_switch`,
            actor: input.auditActor,
            resourceType: def.targetType,
            resourceId: def.targetId,
            metadata: {
              role: def.role,
              serviceId: def.serviceId,
              reason: def.reason,
              notifyPrincipalId,
            },
          },
          client,
        );
        await feedEventService.emit(client, {
          name: def.targetType === 'project' ? 'project.updated' : 'phase.updated',
          objectType: def.targetType,
          objectId: def.targetId,
          actorPrincipalId: input.actorPrincipalId,
          actorHandle: input.auditActor.handle,
          projectId: def.projectId,
          ownerPrincipalId: notifyPrincipalId,
          payload: { fields: ['defaults'], clearedAtSwitch: { role: def.role, serviceId: def.serviceId } },
        });
        defaultsCleared.push({
          targetType: def.targetType,
          targetId: def.targetId,
          role: def.role,
          serviceId: def.serviceId,
          notifyPrincipalId,
        });
      }
    }

    for (const item of preflight.postClearingTaskNamings) {
      if (item.wouldPass && item.wouldBasis) {
        await connectorSelectabilityService.writeNaming(client, {
          targetType: 'task',
          targetId: item.taskId,
          role: item.role,
          serviceId: item.serviceId,
          namedByPrincipalId: item.namedByPrincipalId,
          basis: item.wouldBasis,
          approvalId: item.approvalId,
        });
        tasksUpdatedToBasis.push({
          taskId: item.taskId,
          role: item.role,
          serviceId: item.serviceId,
          basis: item.wouldBasis,
        });
      } else {
        await clearConnectorNamingForTaskRoleTx(client, item.taskId, item.role, {
          actor: input.auditActor,
          reason: 'SD-C3 (Amendment 1 E1380): cleared failing post-clearing Task Connector naming at enforcement switch-on',
        });
        const ownerRecipient = await resolveTaskQ6FallbackRecipient(client, item.projectId, item.effectiveOwnerId);
        const notifyRecipients: string[] = [];
        if (ownerRecipient) notifyRecipients.push(ownerRecipient);
        if (item.namedByPrincipalId && !notifyRecipients.includes(item.namedByPrincipalId)) {
          notifyRecipients.push(item.namedByPrincipalId);
        }

        await client.query(
          `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
           VALUES ($1::uuid, 'system', 'connector.selection.cleared_at_switch', $2, $3::uuid, $4::jsonb, TRUE)`,
          [
            item.taskId,
            `Connector selection for ${item.role} was cleared when enforcement turned on (${item.reason ?? 'not selectable'}).`,
            input.actorPrincipalId,
            JSON.stringify({
              role: item.role,
              serviceId: item.serviceId,
              reason: item.reason,
              effectiveOwnerId: item.effectiveOwnerId,
              ownerRecipient,
              namedByPrincipalId: item.namedByPrincipalId,
              notifyPrincipalIds: notifyRecipients,
            }),
          ],
        );

        await auditService.record(
          {
            action: 'task.connector_selection.cleared_at_switch',
            actor: input.auditActor,
            resourceType: 'task',
            resourceId: item.taskId,
            metadata: {
              role: item.role,
              serviceId: item.serviceId,
              reason: item.reason,
              effectiveOwnerId: item.effectiveOwnerId,
              ownerRecipient,
              namedByPrincipalId: item.namedByPrincipalId,
              notifyPrincipalIds: notifyRecipients,
            },
          },
          client,
        );

        await feedEventService.emit(client, {
          name: 'task.updated',
          objectType: 'task',
          objectId: item.taskId,
          actorPrincipalId: input.actorPrincipalId,
          actorHandle: input.auditActor.handle,
          projectId: item.projectId,
          ownerPrincipalId: ownerRecipient,
          payload: {
            fields: ['roleNamings'],
            clearedAtSwitch: {
              role: item.role,
              serviceId: item.serviceId,
              recipientRole: 'owner',
            },
          },
        });

        if (item.namedByPrincipalId && item.namedByPrincipalId !== ownerRecipient) {
          await feedEventService.emit(client, {
            name: 'task.updated',
            objectType: 'task',
            objectId: item.taskId,
            actorPrincipalId: input.actorPrincipalId,
            actorHandle: input.auditActor.handle,
            projectId: item.projectId,
            ownerPrincipalId: item.namedByPrincipalId,
            payload: {
              fields: ['roleNamings'],
              clearedAtSwitch: {
                role: item.role,
                serviceId: item.serviceId,
                recipientRole: 'namer',
              },
            },
          });
        }

        tasksCleared.push({
          taskId: item.taskId,
          role: item.role,
          serviceId: item.serviceId,
          effectiveOwnerId: ownerRecipient,
          namedByPrincipalId: item.namedByPrincipalId,
        });
      }
    }

    // Remove any remaining open-task or existing-default 'legacy' naming rows (defense in depth).
    const leftoverOpenLegacyRes = await client.query(
      `SELECT COUNT(*)::int AS c
         FROM task_role_namings trn
         JOIN tasks t ON t.id = trn.target_id
        WHERE trn.target_type = 'task' AND trn.basis = 'legacy' AND ${OPEN_TASK_PREDICATE}`,
    );
    const leftoverDefaultLegacyRes = await client.query(
      `SELECT COUNT(*)::int AS c
         FROM task_role_namings trn
         LEFT JOIN projects p ON trn.target_type = 'project' AND p.id = trn.target_id
         LEFT JOIN phases ph ON trn.target_type = 'phase' AND ph.id = trn.target_id
        WHERE trn.basis = 'legacy'
          AND ((trn.target_type = 'project' AND p.id IS NOT NULL)
            OR (trn.target_type = 'phase' AND ph.id IS NOT NULL))`,
    );
    const leftOpen = Number(leftoverOpenLegacyRes.rows[0]?.c ?? 0);
    const leftDef = Number(leftoverDefaultLegacyRes.rows[0]?.c ?? 0);
    if (leftOpen > 0 || leftDef > 0) {
      throw new Error(`SD-C3 invariant violation: legacy naming rows remained during enforcement switch-on (open=${leftOpen}, default=${leftDef})`);
    }

    await client.query(
      `UPDATE connector_selectability_settings
          SET connector_selectability_enforced = TRUE,
              updated_at = NOW(),
              updated_by_principal_id = $1::uuid
        WHERE id = TRUE`,
      [input.actorPrincipalId],
    );

    await auditService.record(
      {
        action: 'service.selectability.enforced',
        actor: input.auditActor,
        resourceType: 'system',
        resourceId: SELECTABILITY_SETTINGS_STEP_UP_TARGET,
        metadata: {
          wasEnforced,
          defaultsUpdatedCount: defaultsUpdatedToBasis.length,
          defaultsClearedCount: defaultsCleared.length,
          tasksUpdatedCount: tasksUpdatedToBasis.length,
          tasksClearedCount: tasksCleared.length,
          stepUpTokenId: stepUp.tokenId,
          stepUpMethod: stepUp.method,
        },
      },
      client,
    );

    return {
      settings: await this.getSettings(client),
      alreadyEnforced: wasEnforced,
      defaultsUpdatedToBasis,
      defaultsCleared,
      tasksUpdatedToBasis,
      tasksCleared,
    };
  }
}

export const connectorSelectabilitySettingsService = new ConnectorSelectabilitySettingsService();
