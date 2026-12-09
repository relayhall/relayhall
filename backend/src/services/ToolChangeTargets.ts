/**
 * ToolChangeTargets.ts — F9 Tool Registry v1.5 change-request targets (`e624356a`, `E1053`):
 *   1. `tool.connector.enable`
 *   2. `tool.connector.disable`
 *   3. `tool.connector.owner`
 *   4. `tool.manager_group.set`
 *
 * Every target delegates `apply` to the exact same transactional `*Within` service core
 * used by direct dashboard routes (`routes/tools.ts`) so direct and change-request seams stay identical.
 */
import type { PoolClient } from 'pg';
import type { AuditActor } from './AuditService';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import { toolRegistryService, ToolRegistryError } from './ToolRegistryService';

export const TOOL_CONNECTOR_ENABLE_TARGET = 'tool.connector.enable' as const;
export const TOOL_CONNECTOR_DISABLE_TARGET = 'tool.connector.disable' as const;
export const TOOL_CONNECTOR_OWNER_TARGET = 'tool.connector.owner' as const;
export const TOOL_MANAGER_GROUP_SET_TARGET = 'tool.manager_group.set' as const;

export const TOOL_CONNECTOR_SWITCH_FIELDS = ['reason'] as const;
export const TOOL_CONNECTOR_OWNER_FIELDS = ['ownerPrincipalId', 'reason'] as const;
export const TOOL_MANAGER_GROUP_SET_FIELDS = ['managerGroupPrincipalId', 'reason'] as const;

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function lower(value: string): string {
  return value.trim().toLowerCase();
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

function onlyKeys(obj: Record<string, unknown>, targetType: string, allowed: readonly string[]): void {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw refuse(422, 'INVALID_CHANGE_BODY', `${targetType} requires a JSON object in change`, 'requester', '3.7', `${targetType} admits ${allowed.join(', ')}`);
  }
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(422, 'UNKNOWN_FIELD', `unknown field on ${targetType}: ${extra.join(', ')}`,
      'requester', '3.7', `${targetType} admits only ${allowed.join(', ')}`, { fields: extra });
  }
}

function mapServiceError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof ToolRegistryError) {
    throw refuse(e.status, e.code, e.message, e.status === 404 ? 'target' : 'requester', '7.1', e.message, e.extra);
  }
  throw e;
}

function extractStepUp(input: any): { tokenId: string; method: string } {
  return {
    tokenId: String(input.stepUp?.tokenId ?? input.evidence?.tokenId ?? ''),
    method: String(input.stepUp?.method ?? input.evidence?.method ?? 'password'),
  };
}

function optionalReason(change: Record<string, unknown>): string | undefined {
  if (change.reason === undefined) return undefined;
  if (typeof change.reason !== 'string') {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'reason must be a string', 'requester', '3.7', 'reason is text', { field: 'reason' });
  }
  const trimmed = change.reason.trim();
  return trimmed ? trimmed.slice(0, 500) : undefined;
}

function assertAdminOrRootFiler(ctx: { tier: 'root' | 'administrator' | 'user' }, targetType: string): void {
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(403, 'REQUEST_STANDING_NONE',
      `an ordinary user has no standing to file ${targetType}: root or an administrator files it`,
      'requester', '4.1', `${targetType} is filed by root or an administrator`, { tier: ctx.tier });
  }
}

