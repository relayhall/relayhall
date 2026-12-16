/**
 * ConnectorSelectabilityService — SD-C2 (§3(c), E1298, Amendments 1 & 2).
 *
 * Single source of truth for:
 *   - Connector selectability checks on every naming path (`evaluateNaming`, concealed for non-readers per B2/T8c);
 *   - `task_role_namings` persistence, default inheritance copy, and pending proposal supersession;
 *   - Live re-check at arm, claim, Agent mint, wake, and Shepherd/Verifier arm (`recheckTaskNamings`, `selectionArmSql`);
 *   - On-approval lifecycle (`task.connector_selection`, `service.selectability_share`, withdraw, revoke, expiry notice);
 *   - Concealed Task `roleNamings` / `pendingApprovals` / switch-off `wouldBeRefusedHints` read projection.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { connectorSelectabilitySettingsService } from './ConnectorSelectabilitySettingsService';
import { feedEventService } from './FeedEventService';
import { directoryConditions } from './PrincipalService';
import { administratorSessionOf, isStoredLoginSessionKind } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { emitDecisionWakeSignal } from '../utils/decisionWakeSignal';
import { RequestFaultError } from '../utils/httpErrors';
import { scopesSatisfy } from '../utils/scopeMap';
import { selectionArmSqlByExpr } from '../utils/verificationGuardSql';

export const SELECTABILITY_MODES = ['personal', 'on_approval', 'shared'] as const;
export type SelectabilityMode = (typeof SELECTABILITY_MODES)[number];

export const ROLE_NAMING_BASES = ['owner', 'shared', 'approved', 'admin', 'legacy'] as const;
export type RoleNamingBasis = (typeof ROLE_NAMING_BASES)[number];

export type NamingRole = 'implementer' | 'shepherd' | 'verifier';
export type NamingTargetType = 'task' | 'project' | 'phase';

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export class ConnectorNotSelectableError extends RequestFaultError {
  readonly details: Record<string, unknown>;
  constructor(
    public readonly role: NamingRole,
    public readonly serviceId: string,
    message = `Connector ${serviceId} cannot be selected for role ${role}`,
  ) {
    super(403, 'CONNECTOR_NOT_SELECTABLE', message);
    this.name = 'ConnectorNotSelectableError';
    this.details = { role, serviceId };
  }
}

export class ConnectorSelectionInvalidError extends RequestFaultError {
  readonly details: Record<string, unknown>;
  constructor(
    public readonly role: NamingRole,
    public readonly serviceId: string | null = null,
    message = serviceId
      ? `Connector selection for role ${role} (${serviceId}) is no longer valid`
      : `Connector selection for role ${role} is no longer valid`,
  ) {
    super(409, 'CONNECTOR_SELECTION_INVALID', message);
    this.name = 'ConnectorSelectionInvalidError';
    this.details = serviceId ? { role, serviceId } : { role };
  }
}

export class ConnectorPendingApprovalRequired {
  constructor(
    public readonly role: NamingRole,
    public readonly approvalId: string,
    public readonly serviceId: string,
    public readonly beforeServiceId: string | null = null,
  ) {}
}

export class AgentUnitInputApprovalRequiredError extends RequestFaultError {
  public readonly details: { role: NamingRole; serviceId: string };
  constructor(role: NamingRole, serviceId: string) {
    super(
      403,
      'AGENT_UNIT_INPUT_REQUEST_REQUIRED',
      `Agents and Automation Connectors must ask before changing unit or inputs on ${role} Connector '${serviceId}' (§6.3)`,
    );
    this.name = 'AgentUnitInputApprovalRequiredError';
    this.details = { role, serviceId };
  }
}

export interface ResolvedConnectorService {
  id: string;
  slug: string;
  name: string;
  kind: 'connector' | 'gateway';
  status: string;
  selectability: SelectabilityMode;
  principalId: string | null;
  ownerRootId: string | null;
  ownerRootKind: string | null;
}

export interface NamingEvaluationInput {
  targetType: NamingTargetType;
  targetId: string | null;
  role: NamingRole;
  serviceId?: string | null;
  principalId?: string | null;
  actor: AuthorizationActor | null;
  authMethod?: string | null;
  scopes?: readonly string[] | null;
  sessionRole?: string | null;
  auditActor?: AuditActor;
  approvalId?: string | null;
  basisOverride?: 'approved';
  beforeServiceId?: string | null;
  profileTarget?: boolean;
  skipWouldRefuseAudit?: boolean;
  hasUnitOrInputs?: boolean;
  callerIsAutomation?: boolean;
}

export type NamingEvaluationResult =
  | { isConnector: false }
  | { isConnector: true; outcome: 'conceal_nonexistent'; service: ResolvedConnectorService }
  | {
      isConnector: true;
      outcome: 'needs_approval';
      service: ResolvedConnectorService;
      role: NamingRole;
      beforeServiceId: string | null;
    }
  | {
      isConnector: true;
      outcome: 'allowed';
      service: ResolvedConnectorService;
      basis: RoleNamingBasis;
      wouldBeRefused: boolean;
      wouldBeReason: 'personal' | 'on_approval' | null;
      namedByPrincipalId: string | null;
      approvalId: string | null;
    };

function lower(value: string): string {
  return value.toLowerCase();
}

export async function currentRoleServiceId(
  q: Queryable,
  targetType: NamingTargetType,
  targetId: string,
  role: NamingRole,
  profileTarget = false,
): Promise<string | null> {
  if (targetType === 'task') {
    if (profileTarget) {
      const prof = await q.query(
        `SELECT service_id::text AS sid FROM task_role_profiles WHERE task_id = $1::uuid AND role = $2`,
        [targetId, role],
      );
      return prof.rows[0]?.sid ? lower(String(prof.rows[0].sid)) : null;
    }
    if (role === 'implementer') {
      const r = await q.query('SELECT execution_service_id::text AS sid FROM tasks WHERE id = $1::uuid', [targetId]);
      return r.rows[0]?.sid ? lower(String(r.rows[0].sid)) : null;
    }
    const r = await q.query(
      role === 'shepherd'
        ? `SELECT s.id::text AS sid FROM tasks t LEFT JOIN services s ON s.principal_id = t.shepherd_principal_id AND s.kind IN ('connector', 'gateway') WHERE t.id = $1::uuid`
        : `SELECT s.id::text AS sid FROM tasks t LEFT JOIN services s ON s.principal_id = t.verifier_principal_id AND s.kind IN ('connector', 'gateway') WHERE t.id = $1::uuid`,
      [targetId],
    );
    if (r.rows[0]?.sid) return lower(String(r.rows[0].sid));
    const prof = await q.query(
      `SELECT service_id::text AS sid FROM task_role_profiles WHERE task_id = $1::uuid AND role = $2`,
      [targetId, role],
    );
    return prof.rows[0]?.sid ? lower(String(prof.rows[0].sid)) : null;
  }
  if (role === 'implementer') return null;
  if (profileTarget) {
    const prof = await q.query(
      `SELECT service_id::text AS sid FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2::uuid AND role = $3`,
      [targetType, targetId, role],
    );
    return prof.rows[0]?.sid ? lower(String(prof.rows[0].sid)) : null;
  }
  const sql = targetType === 'project'
    ? (role === 'shepherd'
      ? `SELECT s.id::text AS sid FROM projects o LEFT JOIN services s ON s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`
      : `SELECT s.id::text AS sid FROM projects o LEFT JOIN services s ON s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`)
    : (role === 'shepherd'
      ? `SELECT s.id::text AS sid FROM phases o LEFT JOIN services s ON s.principal_id = o.default_shepherd_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`
      : `SELECT s.id::text AS sid FROM phases o LEFT JOIN services s ON s.principal_id = o.default_verifier_principal_id AND s.kind IN ('connector', 'gateway') WHERE o.id = $1::uuid`);
  const r = await q.query(sql, [targetId]);
  if (r.rows[0]?.sid) return lower(String(r.rows[0].sid));
  const prof = await q.query(
    `SELECT service_id::text AS sid FROM scope_default_role_profiles WHERE scope_type = $1 AND scope_id = $2::uuid AND role = $3`,
    [targetType, targetId, role],
  );
  return prof.rows[0]?.sid ? lower(String(prof.rows[0].sid)) : null;
}

export async function resolvePrincipalRoot(
  q: Queryable,
  principalId: string,
): Promise<{ rootId: string; rootKind: string } | null> {
  const res = await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, kind, parent_principal_id, 0 AS depth
         FROM principals
        WHERE id = $1::uuid
       UNION ALL
       SELECT parent.id, parent.kind, parent.parent_principal_id, up.depth + 1
         FROM principals parent
         JOIN up ON parent.id = up.parent_principal_id
        WHERE up.depth < 12
     )
     SELECT id::text AS id, kind
       FROM up
      WHERE parent_principal_id IS NULL
      LIMIT 1`,
    [principalId],
  );
  if (!res?.rows?.[0]?.id) return null;
  return { rootId: lower(String(res.rows[0].id)), rootKind: String(res.rows[0].kind) };
}

export async function callerRootAccount(
  q: Queryable,
  actor: AuthorizationActor | null,
): Promise<{ rootId: string; rootKind: string } | null> {
  if (!actor?.principalId) return null;
  const links = actor.delegation?.links;
  if (Array.isArray(links) && links.length > 0) {
    const top = links[links.length - 1];
    if (top?.principalId && !top.parentPrincipalId) {
      return { rootId: lower(String(top.principalId)), rootKind: String(top.kind) };
    }
  }
  return resolvePrincipalRoot(q, actor.principalId);
}

export async function resolveConnectorService(
  q: Queryable,
  ref: { serviceId?: string | null; principalId?: string | null },
): Promise<ResolvedConnectorService | null> {
  let row: any | undefined;
  if (ref.serviceId) {
    const res = await q.query(
      `SELECT id::text AS id, slug, name, kind, status, selectability, principal_id::text AS principal_id
         FROM services
        WHERE id = $1::uuid AND kind IN ('connector', 'gateway')`,
      [ref.serviceId],
    );
    row = res.rows[0];
  } else if (ref.principalId) {
    const res = await q.query(
      `SELECT id::text AS id, slug, name, kind, status, selectability, principal_id::text AS principal_id
         FROM services
        WHERE principal_id = $1::uuid AND kind IN ('connector', 'gateway')
        ORDER BY created_at ASC, id ASC
        LIMIT 1`,
      [ref.principalId],
    );
    row = res.rows[0];
  }
  if (!row?.id) return null;
  const principalId = row.principal_id ? lower(String(row.principal_id)) : null;
  const owner = principalId ? await resolvePrincipalRoot(q, principalId) : null;
  return {
    id: lower(String(row.id)),
    slug: String(row.slug),
    name: String(row.name),
    kind: row.kind === 'gateway' ? 'gateway' : 'connector',
    status: String(row.status),
    selectability: (row.selectability as SelectabilityMode) ?? 'personal',
    principalId,
    ownerRootId: owner?.rootId ?? null,
    ownerRootKind: owner?.rootKind ?? null,
  };
}

// Point and batched readers share the exact same scope and object checks.
export async function readableConnectorServiceIds(
  q: Queryable,
  actor: AuthorizationActor | null,
  serviceIds: string[],
): Promise<Set<string>> {
  if (!actor || serviceIds.length === 0) return new Set();
  if (actor.scopes !== null && actor.scopes !== undefined && !scopesSatisfy([...actor.scopes], 'services:read')) {
    return new Set();
  }
  return authorizationRepository.authorizedIds(actor, 'service', serviceIds, 'read', q);
}

export async function canReadConnectorService(
  q: Queryable,
  actor: AuthorizationActor | null,
  serviceId: string,
): Promise<boolean> {
  const readable = await readableConnectorServiceIds(q, actor, [serviceId]);
  return readable.has(lower(serviceId)) || readable.has(serviceId);
}

/**
 * Conceal unreadable Connector Services ONLY once SD-C3 enforcement is enabled;
 * while enforcement is off (Q4a rollout state), existing published Connectors
 * remain targetable without an explicit services:read / service grant.
 */
