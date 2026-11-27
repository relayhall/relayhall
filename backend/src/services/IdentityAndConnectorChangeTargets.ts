/**
 * IdentityAndConnectorChangeTargets.ts — Tranche 3a (F2-MAIN T3a, owner ruling E721, section 7 row T3a)
 * change targets for Identity and Connector registry/holds:
 *   1. `identity.home_group`           (PR8; `PUT /principals/:id/home-group`)
 *   2. `identity.main_appointment`     (PR9; `POST /principals/:id/owner-control`, appoint only)
 *   3. `connector.register`            (SV1, SV2; `POST /services`, carries `*:admin` cap)
 *   4. `connector.hold_enrolment`      (CH1, CH2; `POST /connector-holds/enrolment(/leave)`)
 *   5. `connector.hold`                (CH3, CH4, CH5; `POST /connector-holds/(batch-set|batch-clear|:id/release)`)
 */

import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import { homeGroupService, HomeGroupError } from './HomeGroupService';
import {
  serviceRegistry,
  ServiceRegistryError,
  RUNTIME_MODES,
  TELEMETRY_TIERS,
} from './ServiceRegistry';
type ServiceRuntimeMode = (typeof RUNTIME_MODES)[number];
type ServiceTelemetryTier = (typeof TELEMETRY_TIERS)[number];
import { principalService } from './PrincipalService';
import { authorityEditExecutor, MainAppointmentError } from './AuthorityEditExecutor';
import {
  ownConnectorsService,
  canonicalizeObjectCapInput,
  assertAccountReadsReferencedObjects,
  ConnectorObjectCapError,
} from './OwnConnectorsService';
import { parseOwnExpression } from './DelegationService';
import { assertConnectorCredentialScopes, ConnectorCredentialIssueError } from './ConnectorCredentialIssuance';
import { ConnectorHoldError } from './ConnectorHoldService';
import { connectorHoldEnrolmentService } from './ConnectorHoldEnrolmentService';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { scopesForRole } from '../utils/identityScopes';
import { scopesSatisfy } from '../utils/scopeMap';
import { validateDescriptor } from '../utils/serviceDescriptor';
import { isAcceptedOperation } from '../utils/changeTargetOperations';

export const IDENTITY_HOME_GROUP_TARGET = 'identity.home_group' as const;
export const IDENTITY_MAIN_APPOINTMENT_TARGET = 'identity.main_appointment' as const;
export const CONNECTOR_OBJECT_CAP_TARGET = 'connector.object_cap' as const;
export const CONNECTOR_REGISTER_TARGET = 'connector.register' as const;
export const CONNECTOR_HOLD_ENROLMENT_TARGET = 'connector.hold_enrolment' as const;
export const CONNECTOR_HOLD_TARGET = 'connector.hold' as const;

export const IDENTITY_HOME_GROUP_FIELDS = ['groupId'] as const;
export const IDENTITY_MAIN_APPOINTMENT_FIELDS = ['enabled', 'reason'] as const;
export const CONNECTOR_OBJECT_CAP_FIELDS = ['objects', 'reason'] as const;
export const CONNECTOR_REGISTER_FIELDS = [
  'slug',
  'name',
  'description',
  'kind',
  'runtimeMode',
  'telemetryTier',
  'ownerAccountId',
  'issueCredential',
  'descriptor',
] as const;
export const CONNECTOR_HOLD_ENROLMENT_FIELDS = ['operation', 'accountId'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const CONNECTOR_HOLD_ENROLMENT_OPERATIONS = ['enrol', 'leave'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const CONNECTOR_HOLD_OPERATIONS = ['set', 'clear', 'release'] as const;
export const CONNECTOR_HOLD_FIELDS = [
  'operation',
  'connectorIds',
  'reasonCode',
  'reasonText',
  'expiresAt',
  'agentsOnly',
  'newCrossing',
  'reason',
  'extraShare',
  'extraAmount',
  'durationHours',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-_]{1,62}$/;
const HOLD_REASON_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VALID_RUNTIME_MODES: readonly ServiceRuntimeMode[] = RUNTIME_MODES;
const VALID_TELEMETRY_TIERS: readonly ServiceTelemetryTier[] = TELEMETRY_TIERS;
const VALID_TRANSPORTS = ['any', 'mcp', 'api'] as const;
const MAX_RELEASE_HOURS = 168;
const DEFAULT_RELEASE_HOURS = 24;
const HOLDS_WRITE_SCOPE = 'holds:write';

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function lower(value: string): string {
  return value.toLowerCase();
}

function refuse(
  status: number,
  code: string,
  message: string,
  subject: Subject,
  clause: string,
  rule: string,
  extra: Record<string, unknown> = {},
): ApprovalError {
  return new ApprovalError(status, code, message, {
    kind: 'change',
    clause: `section ${clause}`,
    subject,
    rule,
    ...extra,
  });
}

function onlyKeys(
  obj: Record<string, unknown>,
  targetType: string,
  allowed: readonly string[],
  subject: Subject = 'requester',
): void {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw refuse(
      422,
      'INVALID_CHANGE_BODY',
      `${targetType} requires a JSON object in change`,
      subject,
      '3.7',
      `${targetType} admits ${allowed.join(', ')}`,
    );
  }
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(
      422,
      'UNKNOWN_FIELD',
      `unknown field on ${targetType}: ${extra.join(', ')}`,
      subject,
      '3.7',
      `${targetType} admits only ${allowed.join(', ')}`,
      { fields: extra },
    );
  }
}

function buildDecisionLedger(row: any, input: any): Record<string, unknown> {
  return {
    approvalId: String(row.id),
    kind: 'change',
    targetType: String(row.target_type),
    targetId: String(row.target_id),
    deciderStanding: input.deciderStanding,
    stepUp: input.stepUp,
    evidence: input.evidence,
  };
}

function extractStepUp(input: any): { tokenId: string; method: string } {
  return {
    tokenId: String(input.stepUp?.tokenId ?? input.evidence?.tokenId ?? ''),
    method: String(input.stepUp?.method ?? input.evidence?.method ?? 'password'),
  };
}

function parseSpecBefore(row: any): Record<string, any> {
  if (!row?.change_spec) return {};
  const spec = typeof row.change_spec === 'string' ? JSON.parse(row.change_spec) : row.change_spec;
  return (spec?.before ?? {}) as Record<string, any>;
}

function mapExecutorError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof HomeGroupError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message, e.field ? { field: e.field } : {});
  }
  if (e instanceof ConnectorHoldError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e instanceof ServiceRegistryError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message, e.field ? { field: e.field } : {});
  }
  if (e instanceof ConnectorCredentialIssueError) {
    throw refuse(e.status, e.code, e.message, 'requester', '3.7', e.message, e.detail ? { detail: e.detail } : {});
  }
  if (e && typeof e === 'object' && 'status' in e && 'code' in e) {
    const errObj = e as { status: number; code: string; message?: string };
    throw refuse(
      errObj.status,
      errObj.code,
      String(errObj.message ?? errObj.code),
      'target',
      '7.1',
      String(errObj.message ?? errObj.code),
    );
  }
  throw e;
}

async function loadChainRootAccount(accountId: string): Promise<{
  id: string;
  handle: string;
  kind: string;
  role: string | null;
  status: string;
  parentId: string | null;
  legacyIdentity: boolean;
  roleScopes: string[];
} | null> {
  if (!UUID_PATTERN.test(accountId)) return null;
  const q = await pool.query(
    `SELECT id::text AS id, handle, kind, role, status,
            parent_principal_id::text AS parent_id, legacy_identity
       FROM principals WHERE id = $1`,
    [accountId],
  );
  if (q.rows.length === 0) return null;
  const r = q.rows[0];
  const resolvedRole = resolveActorRole({
    handle: String(r.handle ?? ''),
    principalRole: r.role ?? null,
    sessionRole: null,
  });
  return {
    id: lower(String(r.id)),
    handle: String(r.handle),
    kind: String(r.kind),
    role: r.role ?? null,
    status: String(r.status),
    parentId: r.parent_id ? lower(String(r.parent_id)) : null,
    legacyIdentity: Boolean(r.legacy_identity),
    roleScopes: scopesForRole(resolvedRole) as string[],
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. identity.home_group (PR8; PUT /principals/:id/home-group)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveIdentityHomeGroupFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  const rawTargetId = String(input.targetId ?? '').trim();
  if (!rawTargetId || !UUID_PATTERN.test(rawTargetId)) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      'identity.home_group targetId must be an Account principal UUID',
      'requester',
      '3.7',
      'targetId is an Account principal UUID',
    );
  }
  const targetId = lower(rawTargetId);
  onlyKeys(change, IDENTITY_HOME_GROUP_TARGET, IDENTITY_HOME_GROUP_FIELDS);

  const isGroup = await pool.query('SELECT 1 FROM groups WHERE id = $1', [targetId]);
  if (isGroup.rows.length > 0) {
    throw refuse(
      422,
      'GROUP_NOT_A_PRINCIPAL',
      'A group is not a principal and never has a home group',
      'target',
      '3.7',
      'identity.home_group targets an Account principal, never a Group',
    );
  }

  const pq = await pool.query(
    `SELECT id::text AS id, handle, kind, status,
            parent_principal_id::text AS parent_id, legacy_identity
       FROM principals WHERE id = $1`,
    [targetId],
  );
  if (pq.rows.length === 0) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Account not found', 'target', '4.2', 'the target Account exists');
  }
  const p = pq.rows[0];

  const isAdminOrRoot = ctx.tier === 'root' || ctx.tier === 'administrator';
  if (!isAdminOrRoot && targetId !== lower(ctx.accountId)) {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user files identity.home_group for its own Account only',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  if (
    p.parent_id !== null ||
    Boolean(p.legacy_identity) ||
    p.kind === 'group' ||
    p.kind === 'agent' ||
    p.status !== 'active'
  ) {
    throw refuse(
      422,
      'HOME_GROUP_ACCOUNT_INACTIVE',
      'A home group can be set only for an active Account',
      'target',
      '3.7',
      'the target Account is an active non-legacy Account',
    );
  }

  const rawGroupId = change.groupId;
  if (rawGroupId === undefined || rawGroupId === null || rawGroupId === '') {
    throw refuse(
      422,
      'GROUP_ID_REQUIRED',
      'identity.home_group requires groupId',
      'requester',
      '3.7',
      'groupId is a featured Group UUID',
      { field: 'groupId' },
    );
  }
  if (typeof rawGroupId !== 'string' || !UUID_PATTERN.test(rawGroupId.trim())) {
    throw refuse(
      422,
      'INVALID_HOME_GROUP_VALUE',
      'groupId must be a full UUID',
      'requester',
      '3.7',
      'groupId is a featured Group UUID',
      { field: 'groupId' },
    );
  }
  const groupId = lower(rawGroupId.trim());

  const gq = await pool.query('SELECT id::text AS id, name, featured FROM groups WHERE id = $1', [groupId]);
  if (gq.rows.length === 0) {
    throw refuse(404, 'GROUP_NOT_FOUND', 'No such group', 'target', '4.2', 'the target Group exists', {
      field: 'groupId',
    });
  }
  const group = gq.rows[0];
  if (group.featured !== true) {
    throw refuse(
      422,
      'GROUP_NOT_FEATURED',
      'a home group is chosen from the FEATURED groups; this one is not featured',
      'target',
      '3.7',
      'the target Group is featured',
      { field: 'groupId' },
    );
  }

  const mq = await pool.query(
    'SELECT 1 FROM group_members WHERE group_id = $1 AND account_principal_id = $2',
    [groupId, targetId],
  );
  if (mq.rows.length === 0) {
    throw refuse(
      422,
      'NOT_A_GROUP_MEMBER',
      'a home group is one the Account belongs to; this Account is not a member of it',
      'target',
      '3.7',
      'the target Account is a member of the target Group',
      { field: 'groupId' },
    );
  }

  const cur = await pool.query(
    'SELECT group_id::text AS group_id, source FROM account_home_groups WHERE account_principal_id = $1',
    [targetId],
  );
  const currentGroupId = cur.rows[0]?.group_id ? lower(String(cur.rows[0].group_id)) : null;
  const currentSource = cur.rows[0]?.source ? String(cur.rows[0].source) : null;
  if (currentGroupId === groupId) {
    throw refuse(
      409,
      'ALREADY_HELD',
      'This Account already has that Group as its home group',
      'target',
      '4.2',
      'identity.home_group names a different Group',
    );
  }

  return {
    targetType: IDENTITY_HOME_GROUP_TARGET,
    targetId,
    targetObjects: null,
    grantee: null,
    before: {
      accountPrincipalId: targetId,
      handle: String(p.handle),
      groupId: currentGroupId,
      source: currentSource,
    },
    requested: {
      groupId,
      groupName: String(group.name),
    },
    objects: [{ objectId: `principal:${targetId}`, ownerIds: [targetId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [groupId] },
    lifetime: null,
    subject: `identity.home_group on ${p.handle}`,
  };
}

export async function identityHomeGroupStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const accountId = String(row.target_id);
  const groupId = String(requested.groupId);

  const gq = await client.query('SELECT id, featured FROM groups WHERE id = $1 FOR SHARE', [groupId]);
  if (gq.rows.length === 0 || gq.rows[0].featured !== true) {
    return 'the target Group is no longer an active featured group';
  }

  const pq = await client.query('SELECT id, status FROM principals WHERE id = $1 FOR SHARE', [accountId]);
  if (pq.rows.length === 0 || pq.rows[0].status !== 'active') {
    return 'the target Account is no longer active';
  }

  const cur = await client.query(
    'SELECT group_id::text AS group_id, source FROM account_home_groups WHERE account_principal_id = $1 FOR UPDATE',
    [accountId],
  );
  const liveGroupId = cur.rows[0]?.group_id ? lower(String(cur.rows[0].group_id)) : null;
  const liveSource = cur.rows[0]?.source ? String(cur.rows[0].source) : null;
  const expectedGroupId = before.groupId ? lower(String(before.groupId)) : null;
  const expectedSource = before.source ? String(before.source) : null;
  if (liveGroupId !== expectedGroupId || liveSource !== expectedSource) {
    return 'the Account home group pointer changed meanwhile';
  }

  const mq = await client.query(
    'SELECT 1 FROM group_members WHERE group_id = $1 AND account_principal_id = $2 FOR SHARE',
    [groupId, accountId],
  );
  if (mq.rows.length === 0) {
    return 'the target Account is no longer a member of the requested Group';
  }

  return null;
}

export async function applyIdentityHomeGroupTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const accountId = lower(String(row.target_id));
  const groupId = lower(String(approved.groupId));
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  try {
    const view = await homeGroupService.setOnClient(client, accountId, groupId, 'admin', actor, {
      stepUp,
      decisionLedger: ledger,
    });
    return {
      after: {
        accountPrincipalId: accountId,
        groupId: view.groupId,
        groupName: view.groupName,
        pointer: view.pointer,
      },
      effect: {
        homeGroup: view,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. identity.main_appointment (PR9; POST /principals/:id/owner-control)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveIdentityMainAppointmentFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  const rawTargetId = String(input.targetId ?? '').trim();
  if (!rawTargetId || !UUID_PATTERN.test(rawTargetId)) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      'identity.main_appointment targetId must be a Connector principal UUID',
      'requester',
      '3.7',
      'targetId is a Connector principal UUID',
    );
  }
  const targetId = lower(rawTargetId);
  onlyKeys(change, IDENTITY_MAIN_APPOINTMENT_TARGET, IDENTITY_MAIN_APPOINTMENT_FIELDS);

  const cq = await pool.query(
    `SELECT id::text AS id, handle, kind, status,
            parent_principal_id::text AS parent_id,
            owner_control_account_id::text AS owner_control_account_id,
            bound_task_id::text AS bound_task_id,
            legacy_identity
       FROM principals WHERE id = $1`,
    [targetId],
  );
  if (cq.rows.length === 0) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Connector principal not found', 'target', '4.2', 'the target Connector exists');
  }
  const connector = cq.rows[0];

  const isAdminOrRoot = ctx.tier === 'root' || ctx.tier === 'administrator';
  if (
    connector.kind === 'human' &&
    connector.parent_id === null &&
    lower(String(connector.id)) !== lower(ctx.accountId) &&
    !isAdminOrRoot
  ) {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user files identity.main_appointment for its own Account’s Connectors only',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  if (
    connector.kind !== 'service' ||
    connector.parent_id === null ||
    connector.bound_task_id !== null ||
    Boolean(connector.legacy_identity)
  ) {
    throw refuse(
      422,
      'OWN_CONNECTOR_REQUIRED',
      'identity.main_appointment targets a non-legacy, non-task-bound Connector (kind = service) parented under a human Account',
      'target',
      '3.7',
      'the target is a non-legacy, non-task-bound Connector under a human Account',
    );
  }

  const holdCheck = await pool.query('SELECT 1 FROM connector_hold_enrolments WHERE connector_id = $1', [targetId]);
  if (holdCheck.rows.length > 0) {
    throw refuse(
      422,
      'OWN_CONNECTOR_REQUIRED',
      "An Account's hold Connector is scoped to holds:write only and is never appointed the Account's main Connector",
      'target',
      '3.7',
      'a Budgets hold Connector is never appointed the main Connector',
    );
  }

  const oq = await pool.query(
    `SELECT id::text AS id, handle, kind, status,
            parent_principal_id::text AS parent_id,
            legacy_identity
       FROM principals WHERE id = $1`,
    [connector.parent_id],
  );
  if (oq.rows.length === 0) {
    throw refuse(422, 'OWN_CONNECTOR_REQUIRED', 'Connector parent Account not found', 'target', '3.7', 'the owning Account exists');
  }
  const owner = oq.rows[0];
  if (
    owner.kind !== 'human' ||
    owner.parent_id !== null ||
    Boolean(owner.legacy_identity) ||
    owner.status !== 'active'
  ) {
    throw refuse(
      422,
      'OWN_CONNECTOR_REQUIRED',
      'identity.main_appointment targets a Connector parented under an active, non-legacy human Account',
      'target',
      '3.7',
      'the owning Account is an active non-legacy human Account',
    );
  }

  const ownerId = lower(String(owner.id));
  if (!isAdminOrRoot && ownerId !== lower(ctx.accountId)) {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user files identity.main_appointment for its own Account’s Connectors only',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  if (change.enabled === undefined) {
    throw refuse(
      422,
      'ENABLED_REQUIRED',
      'identity.main_appointment requires enabled: true',
      'requester',
      '3.7',
      'enabled is true',
      { field: 'enabled' },
    );
  }
  if (change.enabled === false) {
    throw refuse(
      422,
      'APPOINT_ONLY',
      'Clearing the main Connector appointment stays a direct login-session act; only appointment (enabled: true) can be filed as a change request',
      'requester',
      '3.7',
      'identity.main_appointment is appoint-only (enabled: true)',
      { field: 'enabled' },
    );
  }
  if (change.enabled !== true) {
    throw refuse(422, 'INVALID_ENABLED', 'enabled must be true', 'requester', '3.7', 'enabled is true', {
      field: 'enabled',
    });
  }

  let reason: string | undefined;
  if (change.reason !== undefined && change.reason !== null) {
    if (typeof change.reason !== 'string' || change.reason.length > 2000) {
      throw refuse(
        422,
        'INVALID_REASON',
        'reason must be a string of at most 2000 characters',
        'requester',
        '3.7',
        'reason is a string',
        { field: 'reason' },
      );
    }
    if (change.reason.trim()) {
      reason = change.reason.trim();
    }
  }

  if (connector.status !== 'active') {
    throw refuse(
      409,
      'CONNECTOR_NOT_ACTIVE',
      'Only an active Connector can be appointed to act as its Account',
      'target',
      '4.2',
      'the target Connector is active',
    );
  }

  const currentAccountId = connector.owner_control_account_id
    ? lower(String(connector.owner_control_account_id))
    : null;
  if (currentAccountId !== null) {
    throw refuse(
      409,
      'ALREADY_APPOINTED',
      'This Connector is already appointed as a main Connector for its Account',
      'target',
      '4.2',
      'the Connector is not already appointed',
    );
  }

  return {
    targetType: IDENTITY_MAIN_APPOINTMENT_TARGET,
    targetId,
    targetObjects: null,
    grantee: null,
    before: {
      connectorId: targetId,
      connectorHandle: String(connector.handle),
      accountPrincipalId: ownerId,
      accountHandle: String(owner.handle),
      ownerControlAccountId: currentAccountId,
    },
    requested: {
      enabled: true,
      accountPrincipalId: ownerId,
      ...(reason ? { reason } : {}),
    },
    objects: [{ objectId: `principal:${targetId}`, ownerIds: [ownerId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `identity.main_appointment on ${connector.handle}`,
  };
}

export async function identityMainAppointmentStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const connectorId = String(row.target_id);
  const accountId = String(before.accountPrincipalId);

  const cq = await client.query(
    `SELECT id::text AS id, status, parent_principal_id::text AS parent_id,
            owner_control_account_id::text AS owner_control_account_id
       FROM principals WHERE id = $1 FOR UPDATE`,
    [connectorId],
  );
  if (cq.rows.length === 0) return 'the Connector principal no longer exists';
  const c = cq.rows[0];
  if (c.status !== 'active') return 'the Connector principal is no longer active';
  if (!c.parent_id || lower(String(c.parent_id)) !== lower(accountId)) {
    return 'the Connector parent Account changed meanwhile';
  }
  const liveOwnerControl = c.owner_control_account_id ? lower(String(c.owner_control_account_id)) : null;
  const expectedOwnerControl = before.ownerControlAccountId ? lower(String(before.ownerControlAccountId)) : null;
  if (liveOwnerControl !== expectedOwnerControl) {
    return 'ALREADY_APPOINTED';
  }

  const oq = await client.query('SELECT id, status FROM principals WHERE id = $1 FOR UPDATE', [accountId]);
  if (oq.rows.length === 0 || oq.rows[0].status !== 'active') {
    return 'the owning Account is no longer active';
  }

  return null;
}

/** Tier `account` (section 8.3): the Account that owns the Connector decides its Main appointment, nobody else. */
export async function mainAppointmentDeciderAccount(q: any, row: { id: string }): Promise<string | null> {
  const approval = (await q.query('SELECT target_id, change_spec FROM approvals WHERE id = $1', [row.id])).rows[0];
  if (!approval?.target_id) return null;
  const owner = (await q.query(
    `SELECT parent_principal_id::text AS account FROM principals WHERE id = $1 AND kind = 'service'`,
    [lower(String(approval.target_id))])).rows[0];
  return owner?.account ? lower(String(owner.account)) : null;
}

export async function applyIdentityMainAppointmentTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; afterCommit?: () => void }> {
  const connectorId = lower(String(row.target_id));
  const deciderId = lower(String(input.deciderPrincipalId));
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const reason =
    typeof approved.reason === 'string' && approved.reason.trim()
      ? approved.reason.trim()
      : `change-request:${row.id}`;
  try {
    // Section 8.3: the direct door's own core, as the decider. The decider must
    // be the owning human (the Connector's own parent), the Connector its live
    // direct child; an OAuth-provisioned Connector is refused (E714 keeps the
    // transition dashboard-only), and the Connector's existing keys are seeded
    // (E717) exactly as on the direct door.
    const { human, connector } = await authorityEditExecutor.lockMainAppointment(client, deciderId, connectorId, true);
    const { seeded } = await authorityEditExecutor.writeMainAppointmentWithin(client, {
      human, connector, enabled: true, reason, actor, stepUp,
      metadata: { stepUp, step_up_token_id: stepUp.tokenId, step_up_method: stepUp.method, decisionLedger: ledger },
    });
    const accountId = lower(String(human.id));
    return {
      after: {
        connectorId,
        accountPrincipalId: accountId,
        ownerControlAccountId: accountId,
        enabled: true,
      },
      effect: {
        principalId: connectorId,
        ownerControlAccountId: accountId,
        actsAsAccount: true,
        ...(seeded ? { seededCredentialIds: seeded.filter((entry) => entry.updated).map((entry) => entry.credentialId) } : {}),
      },
      revertAt: null,
      afterCommit: () => principalService.invalidatePrincipals([connectorId, accountId]),
    };
  } catch (e) {
    if (e instanceof MainAppointmentError) {
      throw refuse(e.status, e.code, e.message, 'decider', '8.3',
        'an approval appoints a Main only where the owner-control door would: the owning Account, its own direct Connector');
    }
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2b. connector.object_cap (CN1; PATCH /principals/me/connectors/:id)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveConnectorObjectCapFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  const rawTargetId = String(input.targetId ?? '').trim();
  if (!rawTargetId || !UUID_PATTERN.test(rawTargetId)) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      'connector.object_cap targetId must be a Connector principal UUID',
      'target',
      '5.5',
      'the Connector is named by full UUID',
    );
  }
  const connectorId = lower(rawTargetId);
  onlyKeys(change, CONNECTOR_OBJECT_CAP_TARGET, CONNECTOR_OBJECT_CAP_FIELDS);
  if (!('objects' in change)) {
    throw refuse(
      422,
      'INVALID_OBJECT_CAP',
      'connector.object_cap requires objects in change',
      'requester',
      '5.5',
      'the requested object access is named explicitly',
    );
  }
  let nextObjects: 'parent' | ReturnType<typeof canonicalizeObjectCapInput>;
  try {
    nextObjects = canonicalizeObjectCapInput(change.objects);
  } catch (e: any) {
    if (e instanceof ConnectorObjectCapError) {
      throw refuse(e.status, e.code, e.message, 'requester', '5.5', 'valid own_expression.objects shape');
    }
    throw e;
  }
  let reason: string | undefined;
  if (change.reason !== undefined) {
    if (typeof change.reason !== 'string') {
      throw refuse(422, 'INVALID_REASON', 'reason must be a string', 'requester', '5.5', 'reason is plain text');
    }
    const trimmed = change.reason.trim();
    if (trimmed.length > 1000) {
      throw refuse(422, 'INVALID_REASON', 'reason must be at most 1000 characters', 'requester', '5.5', 'reason is bounded');
    }
    if (trimmed) reason = trimmed;
  }

  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT p.id, p.kind, p.handle, p.status, p.parent_principal_id, p.legacy_identity,
              p.bound_task_id, p.source_tag, p.own_expression, p.owner_control_account_id,
              acct.id AS acct_id, acct.kind AS acct_kind, acct.role AS acct_role, acct.status AS acct_status,
              acct.parent_principal_id AS acct_parent, acct.legacy_identity AS acct_legacy,
              s.kind AS service_kind,
              EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id) AS hold_enrolled
         FROM principals p
         LEFT JOIN principals acct ON acct.id = p.parent_principal_id
         LEFT JOIN services s ON s.principal_id = p.id
        WHERE p.id = $1`,
      [connectorId],
    );
    const connector = res.rows[0];
    if (!connector) {
      if (ctx.tier === 'user') {
        throw refuse(403, 'REQUEST_STANDING_NONE', 'an ordinary user files connector.object_cap for its own Account Connectors only', 'requester', '3.1', 'user standing owns only its own Connectors');
      }
      throw refuse(422, 'TARGET_INVALID', 'Connector not found', 'target', '3.1', 'target Connector must exist');
    }
    const ownerId = connector.parent_principal_id ? lower(String(connector.parent_principal_id)) : null;
    if (ctx.tier === 'user' && ownerId !== lower(ctx.accountId)) {
      throw refuse(403, 'REQUEST_STANDING_NONE', 'an ordinary user files connector.object_cap for its own Account Connectors only', 'requester', '3.1', 'user standing owns only its own Connectors');
    }
    const isRegistryConnector = connector.service_kind === 'connector';
    const isOauthConnector = !connector.service_kind && typeof connector.source_tag === 'string' && connector.source_tag.startsWith('oauth:');
    if (
      connector.kind !== 'service'
      || connector.legacy_identity
      || connector.bound_task_id
      || connector.status !== 'active'
      || connector.hold_enrolled
      || (!isRegistryConnector && !isOauthConnector)
      || !connector.acct_id
      || connector.acct_kind !== 'human'
      || connector.acct_status !== 'active'
      || connector.acct_parent
      || connector.acct_legacy
      || !ownerId
    ) {
      throw refuse(
        422,
        'TARGET_INVALID',
        'connector.object_cap targets an active, non-legacy, non-task-bound Connector parented under an active human Account',
        'target',
        '3.1',
        'direct Connector of an active human Account',
      );
    }
    if (connector.owner_control_account_id !== null && connector.owner_control_account_id !== undefined && nextObjects !== 'parent') {
      throw refuse(
        409,
        'MAIN_CONNECTOR_REQUIRES_PARENT_OBJECTS',
        "An appointed Main Connector inherits all Account items and must keep objects: 'parent'; withdraw Main appointment first",
        'target',
        '3.1',
        'Main Connectors cannot carry subset object caps',
      );
    }
    if (Array.isArray(nextObjects) && nextObjects.length > 0) {
      try {
        await assertAccountReadsReferencedObjects(
          client,
          { id: String(connector.acct_id), role: connector.acct_role ? String(connector.acct_role) : null },
          nextObjects,
        );
      } catch (e: any) {
        if (e instanceof ConnectorObjectCapError) {
          throw refuse(e.status, e.code, e.message, 'requester', '3.1', 'referenced objects must be readable by the Connector owner Account');
        }
        throw e;
      }
    }
    const sourceTag = connector.source_tag === null || connector.source_tag === undefined ? null : String(connector.source_tag);
    const parsedBefore = parseOwnExpression(connector.own_expression);
    const beforeObjects = parsedBefore
      ? parsedBefore.objects
      : (sourceTag && sourceTag.startsWith('oauth:') ? [] : 'parent');
    return {
      targetType: CONNECTOR_OBJECT_CAP_TARGET,
      targetId: connectorId,
      targetObjects: null,
      grantee: null,
      before: {
        connectorId,
        connectorHandle: String(connector.handle),
        accountPrincipalId: ownerId,
        ownerControlAccountId: connector.owner_control_account_id ? lower(String(connector.owner_control_account_id)) : null,
        objects: beforeObjects,
      },
      requested: {
        objects: nextObjects,
        ...(reason ? { reason } : {}),
      },
      objects: [{ objectId: `principal:${connectorId}`, ownerIds: [ownerId] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `connector.object_cap on ${connector.handle}`,
    };
  } finally {
    client.release();
  }
}

export async function connectorObjectCapStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const res = await client.query(
    `SELECT p.id, p.kind, p.status, p.parent_principal_id, p.legacy_identity, p.bound_task_id,
            p.source_tag, p.own_expression, p.owner_control_account_id,
            acct.status AS acct_status, acct.legacy_identity AS acct_legacy, acct.parent_principal_id AS acct_parent
       FROM principals p
       LEFT JOIN principals acct ON acct.id = p.parent_principal_id
      WHERE p.id = $1`,
    [String(row.target_id)],
  );
  const c = res.rows[0];
  if (!c || c.kind !== 'service' || c.status !== 'active' || c.legacy_identity || c.bound_task_id
    || !c.parent_principal_id || c.acct_status !== 'active' || c.acct_legacy || c.acct_parent) {
    return 'Connector is no longer an active direct Connector of an active Account';
  }
  if (lower(String(c.parent_principal_id)) !== lower(String(before.accountPrincipalId ?? ''))) {
    return 'Connector owning Account changed since the request was filed';
  }
  const currentOwnerControl = c.owner_control_account_id ? lower(String(c.owner_control_account_id)) : null;
  if (currentOwnerControl !== (before.ownerControlAccountId ? lower(String(before.ownerControlAccountId)) : null)) {
    return 'Connector Main appointment changed since the request was filed';
  }
  const sourceTag = c.source_tag === null || c.source_tag === undefined ? null : String(c.source_tag);
  const currentParsed = parseOwnExpression(c.own_expression);
  const currentObjects = currentParsed ? currentParsed.objects : (sourceTag && sourceTag.startsWith('oauth:') ? [] : 'parent');
  if (JSON.stringify(currentObjects) !== JSON.stringify(before.objects)) {
    return 'Connector object access changed since the request was filed';
  }
  return null;
}

export async function applyConnectorObjectCapTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; afterCommit?: () => void }> {
  const connectorId = lower(String(row.target_id));
  const deciderId = lower(String(input.deciderPrincipalId));
  const ledger = buildDecisionLedger(row, input);
  const reason =
    typeof approved.reason === 'string' && approved.reason.trim()
      ? approved.reason.trim()
      : String(row.reason ?? `change-request:${row.id}`);
  try {
    const { human, connector } = await ownConnectorsService.loadLockedOwnerAndConnectorForObjectCap(
      client,
      deciderId,
      connectorId,
    );
    const result = await ownConnectorsService.updateConnectorObjectCapWithin(client, {
      human,
      connector,
      rawObjects: approved.objects,
      reason,
      stepUp: { kind: 'approval', approvalId: String(row.id) },
      actor,
      decisionLedger: ledger,
    });
    return {
      after: {
        connectorId,
        accountPrincipalId: deciderId,
        objects: result.after,
        objectCap: result.objectCap,
      },
      effect: {
        principalId: connectorId,
        before: result.before,
        after: result.after,
        objectCap: result.objectCap,
        widened: result.widened,
      },
      revertAt: null,
      afterCommit: () => principalService.invalidatePrincipals([connectorId]),
    };
  } catch (e: any) {
    if (e instanceof ConnectorObjectCapError) {
      throw refuse(e.status, e.code, e.message, 'target', '5.1', 'owning Account applies Connector object cap');
    }
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. connector.register (SV1, SV2; POST /services, with *:admin cap)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveConnectorRegisterFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  onlyKeys(change, CONNECTOR_REGISTER_TARGET, CONNECTOR_REGISTER_FIELDS);

  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  const targetIdIsUuid = Boolean(rawTargetId && UUID_PATTERN.test(rawTargetId));
  const explicitOwnerId =
    typeof change.ownerAccountId === 'string' && change.ownerAccountId.trim()
      ? change.ownerAccountId.trim()
      : null;

  if (explicitOwnerId && !UUID_PATTERN.test(explicitOwnerId)) {
    throw refuse(
      422,
      'CONNECTOR_NEEDS_ACCOUNT',
      'ownerAccountId must be a valid Account UUID',
      'requester',
      '3.7',
      'ownerAccountId is an active Account UUID',
      { field: 'ownerAccountId' },
    );
  }
  if (explicitOwnerId && targetIdIsUuid && lower(explicitOwnerId) !== lower(rawTargetId)) {
    throw refuse(
      422,
      'TARGET_ID_MISMATCH',
      'targetId and change.ownerAccountId must name the same Account when both are UUIDs',
      'requester',
      '3.7',
      'targetId matches ownerAccountId',
    );
  }

  const rawOwnerAccountId = explicitOwnerId ?? (targetIdIsUuid ? rawTargetId : ctx.accountId);
  if (!UUID_PATTERN.test(rawOwnerAccountId)) {
    throw refuse(
      422,
      'CONNECTOR_NEEDS_ACCOUNT',
      'ownerAccountId must be a valid Account UUID',
      'requester',
      '3.7',
      'ownerAccountId is an active Account UUID',
      { field: 'ownerAccountId' },
    );
  }
  const ownerAccountId = lower(rawOwnerAccountId);

  const isGroup = await pool.query('SELECT 1 FROM groups WHERE id = $1', [ownerAccountId]);
  if (isGroup.rows.length > 0) {
    throw refuse(
      422,
      'CONNECTOR_NEEDS_ACCOUNT',
      'A Connector is registered under an Account, never a Group',
      'target',
      '3.7',
      'ownerAccountId is an Account principal, never a Group',
    );
  }

  const oq = await pool.query(
    `SELECT id::text AS id, handle, kind, status,
            parent_principal_id::text AS parent_id, legacy_identity
       FROM principals WHERE id = $1`,
    [ownerAccountId],
  );
  if (oq.rows.length === 0) {
    throw refuse(
      422,
      'CONNECTOR_NEEDS_ACCOUNT',
      'Owning Account principal not found',
      'target',
      '3.7',
      'the owning Account exists',
    );
  }
  const owner = oq.rows[0];
  if (
    owner.kind === 'group' ||
    owner.kind === 'agent' ||
    owner.parent_id !== null ||
    Boolean(owner.legacy_identity) ||
    owner.status !== 'active'
  ) {
    throw refuse(
      422,
      'CONNECTOR_NEEDS_ACCOUNT',
      'A Connector must be parented under an active, non-legacy, parentless Account',
      'target',
      '3.7',
      'ownerAccountId is an active non-legacy Account',
    );
  }

  const isAdminOrRoot = ctx.tier === 'root' || ctx.tier === 'administrator';
  if (!isAdminOrRoot) {
    if (ownerAccountId !== lower(ctx.accountId)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Registering a Connector under another Account requires administrator standing',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }
    const chainRoot = await loadChainRootAccount(ctx.accountId);
    if (!chainRoot || chainRoot.status !== 'active' || !scopesSatisfy(chainRoot.roleScopes, 'services:write' as never)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Your Account lacks services:write standing to file connector.register',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }
  }

  const rawSlug = change.slug;
  if (typeof rawSlug !== 'string' || !rawSlug.trim()) {
    throw refuse(
      422,
      'SLUG_REQUIRED',
      'connector.register requires slug',
      'requester',
      '3.7',
      'slug is required',
      { field: 'slug' },
    );
  }
  const slug = rawSlug.trim();
  if (!SLUG_PATTERN.test(slug)) {
    throw refuse(
      422,
      'INVALID_SERVICE_VALUE',
      'slug must be 2–63 lowercase alphanumeric characters, hyphens, or underscores, starting with alphanumeric',
      'requester',
      '3.7',
      'slug matches /^[a-z0-9][a-z0-9-_]{1,62}$/',
      { field: 'slug' },
    );
  }

  const rawName = change.name;
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw refuse(
      422,
      'NAME_REQUIRED',
      'connector.register requires name',
      'requester',
      '3.7',
      'name is required',
      { field: 'name' },
    );
  }
  const name = rawName.trim();
  if (name.length > 255) {
    throw refuse(
      422,
      'INVALID_SERVICE_VALUE',
      'name must be at most 255 characters',
      'requester',
      '3.7',
      'name is at most 255 characters',
      { field: 'name' },
    );
  }

  const rawDescription = change.description;
  if (rawDescription !== undefined && rawDescription !== null) {
    if (typeof rawDescription !== 'string' || rawDescription.length > 4000) {
      throw refuse(
        422,
        'INVALID_SERVICE_VALUE',
        'description must be a string of at most 4000 characters',
        'requester',
        '3.7',
        'description is at most 4000 characters',
        { field: 'description' },
      );
    }
  }
  const description = typeof rawDescription === 'string' ? rawDescription : undefined;

  const rawKind = change.kind;
  if (rawKind !== undefined && rawKind !== 'connector') {
    throw refuse(
      422,
      'INVALID_SERVICE_VALUE',
      "connector.register only admits kind 'connector'",
      'requester',
      '3.7',
      "kind is 'connector'",
      { field: 'kind' },
    );
  }

  const rawRuntimeMode = change.runtimeMode;
  if (
    rawRuntimeMode !== undefined &&
    (typeof rawRuntimeMode !== 'string' || !(VALID_RUNTIME_MODES as readonly string[]).includes(rawRuntimeMode))
  ) {
    throw refuse(
      422,
      'INVALID_SERVICE_VALUE',
      `runtimeMode must be one of: ${VALID_RUNTIME_MODES.join(', ')}`,
      'requester',
      '3.7',
      'runtimeMode is valid',
      { field: 'runtimeMode' },
    );
  }
  const runtimeMode = rawRuntimeMode as ServiceRuntimeMode | undefined;

  const rawTelemetryTier = change.telemetryTier;
  if (
    rawTelemetryTier !== undefined &&
    (typeof rawTelemetryTier !== 'string' || !(VALID_TELEMETRY_TIERS as readonly string[]).includes(rawTelemetryTier))
  ) {
    throw refuse(
      422,
      'INVALID_SERVICE_VALUE',
      `telemetryTier must be one of: ${VALID_TELEMETRY_TIERS.join(', ')}`,
      'requester',
      '3.7',
      'telemetryTier is valid',
      { field: 'telemetryTier' },
    );
  }
  const telemetryTier = rawTelemetryTier as ServiceTelemetryTier | undefined;

  let descriptor: Record<string, unknown> | undefined;
  if (change.descriptor !== undefined && change.descriptor !== null) {
    try {
      validateDescriptor(change.descriptor);
    } catch (e: any) {
      throw refuse(
        422,
        e?.code ?? 'INVALID_DESCRIPTOR',
        e?.message ?? 'Service descriptor failed schema validation',
        'requester',
        '3.7',
        'descriptor is valid',
        e?.field ? { field: e.field } : {},
      );
    }
    descriptor = change.descriptor as Record<string, unknown>;
  }

  let issueCredential: { scopes: string[]; label?: string; transport: 'any' | 'mcp' | 'api' } | undefined;
  if (change.issueCredential !== undefined && change.issueCredential !== null) {
    const ic = change.issueCredential as Record<string, unknown>;
    if (typeof ic !== 'object' || Array.isArray(ic)) {
      throw refuse(
        422,
        'INVALID_ISSUE_CREDENTIAL',
        'issueCredential must be an object',
        'requester',
        '3.7',
        'issueCredential is an object',
      );
    }
    onlyKeys(ic, 'connector.register.issueCredential', ['scopes', 'label', 'transport']);
    if (
      !Array.isArray(ic.scopes) ||
      ic.scopes.length === 0 ||
      !ic.scopes.every((s): s is string => typeof s === 'string' && s.trim().length > 0)
    ) {
      throw refuse(
        422,
        'INVALID_SCOPES',
        'issueCredential.scopes must be a non-empty array of scope strings',
        'requester',
        '3.7',
        'issueCredential.scopes is a non-empty scope array',
      );
    }
    const scopes = [...new Set(ic.scopes.map((s) => s.trim()))];
    try {
      // Cap of ConnectorCredentialIssuance.ts:122-125: refuses 'root' and any '*:admin' scope!
      assertConnectorCredentialScopes(scopes, 'requester');
    } catch (e) {
      mapExecutorError(e);
    }

    const rawTransport = ic.transport ?? 'any';
    if (typeof rawTransport !== 'string' || !(VALID_TRANSPORTS as readonly string[]).includes(rawTransport)) {
      throw refuse(
        422,
        'INVALID_TRANSPORT',
        "issueCredential.transport must be 'any', 'mcp', or 'api'",
        'requester',
        '3.7',
        "transport is 'any' | 'mcp' | 'api'",
      );
    }
    if (ic.label !== undefined && (typeof ic.label !== 'string' || ic.label.length > 255)) {
      throw refuse(
        422,
        'INVALID_ISSUE_CREDENTIAL',
        'issueCredential.label must be a string of at most 255 characters',
        'requester',
        '3.7',
        'label is at most 255 characters',
      );
    }
    issueCredential = {
      scopes,
      ...(typeof ic.label === 'string' && ic.label.trim() ? { label: ic.label.trim() } : {}),
      transport: rawTransport as 'any' | 'mcp' | 'api',
    };
  }

  const existingSvc = await pool.query('SELECT id FROM services WHERE slug = $1', [slug]);
  const existingPrinc = await pool.query('SELECT id FROM principals WHERE handle = $1', [slug]);
  if (existingSvc.rows.length > 0 || existingPrinc.rows.length > 0) {
    throw refuse(
      409,
      'SERVICE_SLUG_TAKEN',
      `Service or principal with slug '${slug}' already exists`,
      'target',
      '4.2',
      'the Connector slug is free at filing',
    );
  }

  return {
    targetType: CONNECTOR_REGISTER_TARGET,
    targetId: ownerAccountId,
    targetObjects: null,
    grantee: null,
    before: {
      slug,
      exists: false,
      ownerAccountId,
      ownerHandle: String(owner.handle),
    },
    requested: {
      slug,
      name,
      ...(description !== undefined ? { description } : {}),
      kind: 'connector',
      ...(runtimeMode ? { runtimeMode } : {}),
      ...(telemetryTier ? { telemetryTier } : {}),
      ownerAccountId,
      ...(issueCredential ? { issueCredential } : {}),
      ...(descriptor ? { descriptor } : {}),
    },
    objects: [{ objectId: `service:${slug}`, ownerIds: [ownerAccountId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `connector.register ${slug}`,
  };
}

export async function connectorRegisterStaleReason(
  client: PoolClient,
  _row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const requested = spec.requested ?? {};
  const slug = String(requested.slug);
  const ownerAccountId = String(requested.ownerAccountId);

  const existingSvc = await client.query('SELECT 1 FROM services WHERE slug = $1 FOR UPDATE', [slug]);
  if (existingSvc.rows.length > 0) {
    return `Service with slug '${slug}' was registered meanwhile`;
  }
  const existingPrinc = await client.query('SELECT 1 FROM principals WHERE handle = $1 FOR UPDATE', [slug]);
  if (existingPrinc.rows.length > 0) {
    return `Principal with handle '${slug}' was created meanwhile`;
  }
  const oq = await client.query('SELECT status FROM principals WHERE id = $1 FOR SHARE', [ownerAccountId]);
  if (oq.rows.length === 0 || oq.rows[0].status !== 'active') {
    return 'the target owning Account is no longer active';
  }
  return null;
}

export async function applyConnectorRegisterTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const slug = String(approved.slug);
  const name = String(approved.name);
  const description = typeof approved.description === 'string' ? approved.description : undefined;
  const runtimeMode = approved.runtimeMode as ServiceRuntimeMode | undefined;
  const telemetryTier = approved.telemetryTier as ServiceTelemetryTier | undefined;
  const ownerAccountId = lower(String(approved.ownerAccountId ?? row.target_id));
  const descriptor = approved.descriptor as Record<string, unknown> | undefined;
  const issueCredential = approved.issueCredential as
    | { scopes: string[]; label?: string; transport?: 'any' | 'mcp' | 'api' }
    | undefined;
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);

  try {
    // Section 8.3, the direct door's own two rules (POST /services), on the
    // decider: only a root session registers a Connector under ANOTHER Account
    // (OWNER_OUT_OF_SUBTREE), and a non-root session's first credential lies
    // within that session's own scopes (ISSUE_EXCEEDS_SESSION).
    const deciderIsRoot = input.deciderStanding === 'root';
    if (!deciderIsRoot && ownerAccountId !== lower(String(input.deciderPrincipalId))) {
      throw refuse(403, 'OWNER_OUT_OF_SUBTREE',
        'Only a root session registers a Connector for another Account (section 9.1): an approval never does what its decider could not do directly',
        'decider', '8.3', 'the decider registers a Connector under its own Account, or is root');
    }
    if (issueCredential) {
      assertConnectorCredentialScopes(issueCredential.scopes, 'decider');
      if (!deciderIsRoot) {
        const held: string[] = Array.isArray(input.deciderScopes) ? input.deciderScopes : [];
        const exceeding = issueCredential.scopes.filter((scope) => !held.includes(scope));
        if (exceeding.length > 0) {
          throw refuse(403, 'ISSUE_EXCEEDS_SESSION',
            `the first credential's scopes exceed the deciding session's own effective set: ${exceeding.join(', ')}`,
            'decider', '8.3', "a non-root decider's first credential lies within its own scopes", { exceeding });
        }
      }
    }

    const service = await serviceRegistry.register(
      {
        slug,
        name,
        description,
        kind: 'connector',
        runtimeMode,
        telemetryTier,
        ownerAccountId,
        descriptor: descriptor as any,
      },
      input.deciderPrincipalId,
      { transaction: client },
    );

    const pq = await client.query('SELECT principal_id::text AS principal_id FROM services WHERE id = $1', [service.id]);
    const connectorPrincipalId = String(pq.rows[0]?.principal_id ?? '');

    let issuedSummary:
      | { credentialId: string; keyId: string; scopes: string[]; transport: 'any' | 'mcp' | 'api' }
      | undefined;

    if (issueCredential && connectorPrincipalId) {
      const transport = issueCredential.transport ?? 'any';
      const issued = await principalService.issueCredential(
        {
          principalId: connectorPrincipalId,
          scopes: issueCredential.scopes,
          label: issueCredential.label ?? `${slug}-initial`,
          transport,
          createdByPrincipalId: input.deciderPrincipalId,
          metadata: {
            issued_via: 'access-request',
            approval_id: String(row.id),
            authority_standing: input.deciderStanding,
          },
        },
        actor,
        client,
      );
      issuedSummary = {
        credentialId: issued.credentialId,
        keyId: issued.keyId,
        scopes: issueCredential.scopes,
        transport,
      };
    }

    await auditService.record(
      {
        action: 'connector.register',
        actor,
        resourceType: 'service',
        resourceId: service.id,
        metadata: {
          serviceId: service.id,
          slug: service.slug,
          connectorPrincipalId,
          ownerAccountId,
          ...(issuedSummary ? { credential: issuedSummary } : {}),
          stepUp,
          decisionLedger: ledger,
        },
      },
      client,
    );

    return {
      after: {
        serviceId: service.id,
        slug: service.slug,
        name: service.name,
        connectorPrincipalId,
        ownerAccountId,
        ...(issuedSummary ? { credential: issuedSummary } : {}),
      },
      effect: {
        service: {
          id: service.id,
          slug: service.slug,
          name: service.name,
          kind: service.kind,
          status: service.status,
          principalId: connectorPrincipalId,
          ownerAccountId,
        },
        ...(issuedSummary ? { credential: issuedSummary } : {}),
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. connector.hold_enrolment (CH1, CH2; POST /connector-holds/enrolment(/leave))
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveConnectorHoldEnrolmentFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  onlyKeys(change, CONNECTOR_HOLD_ENROLMENT_TARGET, CONNECTOR_HOLD_ENROLMENT_FIELDS);

  let accountId: string;
  if (typeof change.accountId === 'string' && change.accountId.trim()) {
    if (!UUID_PATTERN.test(change.accountId.trim())) {
      throw refuse(
        422,
        'INVALID_ACCOUNT_ID',
        'accountId must be a valid UUID',
        'requester',
        '3.7',
        'accountId is a valid Account UUID',
        { field: 'accountId' },
      );
    }
    accountId = lower(change.accountId.trim());
  } else if (typeof input.targetId === 'string' && input.targetId.trim()) {
    if (!UUID_PATTERN.test(input.targetId.trim())) {
      throw refuse(
        422,
        'INVALID_TARGET_ID',
        'connector.hold_enrolment targetId must be a valid UUID',
        'requester',
        '3.7',
        'targetId is a valid UUID',
      );
    }
    const candidate = lower(input.targetId.trim());
    const enr = await pool.query(
      'SELECT account_id::text AS account_id FROM connector_hold_enrolments WHERE id = $1',
      [candidate],
    );
    accountId = enr.rows.length > 0 ? lower(String(enr.rows[0].account_id)) : candidate;
  } else {
    accountId = lower(ctx.accountId);
  }

  const isAdminOrRoot = ctx.tier === 'root' || ctx.tier === 'administrator';
  if (!isAdminOrRoot) {
    if (accountId !== lower(ctx.accountId)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'an ordinary user files connector.hold_enrolment for its own Account only',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }
    const chainRoot = await loadChainRootAccount(ctx.accountId);
    if (
      !chainRoot ||
      chainRoot.status !== 'active' ||
      !chainRoot.roleScopes.some((s) => s === HOLDS_WRITE_SCOPE || s === 'root')
    ) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'A read-only Account role cannot file connector.hold_enrolment',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }
  }

  const aq = await pool.query(
    `SELECT id::text AS id, handle, kind, role, status,
            parent_principal_id::text AS parent_id, legacy_identity
       FROM principals WHERE id = $1`,
    [accountId],
  );
  if (aq.rows.length === 0) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Account not found', 'target', '4.2', 'the target Account exists');
  }
  const account = aq.rows[0];
  if (
    account.kind !== 'human' ||
    account.parent_id !== null ||
    Boolean(account.legacy_identity) ||
    account.status !== 'active'
  ) {
    throw refuse(
      422,
      'INVALID_ACCOUNT_TARGET',
      'connector.hold_enrolment targets an active, non-legacy, parentless human Account',
      'target',
      '3.7',
      'the target is an active non-legacy human Account',
    );
  }
  const accountRole = resolveActorRole({
    handle: String(account.handle),
    principalRole: account.role ?? null,
    sessionRole: null,
  });
  if (!scopesForRole(accountRole).some((s) => s === HOLDS_WRITE_SCOPE || s === 'root')) {
    throw refuse(
      422,
      'HOLD_ENROLMENT_READ_ONLY_ROLE',
      'Enrolling in Budgets needs a role that may write: a viewer Account never enrols',
      'target',
      '3.7',
      'the target Account role is not read-only',
    );
  }

  const op = change.operation;
  if (!isAcceptedOperation(CONNECTOR_HOLD_ENROLMENT_OPERATIONS, op)) {
    throw refuse(
      422,
      'OPERATION_REQUIRED',
      "connector.hold_enrolment requires operation 'enrol' or 'leave'",
      'requester',
      '3.7',
      "operation is 'enrol' or 'leave'",
      { field: 'operation' },
    );
  }

  const live = await pool.query(
    `SELECT id::text AS id, connector_id::text AS connector_id
       FROM connector_hold_enrolments
      WHERE account_id = $1 AND left_at IS NULL`,
    [accountId],
  );

  if (op === 'enrol') {
    if (live.rows.length > 0) {
      throw refuse(
        409,
        'HOLD_ENROLMENT_EXISTS',
        'This Account is already enrolled in Budgets; leave first to enrol again',
        'target',
        '4.2',
        'the Account has no live Budgets enrolment',
      );
    }
    return {
      targetType: CONNECTOR_HOLD_ENROLMENT_TARGET,
      targetId: accountId,
      targetObjects: null,
      grantee: null,
      before: {
        accountId,
        handle: String(account.handle),
        enrolled: false,
        enrolmentId: null,
        connectorId: null,
      },
      requested: {
        operation: 'enrol',
        accountId,
      },
      objects: [{ objectId: `principal:${accountId}`, ownerIds: [accountId] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `connector.hold_enrolment enrol on ${account.handle}`,
    };
  }

  if (live.rows.length === 0) {
    throw refuse(
      404,
      'HOLD_ENROLMENT_NOT_FOUND',
      'This Account is not enrolled in Budgets',
      'target',
      '4.2',
      'the Account has a live Budgets enrolment',
    );
  }
  const enr = live.rows[0];
  return {
    targetType: CONNECTOR_HOLD_ENROLMENT_TARGET,
    targetId: accountId,
    targetObjects: null,
    grantee: null,
    before: {
      accountId,
      handle: String(account.handle),
      enrolled: true,
      enrolmentId: lower(String(enr.id)),
      connectorId: lower(String(enr.connector_id)),
    },
    requested: {
      operation: 'leave',
      accountId,
    },
    objects: [{ objectId: `principal:${accountId}`, ownerIds: [accountId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `connector.hold_enrolment leave on ${account.handle}`,
  };
}

export async function connectorHoldEnrolmentStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const accountId = String(before.accountId ?? row.target_id);
  const pq = await client.query('SELECT status FROM principals WHERE id = $1 FOR UPDATE', [accountId]);
  if (pq.rows.length === 0 || pq.rows[0].status !== 'active') {
    return 'the target Account is no longer active';
  }

  const live = await client.query(
    `SELECT id::text AS id, connector_id::text AS connector_id
       FROM connector_hold_enrolments
      WHERE account_id = $1 AND left_at IS NULL FOR UPDATE`,
    [accountId],
  );

  if (requested.operation === 'enrol') {
    if (live.rows.length > 0) {
      return 'the Account enrolled in Budgets meanwhile';
    }
    return null;
  }

  if (
    live.rows.length === 0 ||
    lower(String(live.rows[0].id)) !== lower(String(before.enrolmentId ?? ''))
  ) {
    return 'the Account Budgets enrolment changed meanwhile';
  }
  return null;
}

/** Tier `account` (section 8.3): only the Account that enrols or leaves decides its enrolment. */
export async function holdEnrolmentDeciderAccount(q: any, row: { id: string }): Promise<string | null> {
  const approval = (await q.query('SELECT target_id, change_spec FROM approvals WHERE id = $1', [row.id])).rows[0];
  if (!approval) return null;
  const spec = typeof approval.change_spec === 'string' ? JSON.parse(approval.change_spec) : (approval.change_spec ?? {});
  const account = spec?.before?.accountId ?? approval.target_id;
  return account && UUID_PATTERN.test(String(account)) ? lower(String(account)) : null;
}

export async function applyConnectorHoldEnrolmentTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const before = parseSpecBefore(row);
  const accountId = lower(String(before.accountId ?? row.target_id));
  const op = String(approved.operation);
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);

  try {
    // Section 8.3: the direct door is the Account's own login session (and,
    // to enrol, a role that may write); the decide arm admitted only that
    // Account, and the enrolment service's own core runs as it.
    if (lower(String(input.deciderPrincipalId)) !== accountId) {
      throw refuse(403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR',
        'a Budgets enrolment is decided only by the Account that enrols or leaves', 'decider', '8.3',
        'an approval never does what its decider could not do directly');
    }
    await client.query('SELECT 1 FROM principals WHERE id = $1::uuid FOR UPDATE', [accountId]);
    if (op === 'enrol') {
      const scopes: string[] = Array.isArray(input.deciderScopes) ? input.deciderScopes : [];
      if (!scopes.some((scope) => scope === HOLDS_WRITE_SCOPE || scope === 'root')) {
        throw refuse(403, 'HOLD_ENROLMENT_READ_ONLY_ROLE',
          'Enrolling in Budgets needs a role that may write: a viewer session reads holds but never enrols', 'decider', '8.3',
          'the enrolment door admits a role that may write');
      }
      await connectorHoldEnrolmentService.assertNoLiveEnrolment(client, accountId);
      const { enrolmentId, connectorId, issued } = await connectorHoldEnrolmentService.enrolWithin(client, {
        accountId, actor, stepUp,
        credentialMetadata: { issued_via: 'access-request', approval_id: String(row.id), authority_standing: input.deciderStanding },
        auditMetadata: { accountId, stepUp, decisionLedger: ledger },
      });
      return {
        after: {
          accountId,
          enrolled: true,
          enrolmentId,
          connectorId,
          credentialId: issued.credentialId,
          keyId: issued.keyId,
          scopes: [HOLDS_WRITE_SCOPE],
        },
        effect: {
          enrolment: { id: enrolmentId, connectorId, scopes: [HOLDS_WRITE_SCOPE] },
          credential: {
            credentialId: issued.credentialId,
            keyId: issued.keyId,
            transport: 'api',
            scopes: [HOLDS_WRITE_SCOPE],
          },
        },
        revertAt: null,
      };
    }

    const live = await client.query(
      `SELECT id::text AS id, connector_id::text AS connector_id
         FROM connector_hold_enrolments
        WHERE account_id = $1::uuid AND left_at IS NULL FOR UPDATE`,
      [accountId],
    );
    const enr = live.rows[0];
    if (!enr) {
      throw refuse(
        409,
        'TARGET_CHANGED',
        'The Account Budgets enrolment is no longer active',
        'target',
        '7.1',
        'the enrolment is still live at decide',
      );
    }
    const left = await connectorHoldEnrolmentService.leaveWithin(client, {
      accountId, enrolment: { id: String(enr.id), connector_id: String(enr.connector_id) }, actor, stepUp,
      auditMetadata: { accountId, stepUp, decisionLedger: ledger },
    });
    return {
      after: {
        accountId,
        enrolled: false,
        enrolmentId: left.enrolmentId,
        connectorId: left.connectorId,
        revokedCredentials: left.revokedCredentials,
        closedHolds: left.closedHolds,
      },
      effect: {
        enrolmentId: left.enrolmentId,
        connectorId: left.connectorId,
        revokedCredentials: left.revokedCredentials,
        closedHolds: left.closedHolds,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. connector.hold (CH3, CH4, CH5; batch-set, batch-clear, :id/release)
// ═══════════════════════════════════════════════════════════════════════════

function parseConnectorIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw refuse(
      422,
      'INVALID_CONNECTOR_HOLD_VALUE',
      'connectorIds must be an array of 1 to 100 UUIDs',
      'requester',
      '3.7',
      'connectorIds is 1..100 UUIDs',
      { field: 'connectorIds' },
    );
  }
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !UUID_PATTERN.test(item.trim())) {
      throw refuse(
        422,
        'INVALID_CONNECTOR_HOLD_VALUE',
        'every connectorId must be a full UUID',
        'requester',
        '3.7',
        'connectorIds are UUIDs',
        { field: 'connectorIds' },
      );
    }
    unique.add(lower(item.trim()));
  }
  return [...unique].sort();
}

export async function resolveConnectorHoldFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  onlyKeys(change, CONNECTOR_HOLD_TARGET, CONNECTOR_HOLD_FIELDS);

  const isAdminOrRoot = ctx.tier === 'root' || ctx.tier === 'administrator';
  if (!isAdminOrRoot) {
    const chainRoot = await loadChainRootAccount(ctx.accountId);
    if (
      !chainRoot ||
      chainRoot.status !== 'active' ||
      !chainRoot.roleScopes.some((s) => !s.endsWith(':read'))
    ) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'A read-only Account role cannot file connector.hold',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }
    if (typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId.trim())) {
      const tid = lower(input.targetId.trim());
      const hq = await pool.query(
        'SELECT account_id::text AS account_id, holder_kind FROM connector_holds WHERE id = $1',
        [tid],
      );
      if (hq.rows.length > 0) {
        if (lower(String(hq.rows[0].account_id)) !== lower(ctx.accountId)) {
          throw refuse(
            403,
            'REQUEST_STANDING_NONE',
            'Your Account cannot file connector.hold for another Account’s hold',
            'requester',
            '4.1',
            'filer standing is what the chain-root Account could do directly',
            { tier: ctx.tier },
          );
        }
        if (hq.rows[0].holder_kind === 'administrator') {
          throw refuse(
            403,
            'REQUEST_STANDING_NONE',
            'Only an administrator can release a hold opened by an administrator',
            'requester',
            '4.1',
            'filer standing is what the chain-root Account could do directly',
            { tier: ctx.tier },
          );
        }
      } else {
        const pq = await pool.query(
          'SELECT id::text AS id, kind, parent_principal_id::text AS parent_id FROM principals WHERE id = $1',
          [tid],
        );
        if (pq.rows.length > 0) {
          const pr = pq.rows[0];
          const ownerAcct = pr.parent_id ? lower(String(pr.parent_id)) : lower(String(pr.id));
          if (ownerAcct !== lower(ctx.accountId)) {
            throw refuse(
              403,
              'REQUEST_STANDING_NONE',
              'Your Account cannot file connector.hold for another Account',
              'requester',
              '4.1',
              'filer standing is what the chain-root Account could do directly',
              { tier: ctx.tier },
            );
          }
        }
      }
    }
  }

  const op = change.operation;
  if (!isAcceptedOperation(CONNECTOR_HOLD_OPERATIONS, op)) {
    throw refuse(
      422,
      'OPERATION_REQUIRED',
      "connector.hold requires operation 'set', 'clear', or 'release'",
      'requester',
      '3.7',
      "operation is 'set', 'clear', or 'release'",
      { field: 'operation' },
    );
  }

  if (op === 'set') {
    onlyKeys(change, 'connector.hold (set)', [
      'operation',
      'connectorIds',
      'reasonCode',
      'reasonText',
      'expiresAt',
      'agentsOnly',
      'newCrossing',
    ]);
    const ids = parseConnectorIds(change.connectorIds);
    const reasonCode = change.reasonCode;
    if (typeof reasonCode !== 'string' || !HOLD_REASON_CODE.test(reasonCode)) {
      throw refuse(
        422,
        'INVALID_CONNECTOR_HOLD_VALUE',
        'reasonCode must be a short lower-case code (a-z, 0-9, -; at most 64)',
        'requester',
        '3.7',
        'reasonCode is valid',
        { field: 'reasonCode' },
      );
    }
    const rawReasonText = change.reasonText;
    if (typeof rawReasonText !== 'string' || rawReasonText.trim().length === 0 || rawReasonText.length > 300) {
      throw refuse(
        422,
        'INVALID_CONNECTOR_HOLD_VALUE',
        'reasonText must be 1 to 300 characters',
        'requester',
        '3.7',
        'reasonText is 1..300 characters',
        { field: 'reasonText' },
      );
    }
    const reasonText = rawReasonText.trim();
    if (change.agentsOnly !== undefined && typeof change.agentsOnly !== 'boolean') {
      throw refuse(422, 'INVALID_CONNECTOR_HOLD_VALUE', 'agentsOnly must be a boolean', 'requester', '3.7', 'agentsOnly is boolean');
    }
    if (change.newCrossing !== undefined && typeof change.newCrossing !== 'boolean') {
      throw refuse(422, 'INVALID_CONNECTOR_HOLD_VALUE', 'newCrossing must be a boolean', 'requester', '3.7', 'newCrossing is boolean');
    }
    let expiresAt: string | null = null;
    if (change.expiresAt !== undefined && change.expiresAt !== null) {
      if (typeof change.expiresAt !== 'string' || Number.isNaN(Date.parse(change.expiresAt))) {
        throw refuse(422, 'INVALID_CONNECTOR_HOLD_VALUE', 'expiresAt must be an ISO-8601 time', 'requester', '3.7', 'expiresAt is ISO-8601');
      }
      expiresAt = new Date(change.expiresAt).toISOString();
      const future = await pool.query('SELECT $1::timestamptz > now() AS ok', [expiresAt]);
      if (!future.rows[0]?.ok) {
        throw refuse(422, 'INVALID_CONNECTOR_HOLD_VALUE', 'expiresAt must be in the future', 'requester', '3.7', 'expiresAt is in the future');
      }
    }

    const found = await pool.query(
      `SELECT c.id::text AS id, c.handle, c.status, a.id::text AS account_id, a.handle AS account_handle,
              EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = c.id) AS hold_connector
         FROM principals c JOIN principals a ON a.id = c.parent_principal_id
        WHERE c.id = ANY($1::uuid[]) AND c.kind = 'service' AND a.parent_principal_id IS NULL AND a.kind = 'human'
        ORDER BY c.id`,
      [ids],
    );
    if (found.rows.length !== ids.length) {
      throw refuse(
        404,
        'CONNECTOR_HOLD_CONNECTOR_NOT_FOUND',
        'One or more connectors are not found',
        'target',
        '4.2',
        'all named connectors exist',
      );
    }
    const accounts = new Set<string>(found.rows.map((r: any) => lower(String(r.account_id))));
    if (accounts.size !== 1) {
      throw refuse(
        422,
        'CONNECTOR_HOLD_ONE_ACCOUNT',
        'A batch names the connectors of one Account only',
        'target',
        '3.7',
        'a batch names connectors of one Account only',
      );
    }
    const accountId = [...accounts][0];
    const rawSetTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
    if (rawSetTargetId) {
      if (!UUID_PATTERN.test(rawSetTargetId)) {
        throw refuse(
          422,
          'INVALID_TARGET_ID',
          'connector.hold targetId must be the owning Account UUID or a named connector UUID',
          'requester',
          '3.7',
          'targetId is a valid UUID',
        );
      }
      const normSetTargetId = lower(rawSetTargetId);
      if (normSetTargetId !== accountId && !ids.includes(normSetTargetId)) {
        throw refuse(
          422,
          'TARGET_ID_MISMATCH',
          'connector.hold targetId must match the owning Account or one of connectorIds',
          'requester',
          '3.7',
          'targetId matches the owning Account or connectorIds',
        );
      }
    }
    if (!isAdminOrRoot && accountId !== lower(ctx.accountId)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Your Account cannot file connector.hold for another Account’s connectors',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }
    if (found.rows.some((r: any) => r.hold_connector === true)) {
      throw refuse(
        422,
        'CONNECTOR_HOLD_EXEMPT',
        "An Account's hold Connector is exempt from holds",
        'target',
        '3.7',
        "an Account's hold Connector is exempt from holds",
      );
    }

    const openHolds = await pool.query(
      `SELECT id::text AS id FROM connector_holds
        WHERE connector_id = ANY($1::uuid[]) AND closed_at IS NULL AND (expires_at IS NULL OR expires_at > now())
        ORDER BY id`,
      [ids],
    );
    const openHoldIds = openHolds.rows.map((r: any) => lower(String(r.id)));

    return {
      targetType: CONNECTOR_HOLD_TARGET,
      targetId: accountId,
      targetObjects: null,
      grantee: null,
      before: {
        operation: 'set',
        accountId,
        connectorIds: ids,
        openHoldIds,
      },
      requested: {
        operation: 'set',
        connectorIds: ids,
        reasonCode,
        reasonText,
        agentsOnly: change.agentsOnly === true,
        newCrossing: change.newCrossing === true,
        expiresAt,
      },
      objects: [{ objectId: `principal:${accountId}`, ownerIds: [accountId] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `connector.hold set (${reasonCode}) on ${found.rows[0].account_handle}`,
    };
  }

  if (op === 'clear') {
    onlyKeys(change, 'connector.hold (clear)', ['operation', 'connectorIds', 'reason']);
    const ids = parseConnectorIds(change.connectorIds);
    const reason = change.reason;
    if (reason !== 'reset' && reason !== 'budget-removed') {
      throw refuse(
        422,
        'INVALID_CONNECTOR_HOLD_VALUE',
        "connector.hold clear requires reason 'reset' or 'budget-removed'",
        'requester',
        '3.7',
        "reason is 'reset' or 'budget-removed'",
        { field: 'reason' },
      );
    }

    const found = await pool.query(
      `SELECT c.id::text AS id, a.id::text AS account_id, a.handle AS account_handle
         FROM principals c JOIN principals a ON a.id = c.parent_principal_id
        WHERE c.id = ANY($1::uuid[]) AND c.kind = 'service' AND a.parent_principal_id IS NULL AND a.kind = 'human'
        ORDER BY c.id`,
      [ids],
    );
    if (found.rows.length !== ids.length) {
      throw refuse(
        404,
        'CONNECTOR_HOLD_CONNECTOR_NOT_FOUND',
        'One or more connectors are not found',
        'target',
        '4.2',
        'all named connectors exist',
      );
    }
    const accounts = new Set<string>(found.rows.map((r: any) => lower(String(r.account_id))));
    if (accounts.size !== 1) {
      throw refuse(
        422,
        'CONNECTOR_HOLD_ONE_ACCOUNT',
        'A batch names the connectors of one Account only',
        'target',
        '3.7',
        'a batch names connectors of one Account only',
      );
    }
    const accountId = [...accounts][0];
    const rawClearTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
    if (rawClearTargetId) {
      if (!UUID_PATTERN.test(rawClearTargetId)) {
        throw refuse(
          422,
          'INVALID_TARGET_ID',
          'connector.hold targetId must be the owning Account UUID or a named connector UUID',
          'requester',
          '3.7',
          'targetId is a valid UUID',
        );
      }
      const normClearTargetId = lower(rawClearTargetId);
      if (normClearTargetId !== accountId && !ids.includes(normClearTargetId)) {
        throw refuse(
          422,
          'TARGET_ID_MISMATCH',
          'connector.hold targetId must match the owning Account or one of connectorIds',
          'requester',
          '3.7',
          'targetId matches the owning Account or connectorIds',
        );
      }
    }
    if (!isAdminOrRoot && accountId !== lower(ctx.accountId)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Your Account cannot file connector.hold for another Account’s connectors',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }

    const open = await pool.query(
      `SELECT id::text AS id, connector_id::text AS connector_id, holder_kind
         FROM connector_holds
        WHERE connector_id = ANY($1::uuid[]) AND closed_at IS NULL
        ORDER BY connector_id, id`,
      [ids],
    );
    const heldConnectors = new Set<string>(open.rows.map((r: any) => lower(String(r.connector_id))));
    if (heldConnectors.size !== ids.length) {
      throw refuse(
        404,
        'CONNECTOR_HOLD_NOT_FOUND',
        'One or more of the named connectors has no open hold to clear',
        'target',
        '4.2',
        'every named connector has an open hold',
      );
    }
    if (!isAdminOrRoot && open.rows.some((r: any) => r.holder_kind === 'administrator')) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Only an administrator can clear a hold opened by an administrator',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
      );
    }

    return {
      targetType: CONNECTOR_HOLD_TARGET,
      targetId: accountId,
      targetObjects: null,
      grantee: null,
      before: {
        operation: 'clear',
        accountId,
        connectorIds: ids,
        openHoldIds: open.rows.map((r: any) => lower(String(r.id))),
      },
      requested: {
        operation: 'clear',
        connectorIds: ids,
        reason,
      },
      objects: [{ objectId: `principal:${accountId}`, ownerIds: [accountId] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `connector.hold clear (${reason}) on ${found.rows[0].account_handle}`,
    };
  }

  // op === 'release'
  onlyKeys(change, 'connector.hold (release)', ['operation', 'extraShare', 'extraAmount', 'durationHours']);
  const rawHoldId = String(input.targetId ?? '').trim();
  if (!rawHoldId || !UUID_PATTERN.test(rawHoldId)) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      "connector.hold with operation 'release' requires targetId to be the hold UUID",
      'requester',
      '3.7',
      'targetId is the hold UUID',
    );
  }
  const holdId = lower(rawHoldId);

  const positive = (value: unknown, max: number | null): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && (max === null || value <= max);
  if (change.extraShare !== undefined && !positive(change.extraShare, 100)) {
    throw refuse(
      422,
      'INVALID_CONNECTOR_HOLD_VALUE',
      'extraShare must be a number above 0 and at most 100',
      'requester',
      '3.7',
      'extraShare is in (0, 100]',
      { field: 'extraShare' },
    );
  }
  if (change.extraAmount !== undefined && !positive(change.extraAmount, null)) {
    throw refuse(
      422,
      'INVALID_CONNECTOR_HOLD_VALUE',
      'extraAmount must be a number above 0',
      'requester',
      '3.7',
      'extraAmount > 0',
      { field: 'extraAmount' },
    );
  }
  if (change.durationHours !== undefined && !positive(change.durationHours, MAX_RELEASE_HOURS)) {
    throw refuse(
      422,
      'INVALID_CONNECTOR_HOLD_VALUE',
      `durationHours must be a number above 0 and at most ${MAX_RELEASE_HOURS}`,
      'requester',
      '3.7',
      `durationHours is in (0, ${MAX_RELEASE_HOURS}]`,
      { field: 'durationHours' },
    );
  }
  const durationHours = (change.durationHours as number | undefined) ?? DEFAULT_RELEASE_HOURS;

  const hq = await pool.query(
    `SELECT id::text AS id, connector_id::text AS connector_id, account_id::text AS account_id,
            holder_principal_id::text AS holder_principal_id, holder_kind, reason_code,
            (closed_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS in_force
       FROM connector_holds WHERE id = $1`,
    [holdId],
  );
  if (hq.rows.length === 0) {
    throw refuse(404, 'CONNECTOR_HOLD_NOT_FOUND', 'No connector hold with that id', 'target', '4.2', 'the hold exists');
  }
  const hold = hq.rows[0];
  const accountId = lower(String(hold.account_id));

  if (!isAdminOrRoot) {
    if (accountId !== lower(ctx.accountId)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Your Account cannot file connector.hold release for another Account’s hold',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
      );
    }
    if (hold.holder_kind === 'administrator') {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'Only an administrator can release a hold opened by an administrator',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
      );
    }
  }

  if (hold.in_force !== true) {
    throw refuse(
      409,
      'CONNECTOR_HOLD_NOT_IN_FORCE',
      'This hold is not in force; there is nothing to release',
      'target',
      '4.2',
      'the hold is in force',
    );
  }

  return {
    targetType: CONNECTOR_HOLD_TARGET,
    targetId: holdId,
    targetObjects: null,
    grantee: null,
    before: {
      operation: 'release',
      holdId,
      accountId,
      connectorId: lower(String(hold.connector_id)),
      holderPrincipalId: lower(String(hold.holder_principal_id)),
      holderKind: String(hold.holder_kind),
      reasonCode: String(hold.reason_code),
      inForce: true,
    },
    requested: {
      operation: 'release',
      extraShare: change.extraShare ?? null,
      extraAmount: change.extraAmount ?? null,
      durationHours,
    },
    objects: [{ objectId: `principal:${accountId}`, ownerIds: [accountId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `connector.hold release ${holdId}`,
  };
}

export async function connectorHoldStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const op = String(requested.operation);

  if (op === 'set') {
    const ids = (requested.connectorIds as string[]).map(lower);
    const cq = await client.query(
      `SELECT id::text AS id FROM principals
        WHERE id = ANY($1::uuid[]) AND status = 'active' FOR UPDATE`,
      [ids],
    );
    if (cq.rows.length !== ids.length) {
      return 'one or more target connectors are no longer active';
    }
    const openHolds = await client.query(
      `SELECT id::text AS id FROM connector_holds
        WHERE connector_id = ANY($1::uuid[]) AND closed_at IS NULL AND (expires_at IS NULL OR expires_at > now())
        ORDER BY id FOR UPDATE`,
      [ids],
    );
    const liveIds = openHolds.rows.map((r: any) => lower(String(r.id)));
    const expectedIds = ((before.openHoldIds as string[]) ?? []).map(lower);
    if (JSON.stringify(liveIds) !== JSON.stringify(expectedIds)) {
      return 'the open holds on the target connectors changed meanwhile';
    }
    return null;
  }

  if (op === 'clear') {
    const ids = (requested.connectorIds as string[]).map(lower);
    const open = await client.query(
      `SELECT id::text AS id FROM connector_holds
        WHERE connector_id = ANY($1::uuid[]) AND closed_at IS NULL
        ORDER BY connector_id, id FOR UPDATE`,
      [ids],
    );
    const liveIds = open.rows.map((r: any) => lower(String(r.id)));
    const expectedIds = ((before.openHoldIds as string[]) ?? []).map(lower);
    if (JSON.stringify(liveIds) !== JSON.stringify(expectedIds)) {
      return 'the open holds on the target connectors changed meanwhile';
    }
    return null;
  }

  // op === 'release'
  const holdId = String(row.target_id);
  const hq = await client.query(
    `SELECT id::text AS id, (closed_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS in_force
       FROM connector_holds WHERE id = $1 FOR UPDATE`,
    [holdId],
  );
  if (hq.rows.length === 0 || hq.rows[0].in_force !== true) {
    return 'the connector hold is no longer in force';
  }
  return null;
}

export async function applyConnectorHoldTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const before = parseSpecBefore(row);
  const op = String(approved.operation);
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);

  try {
    if (op === 'set') {
      const ids = (approved.connectorIds as string[]).map(lower);
      const accountId = lower(String(before.accountId ?? row.target_id));
      const holderPrincipalId = input.deciderPrincipalId;
      const holderKind: 'account' | 'administrator' =
        input.deciderStanding === 'owner' ? 'account' : 'administrator';
      const reasonCode = String(approved.reasonCode);
      const reasonText = String(approved.reasonText);
      const agentsOnly = approved.agentsOnly === true;
      const newCrossing = approved.newCrossing === true;
      const expiresAt = approved.expiresAt ?? null;

      if (!newCrossing) {
        const windows = await client.query(
          `SELECT connector_id::text AS connector_id, max(until_at) AS until_at
             FROM connector_hold_release_windows
            WHERE connector_id = ANY($1::uuid[]) AND holder_principal_id = $2 AND until_at > now()
            GROUP BY connector_id ORDER BY connector_id`,
          [ids, holderPrincipalId],
        );
        if (windows.rows.length > 0) {
          throw refuse(
            409,
            'HOLD_RELEASED_UNTIL',
            'A release window is open on one or more target connectors; set newCrossing: true to override',
            'target',
            '7.1',
            'no active release window blocks hold set unless newCrossing is true',
          );
        }
      }

      const opened: string[] = [];
      const kept: string[] = [];
      for (const connectorId of ids) {
        const existing = (
          await client.query(
            `SELECT id::text AS id, (expires_at IS NOT NULL AND expires_at <= now()) AS expired, reason_code
               FROM connector_holds
              WHERE connector_id = $1 AND holder_principal_id = $2 AND closed_at IS NULL FOR UPDATE`,
            [connectorId, holderPrincipalId],
          )
        ).rows[0];
        if (existing && !existing.expired) {
          kept.push(String(existing.id));
          continue;
        }
        if (existing) {
          await client.query(`UPDATE connector_holds SET closed_at = now(), closed_how = 'expired' WHERE id = $1`, [
            existing.id,
          ]);
          await client.query(
            `INSERT INTO connector_hold_events (hold_id, connector_id, account_id, event, actor_principal_id, reason_code)
             VALUES ($1, $2, $3, 'expired', NULL, $4)`,
            [existing.id, connectorId, accountId, String(existing.reason_code)],
          );
        }
        const inserted = await client.query(
          `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text, agents_only, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text AS id`,
          [connectorId, accountId, holderPrincipalId, holderKind, reasonCode, reasonText, agentsOnly, expiresAt],
        );
        const id = String(inserted.rows[0].id);
        opened.push(id);
        await client.query(
          `INSERT INTO connector_hold_events (hold_id, connector_id, account_id, event, actor_principal_id, reason_code)
           VALUES ($1, $2, $3, 'set', $4, $5)`,
          [id, connectorId, accountId, holderPrincipalId, reasonCode],
        );
      }

      await auditService.record(
        {
          action: 'connector.hold.set',
          actor,
          resourceType: 'connector_hold',
          resourceId: opened[0] ?? kept[0] ?? null,
          metadata: {
            accountId,
            holderKind,
            connectorIds: ids,
            reasonCode,
            agentsOnly,
            expiresAt,
            newCrossing,
            opened,
            kept,
            stepUp,
            stepUpTokenId: stepUp.tokenId,
            stepUpMethod: stepUp.method,
            decisionLedger: ledger,
          },
        },
        client,
      );

      return {
        after: {
          operation: 'set',
          accountId,
          opened,
          kept,
        },
        effect: {
          opened,
          kept,
        },
        revertAt: null,
      };
    }

    if (op === 'clear') {
      // Section 8.3: the direct door refuses a clear to every person
      // (HOLD_RELEASE_REQUIRED: a person releases, with step-up); only an
      // Account's hold Connector clears. A decider is a person, so an
      // approval never clears either.
      throw refuse(403, 'HOLD_RELEASE_REQUIRED',
        'A person lifts a hold by releasing it, never by a clear: an approval never does what its decider could not do directly',
        'decider', '8.3', 'only an Account\'s hold Connector clears a hold');
    }

    // op === 'release'
    const holdId = lower(String(row.target_id));
    const accountId = lower(String(before.accountId));
    const connectorId = lower(String(before.connectorId));
    const holderPrincipalId = lower(String(before.holderPrincipalId));
    const holderKind = String(before.holderKind);
    const reasonCode = String(before.reasonCode);
    const hours = Number(approved.durationHours ?? DEFAULT_RELEASE_HOURS);

    if (input.deciderStanding === 'owner' && holderKind === 'administrator') {
      throw refuse(
        403,
        'HOLD_RELEASE_REQUIRES_ADMINISTRATOR',
        'Only an administrator releases a hold an administrator opened',
        'decider',
        '5.1',
        'only an administrator releases a hold an administrator opened',
      );
    }

    await client.query(`UPDATE connector_holds SET closed_at = now(), closed_by = $2, closed_how = 'released' WHERE id = $1`, [
      holdId,
      input.deciderPrincipalId,
    ]);
    await client.query(
      `INSERT INTO connector_hold_release_windows (hold_id, connector_id, holder_principal_id, released_by, extra_share, extra_amount, until_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7::double precision * 3600))`,
      [
        holdId,
        connectorId,
        holderPrincipalId,
        input.deciderPrincipalId,
        approved.extraShare ?? null,
        approved.extraAmount ?? null,
        hours,
      ],
    );
    await client.query(
      `INSERT INTO connector_hold_events (hold_id, connector_id, account_id, event, actor_principal_id, reason_code)
       VALUES ($1, $2, $3, 'released', $4, $5)`,
      [holdId, connectorId, accountId, input.deciderPrincipalId, reasonCode],
    );

    await auditService.record(
      {
        action: 'connector.hold.release',
        actor,
        resourceType: 'connector_hold',
        resourceId: holdId,
        metadata: {
          accountId,
          connectorId,
          holderKind,
          reasonCode,
          extraShare: approved.extraShare ?? null,
          extraAmount: approved.extraAmount ?? null,
          durationHours: hours,
          stepUp,
          stepUpTokenId: stepUp.tokenId,
          stepUpMethod: stepUp.method,
          decisionLedger: ledger,
        },
      },
      client,
    );

    return {
      after: {
        operation: 'release',
        holdId,
        accountId,
        connectorId,
        closedHow: 'released',
        durationHours: hours,
      },
      effect: {
        holdId,
        released: true,
        durationHours: hours,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Target Registration
// ═══════════════════════════════════════════════════════════════════════════

export function registerT3aIdentityChangeTargets(): void {
  defineChangeTarget({
    type: IDENTITY_HOME_GROUP_TARGET,
    family: 'identity',
    actIds: ['PR8'],
    filerTier: 'owner',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: [...IDENTITY_HOME_GROUP_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
      caseDGroupFields: ['groupId'],
    },
    built: true,
    summary: "Set an Account's home Group pointer to a featured Group the Account belongs to",
    resolve: resolveIdentityHomeGroupFiling,
    stale: identityHomeGroupStaleReason,
    apply: applyIdentityHomeGroupTarget,
  });

  defineChangeTarget({
    type: IDENTITY_MAIN_APPOINTMENT_TARGET,
    family: 'identity',
    actIds: ['PR9'],
    filerTier: 'owner',
    decider: {
      tier: 'account',
      rule: "Only the Account that owns the Connector, signed in to the dashboard, with step-up: the same act the owner-control door admits. Neither root nor an administrator appoints another Account's Main.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: [...IDENTITY_MAIN_APPOINTMENT_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: "Appoint an active Connector as the Account's main Connector",
    resolve: resolveIdentityMainAppointmentFiling,
    stale: identityMainAppointmentStaleReason,
    apply: applyIdentityMainAppointmentTarget,
    deciderAccount: mainAppointmentDeciderAccount,
  });

  defineChangeTarget({
    type: CONNECTOR_OBJECT_CAP_TARGET,
    family: 'identity',
    actIds: ['CN1'],
    filerTier: 'user',
    decider: {
      tier: 'account',
      rule: "Only the Account that owns the Connector on its own stored login session (root/administrator not substituted), with step-up.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: [...CONNECTOR_OBJECT_CAP_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Set or change own_expression.objects on a direct non-Main Connector of your Account',
    resolve: resolveConnectorObjectCapFiling,
    stale: connectorObjectCapStaleReason,
    apply: applyConnectorObjectCapTarget,
    deciderAccount: mainAppointmentDeciderAccount,
  });

  defineChangeTarget({
    type: CONNECTOR_REGISTER_TARGET,
    family: 'service',
    actIds: ['SV1', 'SV2'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: "Root, or an administrator signed in to the dashboard with services:write, with step-up. Only root registers a Connector under another Account; a first credential lies within the decider's own scopes.",
    },
    storedSession: true,
    objectType: 'service',
    fields: [...CONNECTOR_REGISTER_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'target_id',
      caseDPrincipalFields: ['ownerAccountId'],
    },
    built: true,
    summary: 'Register a Connector Service and paired principal under an Account',
    resolve: resolveConnectorRegisterFiling,
    stale: connectorRegisterStaleReason,
    apply: applyConnectorRegisterTarget,
  });

  defineChangeTarget({
    type: CONNECTOR_HOLD_ENROLMENT_TARGET,
    family: 'service',
    actIds: ['CH1', 'CH2'],
    filerTier: 'owner',
    decider: {
      tier: 'account',
      rule: 'Only the Account that enrols or leaves, signed in to the dashboard with a role that may write, with step-up: the same act the enrolment door admits.',
    },
    storedSession: true,
    objectType: 'principal',
    fields: [...CONNECTOR_HOLD_ENROLMENT_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'account_owner_or_admin',
      caseC: 'none',
    },
    built: true,
    summary: 'Enrol an Account in or leave Budgets connector holds',
    resolve: resolveConnectorHoldEnrolmentFiling,
    stale: connectorHoldEnrolmentStaleReason,
    apply: applyConnectorHoldEnrolmentTarget,
    deciderAccount: holdEnrolmentDeciderAccount,
  });

  defineChangeTarget({
    type: CONNECTOR_HOLD_TARGET,
    family: 'service',
    actIds: ['CH3', 'CH4', 'CH5'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['services:write'],
      rule: 'Root, or an administrator signed in to the dashboard with services:write, with step-up.',
    },
    storedSession: true,
    objectType: 'principal',
    fields: [...CONNECTOR_HOLD_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Set, clear, or release connector quota holds',
    resolve: resolveConnectorHoldFiling,
    stale: connectorHoldStaleReason,
    apply: applyConnectorHoldTarget,
  });
}

registerT3aIdentityChangeTargets();