async function resolveConnectorSwitch(
  targetType: typeof TOOL_CONNECTOR_ENABLE_TARGET | typeof TOOL_CONNECTOR_DISABLE_TARGET,
  input: any,
  change: Record<string, unknown>,
) {
  onlyKeys(change, targetType, TOOL_CONNECTOR_SWITCH_FIELDS);
  const targetRef = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!targetRef) {
    throw refuse(422, 'INVALID_CONNECTOR_SERVICE', `${targetType} requires targetId naming a Connector service`, 'requester', '3.7', 'Connector service targetId required');
  }
  let settings;
  try {
    settings = await toolRegistryService.getConnectorSettings(targetRef);
  } catch (e) {
    mapServiceError(e);
  }
  const desiredEnabled = targetType === TOOL_CONNECTOR_ENABLE_TARGET;
  if (settings.isEnabled === desiredEnabled) {
    throw refuse(409, 'ALREADY_HELD', `Connector '${settings.slug}' tool dispatch is already ${desiredEnabled ? 'enabled' : 'disabled'}`, 'target', '4.2', 'change requests a state transition');
  }
  const reason = optionalReason(change);
  return {
    targetType,
    targetId: settings.serviceId,
    targetObjects: null,
    grantee: null,
    before: { serviceId: settings.serviceId, slug: settings.slug, isEnabled: settings.isEnabled, hasSettingsRow: settings.hasSettingsRow },
    requested: { serviceId: settings.serviceId, isEnabled: desiredEnabled, ...(reason ? { reason } : {}) },
    objects: [{ objectId: settings.serviceId, ownerIds: settings.ownerPrincipalId ? [settings.ownerPrincipalId] : [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `${targetType} ${settings.slug}`,
  };
}

async function staleConnectorSwitch(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const serviceId = String(spec.before?.serviceId ?? row.target_id);
  const svc = (await client.query(`SELECT kind, status FROM services WHERE id = $1::uuid`, [serviceId])).rows[0];
  if (!svc || svc.kind !== 'connector' || svc.status === 'retired') return 'connector service is no longer active';
  const cur = (await client.query('SELECT is_enabled FROM connector_tool_settings WHERE service_id = $1::uuid', [serviceId])).rows[0];
  const currentEnabled = cur ? Boolean(cur.is_enabled) : false;
  if (currentEnabled === Boolean(spec.requested?.isEnabled)) {
    return `connector tool dispatch is already ${currentEnabled ? 'enabled' : 'disabled'}`;
  }
  return null;
}

async function applyConnectorSwitch(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
) {
  try {
    const serviceId = String(approved.serviceId ?? row.target_id);
    const enabled = Boolean(approved.isEnabled);
    const updated = await toolRegistryService.setConnectorEnabledWithin(client, serviceId, enabled, actor, {
      seam: 'change-request',
      stepUp: extractStepUp(input),
      approvalId: String(row.id),
      deciderStanding: String(input.deciderStanding ?? 'administrator'),
    });
    return {
      after: { serviceId: updated.serviceId, isEnabled: updated.isEnabled, revision: updated.revision },
      effect: { connectorSettings: updated },
      revertAt: null,
    };
  } catch (e) {
    mapServiceError(e);
  }
}

async function resolveConnectorOwner({ input, change, ctx }: { input: any; change: Record<string, unknown>; ctx: { tier: 'root' | 'administrator' | 'user' } }) {
  assertAdminOrRootFiler(ctx, TOOL_CONNECTOR_OWNER_TARGET);
  onlyKeys(change, TOOL_CONNECTOR_OWNER_TARGET, TOOL_CONNECTOR_OWNER_FIELDS);
  const targetRef = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!targetRef) {
    throw refuse(422, 'INVALID_CONNECTOR_SERVICE', 'tool.connector.owner requires targetId naming a Connector service', 'requester', '3.7', 'Connector service targetId required');
  }
  let settings;
  let nextOwner: string | null;
  try {
    settings = await toolRegistryService.getConnectorSettings(targetRef);
    const rawOwner = change.ownerPrincipalId === undefined ? null : change.ownerPrincipalId;
    if (rawOwner !== null && typeof rawOwner !== 'string') {
      throw new ToolRegistryError(422, 'INVALID_TOOL_OWNER', 'ownerPrincipalId must be a valid principal UUID or null');
    }
    nextOwner = await toolRegistryService.validateConnectorOwnerValue(rawOwner as string | null);
  } catch (e) {
    mapServiceError(e);
  }
  const curOwner = settings.ownerPrincipalId ? lower(settings.ownerPrincipalId) : null;
  if (curOwner === nextOwner) {
    throw refuse(409, 'ALREADY_HELD', `Connector '${settings.slug}' already holds that tool owner`, 'target', '4.2', 'change requests a new owner');
  }
  const reason = optionalReason(change);
  return {
    targetType: TOOL_CONNECTOR_OWNER_TARGET,
    targetId: settings.serviceId,
    targetObjects: null,
    grantee: null,
    before: { serviceId: settings.serviceId, slug: settings.slug, ownerPrincipalId: curOwner },
    requested: { serviceId: settings.serviceId, ownerPrincipalId: nextOwner, ...(reason ? { reason } : {}) },
    objects: [{ objectId: settings.serviceId, ownerIds: curOwner ? [curOwner] : [] }],
    scope: { projectIds: [], reportIds: [], groupIds: nextOwner ? [nextOwner] : [] },
    lifetime: null,
    subject: `tool.connector.owner ${settings.slug}`,
  };
}

async function staleConnectorOwner(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const serviceId = String(spec.before?.serviceId ?? row.target_id);
  const svc = (await client.query(`SELECT kind, status FROM services WHERE id = $1::uuid`, [serviceId])).rows[0];
  if (!svc || svc.kind !== 'connector' || svc.status === 'retired') return 'connector service is no longer active';
  const cur = (await client.query('SELECT owner_principal_id FROM connector_tool_settings WHERE service_id = $1::uuid', [serviceId])).rows[0];
  const curOwner = cur?.owner_principal_id ? lower(String(cur.owner_principal_id)) : null;
  const beforeOwner = spec.before?.ownerPrincipalId ? lower(String(spec.before.ownerPrincipalId)) : null;
  if (curOwner !== beforeOwner) return 'connector tool owner changed since request was filed';
  const nextOwner = spec.requested?.ownerPrincipalId ? String(spec.requested.ownerPrincipalId) : null;
  if (nextOwner !== null) {
    try {
      await toolRegistryService.validateConnectorOwnerValue(nextOwner, client);
    } catch {
      return 'requested tool owner is no longer an active person Account or active Group';
    }
  }
  return null;
}

async function applyConnectorOwner(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const serviceId = String(approved.serviceId ?? row.target_id);
    const ownerPrincipalId = approved.ownerPrincipalId === undefined ? null : (approved.ownerPrincipalId ? String(approved.ownerPrincipalId) : null);
    const updated = await toolRegistryService.setConnectorOwnerWithin(client, serviceId, ownerPrincipalId, actor, {
      seam: 'change-request',
      stepUp: extractStepUp(input),
      approvalId: String(row.id),
      deciderStanding: String(input.deciderStanding ?? 'administrator'),
    });
    return {
      after: { serviceId: updated.serviceId, ownerPrincipalId: updated.ownerPrincipalId, revision: updated.revision },
      effect: { connectorSettings: updated },
      revertAt: null,
    };
  } catch (e) {
    mapServiceError(e);
  }
}