export async function canReadConnectorServiceIfEnforced(
  q: Queryable,
  actor: AuthorizationActor | null,
  serviceId: string,
): Promise<boolean> {
  if (!(await connectorSelectabilitySettingsService.isEnforced(q))) {
    return true;
  }
  return canReadConnectorService(q, actor, serviceId);
}

export function isPlatformAdminSession(input: {
  actor: AuthorizationActor | null;
  authMethod?: string | null;
  scopes?: readonly string[] | null;
  sessionRole?: string | null;
}): boolean {
  const scopes = input.scopes ?? input.actor?.scopes ?? null;
  if (scopesSatisfy(scopes ? [...scopes] : null, 'root') && isStoredLoginSessionKind(input.authMethod ?? undefined)) {
    return true;
  }
  return administratorSessionOf(
    {
      authMethod: input.authMethod ?? undefined,
      handle: input.actor?.handle,
      principalRole: input.actor?.role ?? null,
      sessionRole: input.sessionRole ?? null,
    },
    resolveActorRole,
    {
      description: 'Name a non-person-owned Connector',
      requiresSession: 'CONNECTOR_ADMIN_SESSION_REQUIRED',
      requiresAdministrator: 'CONNECTOR_ADMIN_SESSION_REQUIRED',
    },
  ).ok;
}

/**
 * Pure SQL predicate matching `isNamingRowValid` for Shepherd/Verifier arms on `tasks`
 * (used by both AuthorizationService/Repository in-memory projection and SQL list filters).
 */
export function selectionArmSql(taskAlias: string, role: 'shepherd' | 'verifier'): string {
  const col = role === 'shepherd' ? 'shepherd_principal_id' : 'verifier_principal_id';
  return selectionArmSqlByExpr(`${taskAlias}.id`, role, `${taskAlias}.${col}`);
}

export async function serviceIdForPrincipal(q: Queryable, principalId: string): Promise<string | null> {
  const res = await q.query(
    `SELECT id::text AS id FROM services WHERE principal_id = $1::uuid AND kind IN ('connector', 'gateway') LIMIT 1`,
    [principalId],
  );
  return res.rows[0]?.id ? lower(String(res.rows[0].id)) : null;
}

export class ConnectorSelectabilityService {
  constructor() {}

  async evaluateNaming(q: Queryable, input: NamingEvaluationInput): Promise<NamingEvaluationResult> {
    const service = await resolveConnectorService(q, {
      serviceId: input.serviceId ?? null,
      principalId: input.principalId ?? null,
    });
    if (!service) return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    const callerRoot = await callerRootAccount(q, input.actor);
    const isPersonOwned = service.ownerRootKind === 'human' && service.ownerRootId !== null;
    const isOwner = Boolean(
      isPersonOwned && callerRoot && callerRoot.rootKind === 'human' && callerRoot.rootId === service.ownerRootId,
    );
    const isAdminForNonPerson = Boolean(
      !isPersonOwned && isPlatformAdminSession({
        actor: input.actor,
        authMethod: input.authMethod,
        scopes: input.scopes,
        sessionRole: input.sessionRole,
      }),
    );

    let isAutomationCaller = input.callerIsAutomation;
    if (isAutomationCaller === undefined && input.hasUnitOrInputs && input.actor?.principalId) {
      const { classifyExecutionActor } = require('../utils/executionOptionsPolicy') as typeof import('../utils/executionOptionsPolicy');
      const cls = await classifyExecutionActor(q, input.actor);
      isAutomationCaller = cls.isMintedAgent || cls.isAutomationConnector;
    }
    const automationUnitWrite = Boolean(input.hasUnitOrInputs && isAutomationCaller && input.basisOverride !== 'approved');

    let wouldBasis: RoleNamingBasis | 'on_approval' | 'refused';
    if (input.basisOverride === 'approved' && input.approvalId) {
      wouldBasis = 'approved';
    } else if (isOwner) {
      // §6.3 (E1403): owner login session and owner's unmarked Connector act directly;
      // owner's minted Agent or marked Automation Connector must ask when setting unit/inputs.
      wouldBasis = automationUnitWrite ? 'on_approval' : 'owner';
    } else if (isAdminForNonPerson) {
      wouldBasis = 'admin';
    } else if (service.selectability === 'shared') {
      // Strictly checks `services.selectability === 'shared'`, NEVER `visibility_tier`.
      wouldBasis = 'shared';
    } else if (service.selectability === 'on_approval') {
      wouldBasis = 'on_approval';
    } else {
      wouldBasis = 'refused';
    }

    const automationSharedRefused = automationUnitWrite && wouldBasis === 'shared';
    const wouldBeRefused = wouldBasis === 'refused' || wouldBasis === 'on_approval' || automationSharedRefused;
    // Card ad038133 round 2 (B5, design C4): the one reader of the owner's switch.
    const { readExecutionChoicesEnforced } = require('../utils/executionOptionsPolicy') as typeof import('../utils/executionOptionsPolicy');
    const choicesEnforced = automationUnitWrite ? await readExecutionChoicesEnforced(q) : false;

    if (!enforced && !(automationUnitWrite && choicesEnforced)) {
      if (automationUnitWrite && !choicesEnforced && !input.skipWouldRefuseAudit && input.auditActor) {
        await auditService.record(
          {
            action: 'task.execution_choices.would_refuse',
            actor: input.auditActor,
            resourceType: input.targetType,
            ...(input.targetId ? { resourceId: input.targetId } : {}),
            metadata: {
              reason: 'AGENT_UNIT_INPUT_REQUEST_REQUIRED',
              role: input.role,
              serviceId: service.id,
            },
          },
          q as any,
        );
      }
      if (wouldBeRefused && !automationUnitWrite && !input.skipWouldRefuseAudit && input.auditActor) {
        await auditService.record(
          {
            action: 'task.connector_selection.would_refuse',
            actor: input.auditActor,
            resourceType: input.targetType,
            ...(input.targetId ? { resourceId: input.targetId } : {}),
            metadata: {
              role: input.role,
              serviceId: service.id,
              selectability: service.selectability,
              wouldBeReason: wouldBasis === 'on_approval' ? 'on_approval' : 'personal',
              amendment1ClearNote:
                'Existing Connector namings on open Tasks and in defaults will be cleared before enforcement turns on.',
            },
          },
          q as any,
        );
      }
      return {
        isConnector: true,
        outcome: 'allowed',
        service,
        basis: 'legacy',
        wouldBeRefused,
        wouldBeReason: wouldBasis === 'on_approval' ? 'on_approval' : wouldBasis === 'refused' ? 'personal' : null,
        namedByPrincipalId: input.actor?.principalId ?? null,
        approvalId: null,
      };
    }

    const readable = await canReadConnectorService(q, input.actor, service.id);
    if (automationUnitWrite && choicesEnforced && automationSharedRefused) {
      if (!readable && enforced) {
        return { isConnector: true, outcome: 'conceal_nonexistent', service };
      }
      throw new AgentUnitInputApprovalRequiredError(input.role, service.id);
    }
    if (wouldBasis === 'refused') {
      if (!readable) {
        return { isConnector: true, outcome: 'conceal_nonexistent', service };
      }
      throw new ConnectorNotSelectableError(input.role, service.id);
    }

    if (wouldBasis === 'on_approval') {
      if (!readable) {
        return { isConnector: true, outcome: 'conceal_nonexistent', service };
      }
      let beforeServiceId = input.beforeServiceId;
      if (beforeServiceId === undefined) {
        beforeServiceId = input.targetId
          ? await currentRoleServiceId(q, input.targetType, input.targetId, input.role, Boolean(input.profileTarget))
          : null;
      }
      return {
        isConnector: true,
        outcome: 'needs_approval',
        service,
        role: input.role,
        beforeServiceId: beforeServiceId ?? null,
      };
    }

    if (wouldBasis === 'admin' && input.auditActor) {
      await auditService.record(
        {
          action: 'task.connector_selection.admin_named',
          actor: input.auditActor,
          resourceType: input.targetType,
          ...(input.targetId ? { resourceId: input.targetId } : {}),
          metadata: { role: input.role, serviceId: service.id },
        },
        q as any,
      );
    }

    return {
      isConnector: true,
      outcome: 'allowed',
      service,
      basis: wouldBasis,
      wouldBeRefused: false,
      wouldBeReason: null,
      namedByPrincipalId: input.actor?.principalId ?? null,
      approvalId: wouldBasis === 'approved' ? (input.approvalId ?? null) : null,
    };
  }