async function resolveManagerGroupSet({ change, ctx }: { change: Record<string, unknown>; ctx: { tier: 'root' | 'administrator' | 'user' } }) {
  assertAdminOrRootFiler(ctx, TOOL_MANAGER_GROUP_SET_TARGET);
  onlyKeys(change, TOOL_MANAGER_GROUP_SET_TARGET, TOOL_MANAGER_GROUP_SET_FIELDS);
  let current;
  let nextGroup: string | null;
  try {
    current = await toolRegistryService.getManagerGroupSettings();
    const rawGroup = change.managerGroupPrincipalId === undefined ? null : change.managerGroupPrincipalId;
    if (rawGroup !== null && typeof rawGroup !== 'string') {
      throw new ToolRegistryError(422, 'INVALID_MANAGER_GROUP', 'managerGroupPrincipalId must be a valid Group UUID or null');
    }
    nextGroup = await toolRegistryService.validateManagerGroupValue(rawGroup as string | null);
  } catch (e) {
    mapServiceError(e);
  }
  const curGroup = current.managerGroupPrincipalId ? lower(current.managerGroupPrincipalId) : null;
  if (curGroup === nextGroup) {
    throw refuse(409, 'ALREADY_HELD', 'Tool Managers Group already holds that value', 'target', '4.2', 'change requests a new Tool Managers Group');
  }
  const reason = optionalReason(change);
  return {
    targetType: TOOL_MANAGER_GROUP_SET_TARGET,
    targetId: 'tool-registry-settings',
    targetObjects: null,
    grantee: null,
    before: { managerGroupPrincipalId: curGroup, revision: current.revision },
    requested: { managerGroupPrincipalId: nextGroup, ...(reason ? { reason } : {}) },
    objects: [{ objectId: 'tool-registry-settings', ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: nextGroup ? [nextGroup] : [] },
    lifetime: null,
    subject: nextGroup ? `tool.manager_group.set ${nextGroup}` : 'tool.manager_group.set clear',
  };
}

async function staleManagerGroupSet(client: PoolClient, _row: any, spec: Record<string, any>): Promise<string | null> {
  const cur = (await client.query('SELECT manager_group_principal_id FROM tool_registry_settings WHERE id = TRUE')).rows[0];
  const curGroup = cur?.manager_group_principal_id ? lower(String(cur.manager_group_principal_id)) : null;
  const beforeGroup = spec.before?.managerGroupPrincipalId ? lower(String(spec.before.managerGroupPrincipalId)) : null;
  if (curGroup !== beforeGroup) return 'Tool Managers Group changed since request was filed';
  const nextGroup = spec.requested?.managerGroupPrincipalId ? String(spec.requested.managerGroupPrincipalId) : null;
  if (nextGroup !== null) {
    try {
      await toolRegistryService.validateManagerGroupValue(nextGroup, client);
    } catch {
      return 'requested Tool Managers Group is no longer an active local-only Group';
    }
  }
  return null;
}

async function applyManagerGroupSet(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const groupId = approved.managerGroupPrincipalId === undefined ? null : (approved.managerGroupPrincipalId ? String(approved.managerGroupPrincipalId) : null);
    const updated = await toolRegistryService.setManagerGroupWithin(client, groupId, actor, {
      seam: 'change-request',
      stepUp: extractStepUp(input),
      approvalId: String(row.id),
      deciderStanding: String(input.deciderStanding ?? 'administrator'),
    });
    return {
      after: { managerGroupPrincipalId: updated.managerGroupPrincipalId, revision: updated.revision },
      effect: { settings: updated },
      revertAt: null,
    };
  } catch (e) {
    mapServiceError(e);
  }
}