  async writeNaming(
    q: Queryable,
    entry: {
      targetType: NamingTargetType;
      targetId: string;
      role: NamingRole;
      serviceId: string;
      namedByPrincipalId: string | null;
      basis: RoleNamingBasis;
      approvalId?: string | null;
    },
  ): Promise<void> {
    await q.query(
      `INSERT INTO task_role_namings (
         target_type, target_id, role, service_id, named_by_principal_id, basis, approval_id, named_at
       ) VALUES ($1, $2::uuid, $3, $4::uuid, $5::uuid, $6, $7::uuid, NOW())
       ON CONFLICT (target_type, target_id, role) DO UPDATE SET
         service_id = EXCLUDED.service_id,
         named_by_principal_id = EXCLUDED.named_by_principal_id,
         basis = EXCLUDED.basis,
         approval_id = EXCLUDED.approval_id,
         named_at = NOW()`,
      [
        entry.targetType,
        entry.targetId,
        entry.role,
        entry.serviceId,
        entry.namedByPrincipalId,
        entry.basis,
        entry.approvalId ?? null,
      ],
    );
  }

  async clearNaming(q: Queryable, targetType: NamingTargetType, targetId: string, role: NamingRole): Promise<void> {
    await q.query(
      `DELETE FROM task_role_namings WHERE target_type = $1 AND target_id = $2::uuid AND role = $3`,
      [targetType, targetId, role],
    );
  }

  async copyInheritedNaming(
    q: Queryable,
    input: {
      taskId: string;
      role: NamingRole;
      sourceType: 'project' | 'phase';
      sourceId: string;
      serviceId: string;
    },
  ): Promise<void> {
    const src = await q.query(
      `SELECT service_id::text AS service_id, named_by_principal_id::text AS named_by_principal_id,
              basis, approval_id::text AS approval_id
         FROM task_role_namings
        WHERE target_type = $1 AND target_id = $2::uuid AND role = $3`,
      [input.sourceType, input.sourceId, input.role],
    );
    const row = src.rows[0];
    if (row && lower(String(row.service_id)) === lower(input.serviceId)) {
      await this.writeNaming(q, {
        targetType: 'task',
        targetId: input.taskId,
        role: input.role,
        serviceId: input.serviceId,
        namedByPrincipalId: row.named_by_principal_id ? String(row.named_by_principal_id) : null,
        basis: row.basis as RoleNamingBasis,
        approvalId: row.approval_id ? String(row.approval_id) : null,
      });
    } else {
      const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
      await this.writeNaming(q, {
        targetType: 'task',
        targetId: input.taskId,
        role: input.role,
        serviceId: input.serviceId,
        namedByPrincipalId: null,
        basis: enforced ? 'shared' : 'legacy',
        approvalId: null,
      });
    }
  }

  /**
   * Item 7: any later naming of the same (targetType, targetId, role) supersedes
   * existing pending `task.connector_selection` proposals and withdraws them.
   */
  async supersedePendingProposals(
    q: Queryable,
    input: { targetType: NamingTargetType; targetId: string; role: NamingRole; actor?: AuditActor; exceptApprovalId?: string | null },
  ): Promise<void> {
    const exceptId = input.exceptApprovalId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.exceptApprovalId) ? input.exceptApprovalId : null;
    const pending = await q.query(
      `SELECT id::text AS id, requester_principal_id::text AS requester_principal_id
         FROM approvals
        WHERE kind = 'change'
          AND target_type = 'task.connector_selection'
          AND status = 'pending'
          AND change_spec->'requested'->>'targetType' = $1
          AND lower(COALESCE(change_spec->'requested'->>'targetId', '')) = lower($2)
          AND change_spec->'requested'->>'role' = $3
          AND ($4::uuid IS NULL OR id <> $4::uuid)
        FOR UPDATE`,
      [input.targetType, input.targetId, input.role, exceptId],
    );
    if (pending.rows.length === 0) return;
    const actor = input.actor ?? { handle: 'system', authMethod: 'system' };
    for (const row of pending.rows) {
      const approvalId = String(row.id);
      await q.query(
        `UPDATE approvals SET status = 'lapsed', lapse_reason = 'SUPERSEDED', updated_at = NOW()
          WHERE id = $1 AND status = 'pending'`,
        [approvalId],
      );
      await q.query(
        `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
         VALUES ($1, 'approval.lapsed', $2, $3, $4::jsonb)`,
        [
          approvalId,
          actor.principalId ?? null,
          actor.handle,
          JSON.stringify({ reason: 'SUPERSEDED', actorAuthMethod: actor.authMethod, kind: 'change', targetType: input.targetType, targetId: input.targetId, role: input.role }),
        ],
      );
      await auditService.record(
        {
          action: 'approval.lapse',
          actor,
          resourceType: 'approval',
          resourceId: approvalId,
          metadata: { reason: 'SUPERSEDED', kind: 'change' },
        },
        q as any,
      );
    }
    emitDecisionWakeSignal();
  }

  /**
   * File a pending `task.connector_selection` proposal on an `on_approval` naming path
   * (§3(c) lifecycle items 1–5 & 7). Uses direct approvals insert inside `q` so creating a
   * Task (201 + pendingApprovals) and filing the proposal stay atomic in one transaction.
   */
  async fileSelectionProposalInTx(
    q: Queryable,
    input: {
      targetType: NamingTargetType;
      targetId: string;
      role: NamingRole;
      serviceId: string;
      beforeServiceId: string | null;
      requesterPrincipalId: string;
      requestingCredentialId?: string | null;
      authMethod?: string | null;
      sessionId?: string | null;
      reason?: string;
      profileTarget?: boolean;
      profile?: Record<string, unknown> | null;
      actor: AuditActor;
    },
  ): Promise<string> {
    const ownsTx = q === pool;
    const tx: Queryable = ownsTx ? await pool.connect() : q;
    if (ownsTx) await (tx as PoolClient).query('BEGIN');
    try {
      const profileTarget = Boolean(input.profileTarget);
      const profileUnitRef = input.profile && typeof input.profile.unitRef === 'string' ? input.profile.unitRef : '';
      const profileUnitInputsJson = JSON.stringify(
        input.profile?.unitInputs && typeof input.profile.unitInputs === 'object' ? input.profile.unitInputs : {},
      );
      const existing = await tx.query(
        `SELECT id::text AS id
           FROM approvals
          WHERE kind = 'change'
            AND target_type = 'task.connector_selection'
            AND status = 'pending'
            AND change_spec->'requested'->>'targetType' = $1
            AND lower(COALESCE(change_spec->'requested'->>'targetId', '')) = lower($2)
            AND change_spec->'requested'->>'role' = $3
            AND lower(COALESCE(change_spec->'requested'->>'serviceId', '')) = lower($4)
            AND COALESCE((change_spec->'requested'->>'profileTarget')::boolean, FALSE) = $5::boolean
            AND COALESCE(change_spec->'requested'->'profile'->>'unitRef', '') = $6
            AND COALESCE(change_spec->'requested'->'profile'->'unitInputs', '{}'::jsonb) = $7::jsonb
          ORDER BY requested_at DESC
          LIMIT 1
          FOR UPDATE`,
        [input.targetType, input.targetId, input.role, input.serviceId, profileTarget, profileUnitRef, profileUnitInputsJson],
      );
      if (existing.rows[0]?.id) {
        if (ownsTx) await (tx as PoolClient).query('COMMIT');
        return String(existing.rows[0].id);
      }
      await this.supersedePendingProposals(tx, {
        targetType: input.targetType,
        targetId: input.targetId,
        role: input.role,
        actor: input.actor,
      });
      const reason = (input.reason && input.reason.trim().length >= 20)
        ? input.reason.trim().slice(0, 2000)
        : `Request owner approval to select Connector ${input.serviceId} as ${input.role} on ${input.targetType} ${input.targetId}`;
      const changeSpec = {
        type: 'task.connector_selection',
        before: {
          targetType: input.targetType,
          targetId: input.targetId,
          role: input.role,
          serviceId: input.beforeServiceId ?? null,
        },
        requested: {
          targetType: input.targetType,
          targetId: input.targetId,
          role: input.role,
          serviceId: input.serviceId,
          ...(profileTarget ? { profileTarget: true } : {}),
          ...(input.profile ? { profile: input.profile } : {}),
          ...(input.targetType === 'task' ? { consentDigests: null } : {}),
          reason,
        },
        subject: profileUnitRef
          ? `${input.targetType} ${input.targetId} ${input.role} Connector selection (unit: ${profileUnitRef})`
          : `${input.targetType} ${input.targetId} ${input.role} Connector selection`,
      };
      const isBearer = !isStoredLoginSessionKind(input.authMethod ?? undefined) && Boolean(input.requestingCredentialId);
      const sessionEvidence = isBearer
        ? null
        : JSON.stringify({
            authMethod: input.authMethod ?? 'session',
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          });
      const reqCredId = isBearer ? input.requestingCredentialId : null;
      if (!reqCredId && !sessionEvidence) {
        throw new RequestFaultError(403, 'PRINCIPAL_REQUIRED', 'Filing a Connector selection proposal requires credential or session evidence');
      }

      const svc = await resolveConnectorService(tx, { serviceId: input.serviceId });
      const requesterRoot = await resolvePrincipalRoot(tx, input.requesterPrincipalId);
      const requesterAccountId = requesterRoot?.rootId ?? input.requesterPrincipalId;
      const ownerIds = svc?.ownerRootKind === 'human' && svc.ownerRootId ? [lower(svc.ownerRootId)] : [];
      const objectId = `${input.targetType}:${lower(input.targetId)}:${input.role}:${lower(input.serviceId)}`;

      const res = await tx.query(
        `INSERT INTO approvals
           (kind, status, requester_principal_id, requesting_credential_id, session_evidence,
            requested_scopes, requested_rules, reason, pending_expires_at,
            target_type, target_id, change_spec, related_task_id, related_phase_id)
         VALUES ('change', 'pending', $1::uuid, $2::uuid, $3::jsonb,
                 '[]'::jsonb, '[]'::jsonb, $4, NOW() + INTERVAL '7 days',
                 'task.connector_selection', $5, $6::jsonb, $7::uuid, $8::uuid)
         RETURNING id::text AS id`,
        [
          input.requesterPrincipalId,
          reqCredId,
          sessionEvidence,
          reason,
          input.serviceId,
          JSON.stringify(changeSpec),
          input.targetType === 'task' ? input.targetId : null,
          input.targetType === 'phase' ? input.targetId : null,
        ],
      );
      const approvalId = String(res.rows[0].id);
      await tx.query(
        `INSERT INTO approval_change_objects
           (approval_id, ordinal, target_type, object_id, owner_ids, grantee_type, grantee_principal_id, requester_account_id)
         VALUES ($1::uuid, 0, 'task.connector_selection', $2, $3::uuid[], NULL, NULL, $4::uuid)`,
        [approvalId, objectId, ownerIds, requesterAccountId],
      );
      await tx.query(
        `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
         VALUES ($1, 'approval.requested', $2, $3, $4::jsonb)`,
        [
          approvalId,
          input.actor.principalId ?? null,
          input.actor.handle,
          JSON.stringify({ kind: 'change', targetType: 'task.connector_selection', targetId: input.serviceId, actorAuthMethod: input.actor.authMethod }),
        ],
      );
      await auditService.record(
        {
          action: 'approval.change.request',
          actor: input.actor,
          resourceType: 'approval',
          resourceId: approvalId,
          metadata: {
            targetType: 'task.connector_selection',
            serviceId: input.serviceId,
            objectType: input.targetType,
            objectId: input.targetId,
            role: input.role,
          },
        },
        tx as any,
      );
      if (ownsTx) await (tx as PoolClient).query('COMMIT');
      emitDecisionWakeSignal();
      return approvalId;
    } catch (e) {
      if (ownsTx) await (tx as PoolClient).query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      if (ownsTx) (tx as PoolClient).release();
    }
  }

  async isNamingRowValid(
    q: Queryable,
    naming: {
      service_id: string;
      named_by_principal_id: string | null;
      basis: RoleNamingBasis;
      approval_id: string | null;
    },
    enforced: boolean,
  ): Promise<boolean> {
    if (!enforced) return true;
    if (naming.basis === 'legacy') return false;
    const svc = await resolveConnectorService(q, { serviceId: naming.service_id });
    if (!svc) return false;
    if (naming.basis === 'shared') {
      return svc.selectability === 'shared';
    }
    if (naming.basis === 'owner') {
      if (!naming.named_by_principal_id || svc.ownerRootKind !== 'human' || !svc.ownerRootId) return false;
      const namerRoot = await resolvePrincipalRoot(q, naming.named_by_principal_id);
      return Boolean(namerRoot && namerRoot.rootKind === 'human' && namerRoot.rootId === svc.ownerRootId);
    }
    if (naming.basis === 'approved') {
      if (!naming.approval_id) return false;
      const ap = await q.query(
        `SELECT 1 FROM approvals
          WHERE id = $1::uuid
            AND target_type = 'task.connector_selection'
            AND status = 'approved'
            AND reverted_at IS NULL`,
        [naming.approval_id],
      );
      return ap.rows.length > 0;
    }
    if (naming.basis === 'admin') {
      return svc.ownerRootKind !== 'human';
    }
    return false;
  }

  async invalidRolesForTask(
    q: Queryable,
    taskId: string,
    roles?: readonly NamingRole[],
  ): Promise<Array<{ role: NamingRole; serviceId: string }>> {
    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    if (!enforced) return [];

    const taskRes = await q.query(
      `SELECT t.execution_service_id::text AS execution_service_id,
              t.shepherd_principal_id::text AS shepherd_principal_id,
              t.verifier_principal_id::text AS verifier_principal_id,
              s_impl.id::text AS impl_svc,
              s_shep.id::text AS shep_svc,
              s_ver.id::text AS ver_svc
         FROM tasks t
         LEFT JOIN services s_impl ON s_impl.id = t.execution_service_id AND s_impl.kind IN ('connector', 'gateway')
         LEFT JOIN services s_shep ON s_shep.principal_id = t.shepherd_principal_id AND s_shep.kind IN ('connector', 'gateway')
         LEFT JOIN services s_ver ON s_ver.principal_id = t.verifier_principal_id AND s_ver.kind IN ('connector', 'gateway')
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const t = taskRes.rows[0];
    if (!t) return [];

    const profRes = await q.query(
      `SELECT trp.role, trp.service_id::text AS service_id
         FROM task_role_profiles trp
         JOIN services s ON s.id = trp.service_id AND s.kind IN ('connector', 'gateway')
        WHERE trp.task_id = $1::uuid`,
      [taskId],
    );
    const profByRole = new Map<string, string>();
    for (const r of profRes.rows) {
      if (r.service_id) profByRole.set(String(r.role), String(r.service_id));
    }

    const namingRes = await q.query(
      `SELECT role, service_id::text AS service_id, named_by_principal_id::text AS named_by_principal_id,
              basis, approval_id::text AS approval_id
         FROM task_role_namings
        WHERE target_type = 'task' AND target_id = $1::uuid`,
      [taskId],
    );
    const namingByRole = new Map<string, any>();
    for (const n of namingRes.rows) namingByRole.set(String(n.role), n);

    const roleSvc: Record<NamingRole, string | null> = {
      implementer: (t.impl_svc as string | null) ?? profByRole.get('implementer') ?? null,
      shepherd: (t.shep_svc as string | null) ?? profByRole.get('shepherd') ?? null,
      verifier: (t.ver_svc as string | null) ?? profByRole.get('verifier') ?? null,
    };

    const checkList: readonly NamingRole[] = roles ?? ['implementer', 'shepherd', 'verifier'];
    const invalid: Array<{ role: NamingRole; serviceId: string }> = [];
    for (const role of checkList) {
      const sid = roleSvc[role];
      if (!sid) continue;
      const naming = namingByRole.get(role);
      if (!naming || lower(String(naming.service_id)) !== lower(sid)) {
        invalid.push({ role, serviceId: sid });
        continue;
      }
      const valid = await this.isNamingRowValid(q, naming, true);
      if (!valid) {
        invalid.push({ role, serviceId: sid });
      }
    }
    return invalid;
  }

  /**
   * Re-check at arm, claim, and Agent mint (§3(c), T9). Throws 409 `CONNECTOR_SELECTION_INVALID`
   * naming `role` and adding `serviceId` ONLY when `actor` may read the Connector (concealment B2).
   */
  async assertTaskSelectionsValid(
    q: Queryable,
    taskId: string,
    roles: readonly NamingRole[],
    actor: AuthorizationActor | null,
  ): Promise<void> {
    const invalid = await this.invalidRolesForTask(q, taskId, roles);
    if (invalid.length === 0) return;
    const first = invalid[0];
    const readable = actor ? await canReadConnectorService(q, actor, first.serviceId) : false;
    throw new ConnectorSelectionInvalidError(first.role, readable ? first.serviceId : null);
  }

  /**
   * Before every wake (§3(c), T9): if the role's Connector naming is invalid, suppress the wake
   * and notify the Shepherd (or effective owner / Project Q6 B fallback).
   */
  async suppressWakeIfSelectionInvalid(
    q: Queryable,
    taskId: string,
    role: NamingRole,
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
  ): Promise<boolean> {
    const invalid = await this.invalidRolesForTask(q, taskId, [role]);
    if (invalid.length === 0) return false;
    const first = invalid[0];
    await this.emitSelectionInvalidNotice(q, taskId, first.role, first.serviceId, actor);
    return true;
  }

  async onSelectionProposalExpired(
    q: Queryable,
    approval: { id: string; requester_principal_id: string; change_spec?: unknown; target_id?: unknown },
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
  ): Promise<void> {
    let spec: Record<string, any> = {};
    if (typeof approval.change_spec === 'string') {
      try { spec = JSON.parse(approval.change_spec); } catch { spec = {}; }
    } else if (approval.change_spec && typeof approval.change_spec === 'object') {
      spec = approval.change_spec as Record<string, any>;
    }
    const reqSpec = spec?.requested ?? {};
    const targetType = typeof reqSpec.targetType === 'string' ? reqSpec.targetType : null;
    const targetId = typeof reqSpec.targetId === 'string' ? reqSpec.targetId : null;
    const role = typeof reqSpec.role === 'string' ? reqSpec.role : null;
    const serviceId = typeof reqSpec.serviceId === 'string' ? reqSpec.serviceId : (approval.target_id ? String(approval.target_id) : null);
    if (targetType === 'task' && targetId) {
      await q.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, author_principal_id, metadata, server_written)
         VALUES ($1::uuid, 'system', 'connector.selection.expired', $2, $3::uuid, $4::jsonb, TRUE)`,
        [
          targetId,
          `Connector selection proposal for ${role ?? 'role'} expired before decision.`,
          approval.requester_principal_id,
          JSON.stringify({ approvalId: approval.id, role, serviceId, targetType, targetId, notifyPrincipalId: approval.requester_principal_id }),
        ],
      ).catch(() => undefined);
    }
    await auditService.record(
      {
        action: 'task.connector_selection.expired',
        actor,
        resourceType: targetType === 'task' || targetType === 'project' || targetType === 'phase' ? targetType : 'approval',
        resourceId: targetId ?? approval.id,
        metadata: {
          approvalId: approval.id,
          requesterPrincipalId: approval.requester_principal_id,
          role,
          serviceId,
        },
      },
      q as any,
    );
  }

  async emitSelectionInvalidNotice(
    q: Queryable,
    taskId: string,
    role: NamingRole,
    serviceId: string,
    actor: AuditActor = { handle: 'system', authMethod: 'system' },
  ): Promise<void> {
    const taskRes = await q.query(
      `SELECT t.project_id::text AS project_id,
              t.owner_principal_id::text AS claimant_id,
              COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS effective_owner_id,
              t.shepherd_principal_id::text AS shepherd_id
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1::uuid`,
      [taskId],
    );
    const t = taskRes.rows[0];
    const recipient = t?.shepherd_id ? String(t.shepherd_id) : (t?.effective_owner_id ? String(t.effective_owner_id) : null);
    await auditService.record(
      {
        action: 'task.connector_selection.invalid',
        actor,
        resourceType: 'task',
        resourceId: taskId,
        metadata: { role, serviceId, notifyPrincipalId: recipient },
      },
      q as any,
    ).catch(() => undefined);
    await feedEventService.emit(q as any, {
      name: 'task.updated',
      objectType: 'task',
      objectId: taskId,
      actorPrincipalId: actor.principalId ?? null,
      actorHandle: actor.handle,
      projectId: t?.project_id ?? null,
      ownerPrincipalId: recipient,
      payload: { fields: ['roleNamings'], selectionInvalid: { role } },
    }).catch(() => undefined);
  }

  async revokeApprovedSelection(
    q: Queryable,
    input: {
      approvalId: string;
      actorPrincipalId: string;
      actor: AuthorizationActor | null;
      auditActor: AuditActor;
      authMethod?: string | null;
      scopes?: readonly string[] | null;
      sessionRole?: string | null;
      stepUpToken: unknown;
    },
  ): Promise<{ id: string; targetType: NamingTargetType | null; targetId: string | null; role: NamingRole | null; serviceId: string }> {
    const locked = await q.query(`SELECT * FROM approvals WHERE id = $1::uuid FOR UPDATE`, [input.approvalId]);
    const row = locked.rows[0];
    if (!row || row.target_type !== 'task.connector_selection') {
      throw new RequestFaultError(404, 'APPROVAL_NOT_FOUND', 'No such approval');
    }
    let spec: Record<string, any> = {};
    if (typeof row.change_spec === 'string') {
      try { spec = JSON.parse(row.change_spec); } catch { spec = {}; }
    } else if (row.change_spec && typeof row.change_spec === 'object') {
      spec = row.change_spec as Record<string, any>;
    }
    const reqSpec = spec?.requested ?? {};
    const serviceIdRaw = typeof reqSpec.serviceId === 'string' && reqSpec.serviceId.trim()
      ? reqSpec.serviceId.trim()
      : String(row.target_id ?? '');
    const svc = await resolveConnectorService(q, { serviceId: serviceIdRaw });
    const isPersonOwned = Boolean(svc && svc.ownerRootKind === 'human' && svc.ownerRootId !== null);
    const callerRoot = await resolvePrincipalRoot(q, input.actorPrincipalId);
    const isOwner = Boolean(isPersonOwned && callerRoot?.rootKind === 'human' && callerRoot.rootId === svc!.ownerRootId);
    const isAdminForNonPerson = Boolean(
      !isPersonOwned && isPlatformAdminSession({
        actor: input.actor,
        authMethod: input.authMethod,
        scopes: input.scopes,
        sessionRole: input.sessionRole,
      }),
    );
    if (!svc || (!isOwner && !isAdminForNonPerson)) {
      const readable = svc && input.actor ? await canReadConnectorService(q, input.actor, svc.id) : false;
      if (!readable) throw new RequestFaultError(404, 'APPROVAL_NOT_FOUND', 'No such approval');
      throw new RequestFaultError(403, 'CONNECTOR_SELECTION_REVOKE_FORBIDDEN', 'Only the Connector owner (or administrator for a non-person Connector) may revoke this selection');
    }
    if (row.status !== 'approved' || row.reverted_at !== null) {
      throw new RequestFaultError(409, 'APPROVAL_NOT_REVOCABLE', 'Only an active approved Connector selection can be revoked');
    }
    const { stepUpService } = require('./StepUpService') as typeof import('./StepUpService');
    const { stepUpRequiredError } = require('./StepUpService') as typeof import('./StepUpService');
    if (typeof input.stepUpToken !== 'string' || input.stepUpToken.length === 0) {
      throw stepUpRequiredError(
        input.actorPrincipalId,
        'task.connector_selection.revoke',
        String(row.id).toLowerCase(),
        'Revoking a Connector selection requires a fresh single-use step-up token bound to (task.connector_selection.revoke, approvalId)',
      );
    }
    await stepUpService.consume(q as any, {
      token: input.stepUpToken,
      principalId: input.actorPrincipalId,
      action: 'task.connector_selection.revoke',
      targetId: String(row.id).toLowerCase(),
      authMethod: input.authMethod ?? undefined,
    });
    await q.query(`UPDATE approvals SET reverted_at = NOW(), updated_at = NOW() WHERE id = $1::uuid`, [row.id]);
    await q.query(
      `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
       VALUES ($1, 'approval.revoked', $2, $3, $4::jsonb)`,
      [
        row.id,
        input.auditActor.principalId ?? null,
        input.auditActor.handle,
        JSON.stringify({ targetType: 'task.connector_selection', serviceId: svc.id, actorAuthMethod: input.auditActor.authMethod }),
      ],
    );
    const targetType = typeof reqSpec.targetType === 'string' ? (reqSpec.targetType as NamingTargetType) : null;
    const targetId = typeof reqSpec.targetId === 'string' ? String(reqSpec.targetId) : null;
    const role = typeof reqSpec.role === 'string' ? (reqSpec.role as NamingRole) : null;
    await auditService.record(
      {
        action: 'task.connector_selection.revoke',
        actor: input.auditActor,
        resourceType: 'approval',
        resourceId: String(row.id),
        metadata: { targetType, targetId, role, serviceId: svc.id },
      },
      q as any,
    );
    if (targetType === 'task' && targetId && role) {
      await this.emitSelectionInvalidNotice(q, targetId, role, svc.id, input.auditActor);
    }
    emitDecisionWakeSignal();
    return { id: String(row.id), targetType, targetId, role, serviceId: svc.id };
  }

  async revokeAdminNaming(
    q: Queryable,
    input: {
      targetType: NamingTargetType;
      targetId: string;
      role: NamingRole;
      actor: AuditActor;
    },
  ): Promise<boolean> {
    const res = await q.query(
      `DELETE FROM task_role_namings
        WHERE target_type = $1 AND target_id = $2::uuid AND role = $3 AND basis = 'admin'
        RETURNING service_id::text AS service_id`,
      [input.targetType, input.targetId, input.role],
    );
    if (res.rows.length === 0) return false;
    const serviceId = String(res.rows[0].service_id);
    await auditService.record(
      {
        action: 'task.connector_selection.admin_revoked',
        actor: input.actor,
        resourceType: input.targetType,
        resourceId: input.targetId,
        metadata: { role: input.role, serviceId },
      },
      q as any,
    );
    if (input.targetType === 'task') {
      await this.emitSelectionInvalidNotice(q, input.targetId, input.role, serviceId, input.actor);
    }
    return true;
  }

  /**
   * Read projection on `GET /tasks/:id` (§6 "Naming record read", §3(c) "Concealment (B2)",
   * §7 / Amendment 1 hints while switch is OFF).
   */
  async readTaskRoleNamings(
    q: Queryable,
    taskId: string,
    viewer: AuthorizationActor | null,
    isOwnerOrAdmin = false,
  ): Promise<{
    roleNamings: Record<string, Record<string, unknown>>;
    pendingApprovals: Array<{ role: NamingRole; approvalId: string; serviceId?: string }>;
    invalidRoles: NamingRole[];
    wouldBeRefusedHints: Array<{ role: NamingRole; serviceId: string; reason: string; amendment1Note: string }>;
  }> {
    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);
    const rows = await q.query(
      `SELECT trn.role, trn.service_id::text AS service_id, trn.named_by_principal_id::text AS named_by_principal_id,
              trn.basis, trn.approval_id::text AS approval_id, trn.named_at,
              s.selectability, s.principal_id::text AS service_principal_id,
              s.automation_marked,
              sp.kind AS service_principal_kind,
              hp.kind AS service_owner_kind
         FROM task_role_namings trn
         JOIN services s ON s.id = trn.service_id
         LEFT JOIN principals sp ON sp.id = s.principal_id
         LEFT JOIN principals hp ON hp.id = CASE
           WHEN sp.parent_principal_id IS NOT NULL THEN sp.parent_principal_id
           WHEN sp.kind = 'human' THEN sp.id
           ELSE NULL
         END
        WHERE trn.target_type = 'task' AND trn.target_id = $1::uuid`,
      [taskId],
    );

    const canReadPrincipals = Boolean(viewer && scopesSatisfy(viewer.scopes, 'principals:read'));
    const readableIds = new Set<string>();
    const namerIds = rows.rows.map((r: any) => r.named_by_principal_id).filter(Boolean).map(String);
    const handleById = new Map<string, string>();
    if (namerIds.length > 0 && canReadPrincipals) {
      const params: unknown[] = [];
      const conds = directoryConditions(false, undefined, { principalIds: namerIds }, params);
      const pRes = await q.query(`SELECT id::text AS id, handle FROM principals WHERE ${conds.join(' AND ')}`, params);
      for (const p of pRes.rows) {
        readableIds.add(lower(String(p.id)));
        handleById.set(lower(String(p.id)), String(p.handle));
      }
    }

    const roleNamings: Record<string, Record<string, unknown>> = {};
    const wouldBeRefusedHints: Array<{ role: NamingRole; serviceId: string; reason: string; amendment1Note: string }> = [];

    for (const r of rows.rows) {
      const role = String(r.role) as NamingRole;
      const serviceId = lower(String(r.service_id));
      const serviceReadable = viewer ? await canReadConnectorService(q, viewer, serviceId) : false;
      const namerId = r.named_by_principal_id ? lower(String(r.named_by_principal_id)) : null;
      const canSeeNamer = Boolean(namerId && ((viewer?.principalId && lower(viewer.principalId) === namerId) || readableIds.has(namerId)));
      let namedByHandle: string | null = null;
      if (canSeeNamer && namerId) {
        namedByHandle = handleById.get(namerId) ?? (viewer?.principalId && lower(viewer.principalId) === namerId ? viewer.handle : null);
      }
      const svcOwnerKind = r.service_owner_kind
        ? String(r.service_owner_kind)
        : (r.service_principal_kind ? String(r.service_principal_kind) : null);
      const automationMarked = serviceReadable
        && (Boolean(r.automation_marked) || (svcOwnerKind !== null && svcOwnerKind !== 'human'));
      roleNamings[role] = {
        role,
        basis: String(r.basis),
        namedAt: new Date(r.named_at).toISOString(),
        ...(serviceReadable ? { serviceId, automationMarked } : {}),
        ...(automationMarked ? { automationLabel: 'Automation Connector' } : {}),
        ...(namedByHandle ? { namedByHandle } : {}),
      };

      if (!enforced && isOwnerOrAdmin) {
        const probeBasis = (r.basis === 'legacy' ? 'owner' : r.basis) as RoleNamingBasis;
        const validIfOn = await this.isNamingRowValid(
          q,
          { service_id: serviceId, named_by_principal_id: namerId, basis: probeBasis, approval_id: r.approval_id ? String(r.approval_id) : null },
          true,
        );
        const sharedIfOn = String(r.selectability) === 'shared';
        if (!validIfOn && !sharedIfOn) {
          wouldBeRefusedHints.push({
            role,
            serviceId,
            reason: r.selectability === 'on_approval' ? 'would require owner approval once enforced' : 'would be refused once enforced (personal Connector)',
            amendment1Note: 'Existing Connector namings on open Tasks and in defaults will be cleared before enforcement turns on.',
          });
        }
      }
    }

    const pendingRes = await q.query(
      `SELECT id::text AS id, change_spec->'requested'->>'role' AS role,
              change_spec->'requested'->>'serviceId' AS service_id
         FROM approvals
        WHERE kind = 'change'
          AND target_type = 'task.connector_selection'
          AND status = 'pending'
          AND change_spec->'requested'->>'targetType' = 'task'
          AND lower(COALESCE(change_spec->'requested'->>'targetId', '')) = lower($1)`,
      [taskId],
    );
    const pendingApprovals: Array<{ role: NamingRole; approvalId: string; serviceId?: string }> = [];
    for (const p of pendingRes.rows) {
      const sid = String(p.service_id ?? '');
      const serviceReadable = sid && viewer ? await canReadConnectorService(q, viewer, sid) : false;
      if (!serviceReadable) continue; // §3(c) L391: pending answer shown ONLY to callers who can read the Connector
      pendingApprovals.push({
        role: String(p.role) as NamingRole,
        approvalId: String(p.id),
        serviceId: sid,
      });
    }

    const invalid = await this.invalidRolesForTask(q, taskId);
    return {
      roleNamings,
      pendingApprovals,
      invalidRoles: invalid.map((item) => item.role),
      wouldBeRefusedHints,
    };
  }
}

export const connectorSelectabilityService = new ConnectorSelectabilityService();