export function registerToolChangeTargets(): void {
  defineChangeTarget({
    type: TOOL_CONNECTOR_ENABLE_TARGET,
    family: 'tool',
    actIds: ['TL1'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      admitsToolManagerGroup: true,
      rule: 'Root, an administrator login session, or an active member of the local Tool Managers Group, with step-up.',
    },
    storedSession: true,
    objectType: 'tool',
    fields: TOOL_CONNECTOR_SWITCH_FIELDS,
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    destructive: 'never',
    built: true,
    summary: 'Enable unit dispatch for a Connector tool',
    resolve: ({ input, change }) => resolveConnectorSwitch(TOOL_CONNECTOR_ENABLE_TARGET, input, change),
    stale: staleConnectorSwitch,
    apply: applyConnectorSwitch,
  });

  defineChangeTarget({
    type: TOOL_CONNECTOR_DISABLE_TARGET,
    family: 'tool',
    actIds: ['TL2'],
    filerTier: 'user',
    decider: {
      tier: 'administrator',
      admitsToolManagerGroup: true,
      rule: 'Root, an administrator login session, or an active member of the local Tool Managers Group, with step-up.',
    },
    storedSession: true,
    objectType: 'tool',
    fields: TOOL_CONNECTOR_SWITCH_FIELDS,
    narrowableFields: [],
    selfDecision: { mode: 'admin_step_up_only', caseC: 'none' },
    destructive: 'never',
    built: true,
    summary: 'Disable unit dispatch for a Connector tool',
    resolve: ({ input, change }) => resolveConnectorSwitch(TOOL_CONNECTOR_DISABLE_TARGET, input, change),
    stale: staleConnectorSwitch,
    apply: applyConnectorSwitch,
  });

  defineChangeTarget({
    type: TOOL_CONNECTOR_OWNER_TARGET,
    family: 'tool',
    actIds: ['TL3'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      rule: 'Root or an administrator login session, with step-up.',
    },
    storedSession: true,
    objectType: 'tool',
    fields: TOOL_CONNECTOR_OWNER_FIELDS,
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['ownerPrincipalId'],
      caseDGroupFields: ['ownerPrincipalId'],
    },
    destructive: 'never',
    built: true,
    summary: 'Transfer or clear the accountable owner of a Connector tool',
    resolve: resolveConnectorOwner,
    stale: staleConnectorOwner,
    apply: applyConnectorOwner,
  });

  defineChangeTarget({
    type: TOOL_MANAGER_GROUP_SET_TARGET,
    family: 'tool',
    actIds: ['TL4'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      rule: 'Root or an administrator login session, with step-up.',
    },
    storedSession: true,
    objectType: null,
    fields: TOOL_MANAGER_GROUP_SET_FIELDS,
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDGroupFields: ['managerGroupPrincipalId'],
    },
    destructive: 'never',
    built: true,
    summary: 'Set or clear the local Tool Managers Group',
    resolve: resolveManagerGroupSet,
    stale: staleManagerGroupSet,
    apply: applyManagerGroupSet,
  });
}

registerToolChangeTargets();
