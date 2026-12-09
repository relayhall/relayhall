/**
 * GatewayChangeTargets.ts — F8 Messaging Gateway Border change-request targets (`E743`, `E752`, `E944`):
 *   1. `gateway.installation_bind`    (GW1, GW2; root-only installation bind / revoke)
 *   2. `gateway.venue_override`       (GW3, GW4; root-only room clearance bind / raise)
 *   3. `gateway.venue_bind`           (GW5, GW5b; admin services:admin protective narrow / revoke)
 *   4. `identity.platform_link_revoke` (GW6; admin principals:admin platform identity link revoke)
 *
 * Every target delegates `apply` to the exact same transactional `*Within` service core
 * used by direct dashboard routes so direct and change-request seams stay identical.
 */

import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuditActor } from './AuditService';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import { isAcceptedOperation } from '../utils/changeTargetOperations';
import { gatewayBrokerAudienceService, SUBJECT_SELECTOR_MODES, type SubjectSelectorMode } from './gateway/GatewayBrokerAudienceService';
import { gatewayInstallationService } from './gateway/GatewayInstallationService';
import { gatewayVenueService } from './gateway/GatewayVenueService';
import { identityLinkService, IdentityLinkError } from './identity/IdentityLinkService';
import {
  GATEWAY_VENUE_KINDS,
  GATEWAY_VERIFICATION_MODES,
  GatewayError,
  PROVIDER_PATTERN,
  UUID_PATTERN,
  type GatewayVerificationMode,
  type GatewayVenueKind,
  normalizeProjectFilterIds,
  normalizeVenueClearanceScopes,
  normalizeVerifyConfigJson,
} from './gateway/GatewaySecurity';

export const GATEWAY_INSTALLATION_BIND_TARGET = 'gateway.installation_bind' as const;
export const GATEWAY_VENUE_OVERRIDE_TARGET = 'gateway.venue_override' as const;
export const GATEWAY_VENUE_BIND_TARGET = 'gateway.venue_bind' as const;
export const IDENTITY_PLATFORM_LINK_REVOKE_TARGET = 'identity.platform_link_revoke' as const;
export const GATEWAY_BROKER_AUDIENCE_TARGET = 'gateway.broker_audience' as const;
export const GATEWAY_WATCHDOG_OVERRIDE_TARGET = 'gateway.watchdog_override' as const;

export const GATEWAY_INSTALLATION_BIND_FIELDS = [
  'operation', 'gatewayServiceId', 'installationId', 'platformProvider',
  'workspaceId', 'workspaceNameHint', 'verificationMode', 'verifyConfigJson', 'reason',
] as const;

export const GATEWAY_VENUE_OVERRIDE_FIELDS = [
  'operation', 'installationId', 'venueBindingId', 'venueKind', 'venueExternalId',
  'parentVenueExternalId', 'venueNameHint', 'clearanceScopes', 'projectFilterIds',
  'inheritToThreads', 'reason',
] as const;

export const GATEWAY_VENUE_BIND_FIELDS = [
  'operation', 'venueBindingId', 'clearanceScopes', 'projectFilterIds', 'inheritToThreads', 'reason',
] as const;

export const IDENTITY_PLATFORM_LINK_REVOKE_FIELDS = ['linkId', 'accountPrincipalId', 'reason'] as const;
export const GATEWAY_BROKER_AUDIENCE_FIELDS = [
  'operation', 'audienceId', 'brokerServiceId', 'introspectorServiceId', 'gatewayServiceId',
  'installationId', 'relevantGroupIds', 'venueSelectorMap', 'gatewaySelectorMap',
  'subjectSelectorMode', 'reason',
] as const;
export const GATEWAY_WATCHDOG_OVERRIDE_FIELDS = ['operation', 'venueBindingId', 'overrideUntil', 'reason'] as const;

// W95 census item 2 (a): every operation spelling each validator below accepts.
export const GATEWAY_INSTALLATION_BIND_OPERATIONS = ['bind', 'revoke'] as const;
export const GATEWAY_VENUE_OVERRIDE_OPERATIONS = ['bind', 'clearance', 'override'] as const;
export const GATEWAY_VENUE_BIND_OPERATIONS = ['narrow', 'revoke'] as const;
export const GATEWAY_BROKER_AUDIENCE_OPERATIONS = ['bind', 'revoke'] as const;
export const GATEWAY_WATCHDOG_OVERRIDE_OPERATIONS = ['override'] as const;

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

const lower = (v: string): string => v.trim().toLowerCase();

/** The refusal of an operation a gateway target's constant does not list (an absent one takes the default arm). */
function unknownOperation(targetType: string, accepted: readonly string[]): ApprovalError {
  return refuse(422, 'INVALID_OPERATION', `${targetType} operation must be one of ${accepted.join(', ')}`,
    'requester', '3.7', `operation is one of ${accepted.join(', ')}`, { field: 'operation' });
}

function pickUuid(primary: unknown, fallback: unknown): string {
  if (typeof primary === 'string' && primary.trim()) return lower(primary);
  if (typeof fallback === 'string' && fallback.trim()) return lower(fallback);
  return '';
}

function refuse(
  status: number, code: string, message: string, subject: Subject, clause: string, rule: string,
  extra: Record<string, unknown> = {},
): ApprovalError {
  return new ApprovalError(status, code, message, { kind: 'change', clause: `section ${clause}`, subject, rule, ...extra });
}

function onlyKeys(obj: Record<string, unknown>, targetType: string, allowed: readonly string[]): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(422, 'UNKNOWN_FIELD', `unknown field on ${targetType}: ${extra.join(', ')}`,
      'requester', '3.7', `${targetType} admits only ${allowed.join(', ')}`, { fields: extra });
  }
}

function mapExecutorError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof GatewayError || e instanceof IdentityLinkError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
  }
  throw e;
}

const extractStepUp = (input: any): { tokenId: string; method: string } => ({
  tokenId: String(input.stepUp?.tokenId ?? input.evidence?.tokenId ?? ''),
  method: String(input.stepUp?.method ?? input.evidence?.method ?? 'password'),
});

async function assertProjectsExist(projectIds: string[] | null): Promise<void> {
  if (!projectIds || projectIds.length === 0) return;
  const r = await pool.query('SELECT id FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
  if (r.rows.length !== projectIds.length) {
    throw refuse(422, 'PROJECT_NOT_FOUND', 'One or more projectFilterIds do not exist',
      'target', '4.2', 'every projectFilterId names an existing Project');
  }
}

// ── 1. gateway.installation_bind (GW1, GW2) ──────────────────────────────────

async function resolveGatewayInstallationBind({ input, change }: { input: any; change: Record<string, unknown> }) {
  onlyKeys(change, GATEWAY_INSTALLATION_BIND_TARGET, GATEWAY_INSTALLATION_BIND_FIELDS);
  if (change.operation !== undefined && !isAcceptedOperation(GATEWAY_INSTALLATION_BIND_OPERATIONS, change.operation)) {
    throw unknownOperation(GATEWAY_INSTALLATION_BIND_TARGET, GATEWAY_INSTALLATION_BIND_OPERATIONS);
  }
  if (change.operation === 'revoke') {
    const id = pickUuid(change.installationId, input.targetId);
    if (!UUID_PATTERN.test(id)) throw refuse(422, 'INVALID_ID', 'installationId must be a valid UUID', 'requester', '3.7', 'UUID required');
    const inst = await gatewayInstallationService.getInstallationById(id);
    if (!inst || inst.revokedAt !== null) {
      throw refuse(404, 'GATEWAY_INSTALLATION_NOT_FOUND', 'Active gateway installation not found', 'target', '4.2', 'active installation required');
    }
    const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim().slice(0, 500) : 'revoked via change request';
    return {
      targetType: GATEWAY_INSTALLATION_BIND_TARGET, targetId: inst.id, targetObjects: null, grantee: null,
      before: { installationId: inst.id, gatewayServiceId: inst.gatewayServiceId, platformProvider: inst.platformProvider, workspaceId: inst.workspaceId, revokedAt: null },
      requested: { operation: 'revoke', installationId: inst.id, reason },
      objects: [{ objectId: inst.id, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
      subject: `gateway.installation_bind revoke ${inst.platformProvider}:${inst.workspaceId}`,
    };
  }

  const svcId = pickUuid(change.gatewayServiceId, input.targetId);
  if (!UUID_PATTERN.test(svcId)) throw refuse(422, 'INVALID_GATEWAY_SERVICE', 'gatewayServiceId must be a valid Service UUID', 'requester', '3.7', 'Service UUID required');
  const svc = (await pool.query('SELECT id, slug, kind, status, retired_at FROM services WHERE id = $1', [svcId])).rows[0];
  if (!svc) throw refuse(404, 'SERVICE_NOT_FOUND', 'Gateway service not found', 'target', '4.2', 'gateway service exists');
  if (svc.kind !== 'gateway') throw refuse(422, 'NOT_A_GATEWAY_SERVICE', 'Only services of kind=gateway may bind messaging installations', 'target', '3.7', 'kind must be gateway');
  if (svc.status !== 'published' || svc.retired_at !== null) throw refuse(409, 'GATEWAY_SERVICE_NOT_ACTIVE', 'Gateway service must be published and not retired', 'target', '4.2', 'gateway service active');

  const platformProvider = typeof change.platformProvider === 'string' ? lower(change.platformProvider) : '';
  if (!PROVIDER_PATTERN.test(platformProvider)) throw refuse(422, 'INVALID_PROVIDER', 'Invalid platformProvider', 'requester', '3.7', 'valid provider required', { field: 'platformProvider' });
  const workspaceId = typeof change.workspaceId === 'string' ? change.workspaceId.trim() : '';
  if (!workspaceId || workspaceId.length > 255) throw refuse(422, 'INVALID_WORKSPACE_ID', 'Invalid workspaceId', 'requester', '3.7', 'valid workspaceId required', { field: 'workspaceId' });
  const mode = change.verificationMode === undefined ? 'gateway_attested' : String(change.verificationMode);
  if (!(GATEWAY_VERIFICATION_MODES as readonly string[]).includes(mode)) throw refuse(422, 'INVALID_VERIFICATION_MODE', 'Invalid verificationMode', 'requester', '3.7', 'valid verificationMode', { field: 'verificationMode' });
  const dup = await pool.query('SELECT id FROM gateway_installations WHERE platform_provider = $1 AND workspace_id = $2 AND revoked_at IS NULL LIMIT 1', [platformProvider, workspaceId]);
  if (dup.rows.length > 0) throw refuse(409, 'GATEWAY_INSTALLATION_ALREADY_BOUND', `An active installation already exists for ${platformProvider}:${workspaceId}`, 'target', '4.2', 'no duplicate active installation');
  let verifyConfigJson: Record<string, unknown> = {};
  try {
    verifyConfigJson = normalizeVerifyConfigJson(change.verifyConfigJson);
  } catch (e) { mapExecutorError(e); }
  const workspaceNameHint = typeof change.workspaceNameHint === 'string' && change.workspaceNameHint.trim() ? change.workspaceNameHint.trim().slice(0, 255) : null;

  return {
    targetType: GATEWAY_INSTALLATION_BIND_TARGET, targetId: svcId, targetObjects: null, grantee: null,
    before: { installationExists: false, gatewayServiceId: svcId, gatewaySlug: String(svc.slug), platformProvider, workspaceId },
    requested: { operation: 'bind', gatewayServiceId: svcId, platformProvider, workspaceId, workspaceNameHint, verificationMode: mode as GatewayVerificationMode, verifyConfigJson },
    objects: [{ objectId: svcId, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `gateway.installation_bind bind ${platformProvider}:${workspaceId} -> ${String(svc.slug)}`,
  };
}

async function staleGatewayInstallationBind(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const req = spec.requested ?? {};
  if (req.operation === 'revoke') {
    const r = await client.query('SELECT revoked_at FROM gateway_installations WHERE id = $1', [String(req.installationId ?? row.target_id)]);
    return !r.rows[0] || r.rows[0].revoked_at !== null ? 'gateway installation is no longer active' : null;
  }
  const svc = (await client.query('SELECT kind, status, retired_at FROM services WHERE id = $1', [String(req.gatewayServiceId ?? row.target_id)])).rows[0];
  if (!svc || svc.kind !== 'gateway' || svc.status !== 'published' || svc.retired_at !== null) return 'gateway service is no longer active';
  const dup = await client.query('SELECT id FROM gateway_installations WHERE platform_provider = $1 AND workspace_id = $2 AND revoked_at IS NULL LIMIT 1', [String(req.platformProvider), String(req.workspaceId)]);
  return dup.rows.length > 0 ? 'another active installation now holds that workspace' : null;
}

async function applyGatewayInstallationBind(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const within = { stepUp: extractStepUp(input), approvalId: String(row.id), seam: 'change-request' };
    if (approved.operation === 'revoke') {
      const rec = await gatewayInstallationService.revokeInstallationWithin(client, String(approved.installationId ?? row.target_id), approved.reason, actor.principalId!, actor, within);
      return { after: { revokedAt: rec.revokedAt, installationId: rec.id }, effect: { operation: 'revoke', installation: rec }, revertAt: null };
    }
    const rec = await gatewayInstallationService.bindInstallationWithin(client, {
      gatewayServiceId: approved.gatewayServiceId ?? row.target_id, platformProvider: approved.platformProvider, workspaceId: approved.workspaceId,
      workspaceNameHint: approved.workspaceNameHint, verificationMode: approved.verificationMode, verifyConfigJson: approved.verifyConfigJson,
    }, actor.principalId!, actor, within);
    return { after: { installationExists: true, installationId: rec.id }, effect: { operation: 'bind', installation: rec }, revertAt: null };
  } catch (e) { mapExecutorError(e); }
}

// ── 2. gateway.venue_override (GW3, GW4) ─────────────────────────────────────

async function resolveGatewayVenueOverride({ input, change }: { input: any; change: Record<string, unknown> }) {
  onlyKeys(change, GATEWAY_VENUE_OVERRIDE_TARGET, GATEWAY_VENUE_OVERRIDE_FIELDS);
  if (change.operation !== undefined && !isAcceptedOperation(GATEWAY_VENUE_OVERRIDE_OPERATIONS, change.operation)) {
    throw unknownOperation(GATEWAY_VENUE_OVERRIDE_TARGET, GATEWAY_VENUE_OVERRIDE_OPERATIONS);
  }
  if (change.inheritToThreads !== undefined && typeof change.inheritToThreads !== 'boolean') {
    throw refuse(422, 'INVALID_VALUE', 'inheritToThreads must be boolean', 'requester', '3.7', 'boolean required', { field: 'inheritToThreads' });
  }
  const venueNameHint = typeof change.venueNameHint === 'string' && change.venueNameHint.trim() ? change.venueNameHint.trim().slice(0, 255) : null;
  const parentVenueExternalId = typeof change.parentVenueExternalId === 'string' && change.parentVenueExternalId.trim() ? change.parentVenueExternalId.trim().slice(0, 255) : null;

  if (change.operation === 'clearance' || change.operation === 'override') {
    const bindingId = pickUuid(change.venueBindingId, input.targetId);
    if (!UUID_PATTERN.test(bindingId)) throw refuse(422, 'INVALID_ID', 'venueBindingId must be a valid UUID', 'requester', '3.7', 'UUID required');
    const ex = await gatewayVenueService.getVenueById(bindingId);
    if (!ex || ex.revokedAt !== null) throw refuse(404, 'GATEWAY_VENUE_NOT_FOUND', 'Active gateway venue binding not found', 'target', '4.2', 'active binding required');
    let clearanceScopes = [...ex.clearanceScopes];
    let projectFilterIds = ex.projectFilterIds ? [...ex.projectFilterIds] : null;
    try {
      if (change.clearanceScopes !== undefined) clearanceScopes = normalizeVenueClearanceScopes(change.clearanceScopes);
      if (change.projectFilterIds !== undefined) projectFilterIds = normalizeProjectFilterIds(change.projectFilterIds);
    } catch (e) { mapExecutorError(e); }
    await assertProjectsExist(projectFilterIds);
    const inheritToThreads = change.inheritToThreads !== undefined ? change.inheritToThreads : ex.inheritToThreads;
    return {
      targetType: GATEWAY_VENUE_OVERRIDE_TARGET, targetId: ex.id, targetObjects: null, grantee: null,
      before: { venueBindingId: ex.id, installationId: ex.installationId, venueKind: ex.venueKind, venueExternalId: ex.venueExternalId, clearanceScopes: ex.clearanceScopes, projectFilterIds: ex.projectFilterIds, inheritToThreads: ex.inheritToThreads, clearanceEpoch: ex.clearanceEpoch },
      requested: { operation: 'clearance', venueBindingId: ex.id, clearanceScopes, projectFilterIds, inheritToThreads, venueNameHint, parentVenueExternalId },
      objects: [{ objectId: ex.id, ownerIds: [] }],
      scope: { projectIds: projectFilterIds ?? [], reportIds: [], groupIds: [] }, lifetime: null,
      subject: `gateway.venue_override clearance on ${ex.venueKind}:${ex.venueExternalId}`,
    };
  }

  let clearanceScopes, projectFilterIds;
  try {
    clearanceScopes = normalizeVenueClearanceScopes(change.clearanceScopes ?? []);
    projectFilterIds = normalizeProjectFilterIds(change.projectFilterIds);
  } catch (e) { mapExecutorError(e); }
  await assertProjectsExist(projectFilterIds);
  const inheritToThreads = change.inheritToThreads === true;

  const instId = pickUuid(change.installationId, input.targetId);
  if (!UUID_PATTERN.test(instId)) throw refuse(422, 'INVALID_INSTALLATION_ID', 'installationId must be a valid UUID', 'requester', '3.7', 'UUID required');
  const inst = await gatewayInstallationService.getInstallationById(instId);
  if (!inst || inst.revokedAt !== null) throw refuse(404, 'GATEWAY_INSTALLATION_NOT_FOUND', 'Active gateway installation not found', 'target', '4.2', 'active installation required');
  const venueKind = typeof change.venueKind === 'string' ? change.venueKind.trim() : '';
  if (!(GATEWAY_VENUE_KINDS as readonly string[]).includes(venueKind)) throw refuse(422, 'INVALID_VENUE_KIND', 'Invalid venueKind', 'requester', '3.7', 'valid venueKind', { field: 'venueKind' });
  const venueExternalId = typeof change.venueExternalId === 'string' ? change.venueExternalId.trim() : '';
  if (!venueExternalId || venueExternalId.length > 255) throw refuse(422, 'INVALID_VENUE_EXTERNAL_ID', 'Invalid venueExternalId', 'requester', '3.7', 'valid venueExternalId', { field: 'venueExternalId' });
  const dup = await pool.query('SELECT id FROM gateway_venue_bindings WHERE platform_provider = $1 AND workspace_id = $2 AND venue_kind = $3 AND venue_external_id = $4 AND revoked_at IS NULL LIMIT 1',
    [inst.platformProvider, inst.workspaceId, venueKind, venueExternalId]);
  if (dup.rows.length > 0) throw refuse(409, 'GATEWAY_VENUE_ALREADY_BOUND', `An active venue binding already exists for ${venueKind}:${venueExternalId}`, 'target', '4.2', 'no duplicate active binding');

  return {
    targetType: GATEWAY_VENUE_OVERRIDE_TARGET, targetId: inst.id, targetObjects: null, grantee: null,
    before: { venueBindingExists: false, installationId: inst.id, platformProvider: inst.platformProvider, workspaceId: inst.workspaceId, venueKind, venueExternalId },
    requested: { operation: 'bind', installationId: inst.id, venueKind: venueKind as GatewayVenueKind, venueExternalId, parentVenueExternalId, venueNameHint, clearanceScopes, projectFilterIds, inheritToThreads },
    objects: [{ objectId: inst.id, ownerIds: [] }],
    scope: { projectIds: projectFilterIds ?? [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `gateway.venue_override bind ${venueKind}:${venueExternalId}`,
  };
}

async function staleGatewayVenueOverride(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const req = spec.requested ?? {}, before = spec.before ?? {};
  if (req.operation === 'clearance' || req.operation === 'override') {
    const cur = (await client.query('SELECT clearance_epoch, revoked_at FROM gateway_venue_bindings WHERE id = $1', [String(req.venueBindingId ?? row.target_id)])).rows[0];
    if (!cur || cur.revoked_at !== null) return 'venue binding is no longer active';
    return Number(cur.clearance_epoch) !== Number(before.clearanceEpoch) ? 'venue clearance changed since request was filed' : null;
  }
  const inst = (await client.query('SELECT platform_provider, workspace_id, revoked_at FROM gateway_installations WHERE id = $1', [String(req.installationId ?? row.target_id)])).rows[0];
  if (!inst || inst.revoked_at !== null) return 'gateway installation is no longer active';
  const dup = await client.query('SELECT id FROM gateway_venue_bindings WHERE platform_provider = $1 AND workspace_id = $2 AND venue_kind = $3 AND venue_external_id = $4 AND revoked_at IS NULL LIMIT 1',
    [inst.platform_provider, inst.workspace_id, String(req.venueKind), String(req.venueExternalId)]);
  return dup.rows.length > 0 ? 'another active binding already exists for that venue' : null;
}

async function applyGatewayVenueOverride(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const within = { stepUp: extractStepUp(input), approvalId: String(row.id), seam: 'change-request' };
    const payload = (approved.operation === 'clearance' || approved.operation === 'override')
      ? { venueBindingId: approved.venueBindingId ?? row.target_id, clearanceScopes: approved.clearanceScopes, projectFilterIds: approved.projectFilterIds, inheritToThreads: approved.inheritToThreads, venueNameHint: approved.venueNameHint, parentVenueExternalId: approved.parentVenueExternalId }
      : { installationId: approved.installationId ?? row.target_id, venueKind: approved.venueKind, venueExternalId: approved.venueExternalId, parentVenueExternalId: approved.parentVenueExternalId, venueNameHint: approved.venueNameHint, clearanceScopes: approved.clearanceScopes, projectFilterIds: approved.projectFilterIds, inheritToThreads: approved.inheritToThreads };
    const rec = await gatewayVenueService.raiseVenueClearanceWithin(client, payload, actor.principalId!, actor, within);
    return {
      after: { venueBindingExists: true, venueBindingId: rec.id, clearanceScopes: rec.clearanceScopes, projectFilterIds: rec.projectFilterIds, inheritToThreads: rec.inheritToThreads, clearanceEpoch: rec.clearanceEpoch },
      effect: { operation: approved.operation, venue: rec }, revertAt: null,
    };
  } catch (e) { mapExecutorError(e); }
}

// ── 3. gateway.venue_bind (GW5, GW5b) ────────────────────────────────────────

function assertNarrowNotWider(
  current: { clearanceScopes: string[]; projectFilterIds: string[] | null; inheritToThreads: boolean },
  nextScopes: string[], nextProjects: string[] | null, nextInherit: boolean,
  onWiden: (msg: string) => never,
): void {
  const curScopes = new Set(current.clearanceScopes.map((s) => s.toLowerCase()));
  for (const s of nextScopes) if (!curScopes.has(s.toLowerCase())) onWiden(`Cannot add scope '${s}' without root override`);
  if (current.projectFilterIds !== null) {
    if (nextProjects === null) onWiden('Cannot clear projectFilterIds without root override');
    const curProjects = new Set(current.projectFilterIds.map((id) => id.toLowerCase()));
    for (const pid of nextProjects) if (!curProjects.has(pid.toLowerCase())) onWiden(`Cannot add project '${pid}' without root override`);
  }
  if (!current.inheritToThreads && nextInherit) onWiden('Cannot enable inheritToThreads without root override');
}

async function resolveGatewayVenueBind({ input, change }: { input: any; change: Record<string, unknown> }) {
  onlyKeys(change, GATEWAY_VENUE_BIND_TARGET, GATEWAY_VENUE_BIND_FIELDS);
  if (change.operation !== undefined && !isAcceptedOperation(GATEWAY_VENUE_BIND_OPERATIONS, change.operation)) {
    throw unknownOperation(GATEWAY_VENUE_BIND_TARGET, GATEWAY_VENUE_BIND_OPERATIONS);
  }
  const bindingId = pickUuid(change.venueBindingId, input.targetId);
  if (!UUID_PATTERN.test(bindingId)) throw refuse(422, 'INVALID_ID', 'venueBindingId must be a valid UUID', 'requester', '3.7', 'UUID required');
  const ex = await gatewayVenueService.getVenueById(bindingId);
  if (!ex || ex.revokedAt !== null) throw refuse(404, 'GATEWAY_VENUE_NOT_FOUND', 'Active gateway venue binding not found', 'target', '4.2', 'active binding required');
  const before = { venueBindingId: ex.id, clearanceScopes: ex.clearanceScopes, projectFilterIds: ex.projectFilterIds, inheritToThreads: ex.inheritToThreads, clearanceEpoch: ex.clearanceEpoch };
  const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim().slice(0, 500) : null;

  if (change.operation === 'revoke') {
    return {
      targetType: GATEWAY_VENUE_BIND_TARGET, targetId: ex.id, targetObjects: null, grantee: null,
      before: { ...before, revokedAt: null },
      requested: { operation: 'revoke', venueBindingId: ex.id, reason: reason ?? 'revoked via change request' },
      objects: [{ objectId: ex.id, ownerIds: [] }], scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
      subject: `gateway.venue_bind revoke ${ex.venueKind}:${ex.venueExternalId}`,
    };
  }

  let nextScopes = [...ex.clearanceScopes], nextProjects = ex.projectFilterIds;
  try {
    if (change.clearanceScopes !== undefined) nextScopes = normalizeVenueClearanceScopes(change.clearanceScopes);
    if (change.projectFilterIds !== undefined) nextProjects = normalizeProjectFilterIds(change.projectFilterIds);
  } catch (e) { mapExecutorError(e); }
  if (change.inheritToThreads !== undefined && typeof change.inheritToThreads !== 'boolean') {
    throw refuse(422, 'INVALID_VALUE', 'inheritToThreads must be boolean', 'requester', '3.7', 'boolean required');
  }
  const nextInherit = change.inheritToThreads !== undefined ? Boolean(change.inheritToThreads) : ex.inheritToThreads;
  assertNarrowNotWider(ex, nextScopes, nextProjects, nextInherit, (m) => {
    throw refuse(403, 'VENUE_RAISE_REQUIRES_ROOT_OVERRIDE', m, 'requester', '3.7', 'protective narrow cannot widen clearance');
  });
  if (ex.projectFilterIds === null) await assertProjectsExist(nextProjects);

  return {
    targetType: GATEWAY_VENUE_BIND_TARGET, targetId: ex.id, targetObjects: null, grantee: null, before,
    requested: { operation: 'narrow', venueBindingId: ex.id, clearanceScopes: nextScopes, projectFilterIds: nextProjects, inheritToThreads: nextInherit, reason },
    objects: [{ objectId: ex.id, ownerIds: [] }], scope: { projectIds: nextProjects ?? [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `gateway.venue_bind narrow ${ex.venueKind}:${ex.venueExternalId}`,
  };
}

function narrowGatewayVenueBind(
  requested: Record<string, any>, edit: Record<string, any>, _before: Record<string, any>,
  narrows: (what: string, detail?: Record<string, unknown>) => Error,
): Record<string, any> {
  if (requested.operation === 'revoke') throw narrows('a gateway.venue_bind revoke request cannot be narrowed');
  let scopes = Array.isArray(requested.clearanceScopes) ? requested.clearanceScopes.map(String) : [];
  let projects = Array.isArray(requested.projectFilterIds) ? requested.projectFilterIds.map(String) : null;
  let inherit = Boolean(requested.inheritToThreads);
  try {
    if (edit.clearanceScopes !== undefined) scopes = normalizeVenueClearanceScopes(edit.clearanceScopes);
    if (edit.projectFilterIds !== undefined) projects = normalizeProjectFilterIds(edit.projectFilterIds);
  } catch (e) { mapExecutorError(e); }
  if (edit.inheritToThreads !== undefined) {
    if (typeof edit.inheritToThreads !== 'boolean') throw narrows('inheritToThreads must be a boolean');
    inherit = edit.inheritToThreads;
  }
  assertNarrowNotWider(
    { clearanceScopes: requested.clearanceScopes ?? [], projectFilterIds: requested.projectFilterIds ?? null, inheritToThreads: Boolean(requested.inheritToThreads) },
    scopes, projects, inherit, (m) => { throw narrows(m); },
  );
  return { ...requested, clearanceScopes: scopes, projectFilterIds: projects, inheritToThreads: inherit };
}

async function staleGatewayVenueBind(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const before = spec.before ?? {};
  const cur = (await client.query('SELECT clearance_epoch, revoked_at FROM gateway_venue_bindings WHERE id = $1', [String(before.venueBindingId ?? row.target_id)])).rows[0];
  if (!cur || cur.revoked_at !== null) return 'venue binding is no longer active';
  return Number(cur.clearance_epoch) !== Number(before.clearanceEpoch) ? 'venue clearance changed since request was filed' : null;
}

async function applyGatewayVenueBind(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const within = { stepUp: extractStepUp(input), approvalId: String(row.id), seam: 'change-request' };
    const rec = await gatewayVenueService.narrowOrRevokeVenueWithin(client, {
      venueBindingId: String(approved.venueBindingId ?? row.target_id),
      operation: approved.operation === 'revoke' ? 'revoke' : 'narrow',
      clearanceScopes: approved.clearanceScopes, projectFilterIds: approved.projectFilterIds,
      inheritToThreads: approved.inheritToThreads, reason: approved.reason,
    }, actor.principalId!, actor, within);
    return {
      after: { clearanceScopes: rec.clearanceScopes, projectFilterIds: rec.projectFilterIds, inheritToThreads: rec.inheritToThreads, clearanceEpoch: rec.clearanceEpoch, revokedAt: rec.revokedAt },
      effect: { operation: approved.operation, venue: rec }, revertAt: null,
    };
  } catch (e) { mapExecutorError(e); }
}

// ── 4. identity.platform_link_revoke (GW6) ───────────────────────────────────

async function resolveIdentityPlatformLinkRevoke({ input, change }: { input: any; change: Record<string, unknown> }) {
  onlyKeys(change, IDENTITY_PLATFORM_LINK_REVOKE_TARGET, IDENTITY_PLATFORM_LINK_REVOKE_FIELDS);
  const linkId = pickUuid(change.linkId, input.targetId);
  if (!UUID_PATTERN.test(linkId)) throw refuse(422, 'INVALID_ID', 'linkId must be a valid UUID', 'requester', '3.7', 'UUID required');
  const ex = await identityLinkService.getPlatformLinkById(linkId);
  if (!ex || ex.revokedAt !== null) throw refuse(404, 'IDENTITY_LINK_NOT_FOUND', 'Active platform identity link not found', 'target', '4.2', 'active platform link required');
  if (typeof change.accountPrincipalId === 'string' && change.accountPrincipalId.trim() && lower(change.accountPrincipalId) !== lower(ex.accountPrincipalId)) {
    throw refuse(422, 'INVALID_ACCOUNT_MISMATCH', 'accountPrincipalId does not match the platform identity link', 'requester', '3.7', 'accountPrincipalId matches link owner');
  }
  const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim().slice(0, 64) : 'revoked via change request';
  return {
    targetType: IDENTITY_PLATFORM_LINK_REVOKE_TARGET, targetId: ex.id, targetObjects: null, grantee: null,
    before: { linkId: ex.id, accountPrincipalId: ex.accountPrincipalId, platformProvider: ex.platformProvider, workspaceId: ex.workspaceId, externalUserId: ex.externalUserId, revokedAt: null },
    requested: { linkId: ex.id, accountPrincipalId: ex.accountPrincipalId, reason },
    objects: [{ objectId: ex.id, ownerIds: [] }], scope: { projectIds: [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `identity.platform_link_revoke ${ex.platformProvider ?? 'platform'}:${ex.externalUserId ?? ex.id}`,
  };
}

async function staleIdentityPlatformLinkRevoke(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const linkId = String(spec.requested?.linkId ?? row.target_id);
  const res = await client.query(`SELECT revoked_at FROM identity_links WHERE id = $1 AND link_kind = 'platform'`, [linkId]);
  return !res.rows[0] || res.rows[0].revoked_at !== null ? 'platform identity link is no longer active' : null;
}

async function applyIdentityPlatformLinkRevoke(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const linkId = String(approved.linkId ?? row.target_id);
    const reason = typeof approved.reason === 'string' && approved.reason.trim() ? approved.reason.trim() : 'revoked via change request';
    const decisionLedger = {
      approvalId: String(row.id), kind: 'change', targetType: String(row.target_type),
      targetId: String(row.target_id), deciderStanding: input.deciderStanding, stepUp: input.stepUp, evidence: input.evidence,
    };
    const res = await identityLinkService.revokePlatformLinkWithin(
      client, linkId, actor.principalId!, reason, actor,
      { decisionLedger, approvalId: String(row.id), seam: 'change-request' },
    );
    return {
      after: { linkId: res.link.id, revokedAt: res.link.revokedAt ? new Date(res.link.revokedAt).toISOString() : null, revokedOboCount: res.revokedOboCount },
      effect: { link: res.link, revokedOboCount: res.revokedOboCount }, revertAt: null,
    };
  } catch (e) { mapExecutorError(e); }
}

// ── 5. gateway.broker_audience (GW7, GW7b) ───────────────────────────────────

async function resolveGatewayBrokerAudience({ input, change }: { input: any; change: Record<string, unknown> }) {
  onlyKeys(change, GATEWAY_BROKER_AUDIENCE_TARGET, GATEWAY_BROKER_AUDIENCE_FIELDS);
  if (change.operation !== undefined && !isAcceptedOperation(GATEWAY_BROKER_AUDIENCE_OPERATIONS, change.operation)) {
    throw unknownOperation(GATEWAY_BROKER_AUDIENCE_TARGET, GATEWAY_BROKER_AUDIENCE_OPERATIONS);
  }
  if (change.operation === 'revoke') {
    const audienceId = pickUuid(change.audienceId, input.targetId);
    if (!UUID_PATTERN.test(audienceId)) throw refuse(422, 'INVALID_ID', 'audienceId must be a valid UUID', 'requester', '3.7', 'UUID required');
    const cur = await gatewayBrokerAudienceService.getAudienceById(audienceId);
    if (!cur || cur.revokedAt !== null) {
      throw refuse(404, 'GATEWAY_AUDIENCE_NOT_FOUND', 'Active gateway broker audience not found', 'target', '4.2', 'active audience required');
    }
    const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim().slice(0, 500) : 'revoked via change request';
    return {
      targetType: GATEWAY_BROKER_AUDIENCE_TARGET, targetId: cur.id, targetObjects: null, grantee: null,
      before: { audienceId: cur.id, brokerServiceId: cur.brokerServiceId, gatewayServiceId: cur.gatewayServiceId, installationId: cur.installationId, revokedAt: null },
      requested: { operation: 'revoke', audienceId: cur.id, reason },
      objects: [{ objectId: cur.id, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: cur.relevantGroupIds }, lifetime: null,
      subject: `gateway.broker_audience revoke ${cur.id}`,
    };
  }

  const brokerServiceId = pickUuid(change.brokerServiceId, '');
  const introspectorServiceId = pickUuid(change.introspectorServiceId, '');
  const gatewayServiceId = pickUuid(change.gatewayServiceId, '');
  const installationId = pickUuid(change.installationId, input.targetId);
  if (!UUID_PATTERN.test(brokerServiceId) || !UUID_PATTERN.test(introspectorServiceId)
    || !UUID_PATTERN.test(gatewayServiceId) || !UUID_PATTERN.test(installationId)) {
    throw refuse(422, 'INVALID_AUDIENCE_INPUT', 'brokerServiceId, introspectorServiceId, gatewayServiceId, and installationId must be valid UUIDs', 'requester', '3.7', 'valid UUIDs required');
  }
  if (brokerServiceId === gatewayServiceId || introspectorServiceId === gatewayServiceId) {
    throw refuse(422, 'INVALID_AUDIENCE_SERVICES', 'brokerServiceId and introspectorServiceId must differ from gatewayServiceId', 'requester', '3.7', 'distinct services required');
  }
  const mode = change.subjectSelectorMode === undefined ? 'opaque_account_ref' : String(change.subjectSelectorMode);
  if (!(SUBJECT_SELECTOR_MODES as readonly string[]).includes(mode)) {
    throw refuse(422, 'INVALID_SUBJECT_SELECTOR_MODE', `subjectSelectorMode must be one of ${SUBJECT_SELECTOR_MODES.join(', ')}`, 'requester', '3.7', 'valid mode required');
  }
  const relevantGroupIds: string[] = [];
  if (change.relevantGroupIds !== undefined && change.relevantGroupIds !== null) {
    if (!Array.isArray(change.relevantGroupIds)) throw refuse(422, 'INVALID_RELEVANT_GROUPS', 'relevantGroupIds must be an array', 'requester', '3.7', 'UUID array');
    for (const g of change.relevantGroupIds) {
      if (typeof g !== 'string' || !UUID_PATTERN.test(g)) throw refuse(422, 'INVALID_RELEVANT_GROUPS', 'invalid group UUID', 'requester', '3.7', 'valid group UUID');
      const l = lower(g);
      if (!relevantGroupIds.includes(l)) relevantGroupIds.push(l);
    }
  }
  const dup = await pool.query(
    'SELECT id FROM gateway_broker_audiences WHERE broker_service_id = $1 AND gateway_service_id = $2 AND installation_id = $3 AND revoked_at IS NULL LIMIT 1',
    [brokerServiceId, gatewayServiceId, installationId],
  );
  if (dup.rows.length > 0) throw refuse(409, 'GATEWAY_AUDIENCE_ALREADY_BOUND', 'Active broker audience already bound', 'target', '4.2', 'no duplicate active audience');

  const venueSelectorMap = change.venueSelectorMap && typeof change.venueSelectorMap === 'object' && !Array.isArray(change.venueSelectorMap)
    ? change.venueSelectorMap : {};
  const gatewaySelectorMap = change.gatewaySelectorMap && typeof change.gatewaySelectorMap === 'object' && !Array.isArray(change.gatewaySelectorMap)
    ? change.gatewaySelectorMap : {};

  return {
    targetType: GATEWAY_BROKER_AUDIENCE_TARGET, targetId: installationId, targetObjects: null, grantee: null,
    before: { audienceExists: false, brokerServiceId, gatewayServiceId, installationId },
    requested: {
      operation: 'bind', brokerServiceId, introspectorServiceId, gatewayServiceId, installationId,
      relevantGroupIds, venueSelectorMap, gatewaySelectorMap, subjectSelectorMode: mode as SubjectSelectorMode,
    },
    objects: [{ objectId: installationId, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: relevantGroupIds }, lifetime: null,
    subject: `gateway.broker_audience bind ${brokerServiceId}`,
  };
}

async function staleGatewayBrokerAudience(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const req = spec.requested ?? {};
  if (req.operation === 'revoke') {
    const r = await client.query('SELECT revoked_at FROM gateway_broker_audiences WHERE id = $1', [String(req.audienceId ?? row.target_id)]);
    return !r.rows[0] || r.rows[0].revoked_at !== null ? 'broker audience is no longer active' : null;
  }
  const inst = (await client.query('SELECT revoked_at FROM gateway_installations WHERE id = $1', [String(req.installationId ?? row.target_id)])).rows[0];
  if (!inst || inst.revoked_at !== null) return 'gateway installation is no longer active';
  const dup = await client.query(
    'SELECT id FROM gateway_broker_audiences WHERE broker_service_id = $1 AND gateway_service_id = $2 AND installation_id = $3 AND revoked_at IS NULL LIMIT 1',
    [String(req.brokerServiceId), String(req.gatewayServiceId), String(req.installationId)],
  );
  return dup.rows.length > 0 ? 'another active broker audience already exists for this tuple' : null;
}

async function applyGatewayBrokerAudience(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const within = { stepUp: extractStepUp(input), approvalId: String(row.id), seam: 'change-request' };
    if (approved.operation === 'revoke') {
      const rec = await gatewayBrokerAudienceService.revokeAudienceWithin(client, String(approved.audienceId ?? row.target_id), approved.reason, actor.principalId!, actor, within);
      return { after: { revokedAt: rec.revokedAt, audienceId: rec.id }, effect: { operation: 'revoke', audience: rec }, revertAt: null };
    }
    const rec = await gatewayBrokerAudienceService.bindAudienceWithin(client, approved, actor.principalId!, actor, within);
    return { after: { audienceExists: true, audienceId: rec.id }, effect: { operation: 'bind', audience: rec }, revertAt: null };
  } catch (e) { mapExecutorError(e); }
}

// ── 6. gateway.watchdog_override (GW8) ───────────────────────────────────────

async function resolveGatewayWatchdogOverride({ input, change }: { input: any; change: Record<string, unknown> }) {
  onlyKeys(change, GATEWAY_WATCHDOG_OVERRIDE_TARGET, GATEWAY_WATCHDOG_OVERRIDE_FIELDS);
  if (change.operation !== undefined && !isAcceptedOperation(GATEWAY_WATCHDOG_OVERRIDE_OPERATIONS, change.operation)) {
    throw unknownOperation(GATEWAY_WATCHDOG_OVERRIDE_TARGET, GATEWAY_WATCHDOG_OVERRIDE_OPERATIONS);
  }
  const venueBindingId = pickUuid(change.venueBindingId, input.targetId);
  if (!UUID_PATTERN.test(venueBindingId)) throw refuse(422, 'INVALID_ID', 'venueBindingId must be a valid UUID', 'requester', '3.7', 'UUID required');
  const ex = await gatewayVenueService.getVenueById(venueBindingId);
  if (!ex || ex.revokedAt !== null) throw refuse(404, 'GATEWAY_VENUE_NOT_FOUND', 'Active gateway venue binding not found', 'target', '4.2', 'active venue binding required');
  const overrideDate = typeof change.overrideUntil === 'string' ? new Date(change.overrideUntil) : null;
  const now = Date.now();
  if (!overrideDate || !Number.isFinite(overrideDate.getTime()) || overrideDate.getTime() <= now || overrideDate.getTime() - now > 7 * 24 * 3600 * 1000) {
    throw refuse(422, 'INVALID_OVERRIDE_UNTIL', 'overrideUntil must be a future ISO timestamp within 7 days', 'requester', '3.7', 'bounded overrideUntil required');
  }
  const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim().slice(0, 500) : '';
  if (!reason) throw refuse(422, 'REASON_REQUIRED', 'reason is required', 'requester', '3.7', 'reason required');
  return {
    targetType: GATEWAY_WATCHDOG_OVERRIDE_TARGET, targetId: ex.id, targetObjects: null, grantee: null,
    before: { venueBindingId: ex.id, clearanceEpoch: ex.clearanceEpoch },
    requested: { operation: 'override', venueBindingId: ex.id, overrideUntil: overrideDate.toISOString(), reason },
    objects: [{ objectId: ex.id, ownerIds: [] }],
    scope: { projectIds: ex.projectFilterIds ?? [], reportIds: [], groupIds: [] }, lifetime: null,
    subject: `gateway.watchdog_override ${ex.venueKind}:${ex.venueExternalId}`,
  };
}

async function staleGatewayWatchdogOverride(client: PoolClient, row: any, spec: Record<string, any>): Promise<string | null> {
  const cur = (await client.query('SELECT clearance_epoch, revoked_at FROM gateway_venue_bindings WHERE id = $1', [String(spec.requested?.venueBindingId ?? row.target_id)])).rows[0];
  if (!cur || cur.revoked_at !== null) return 'venue binding is no longer active';
  return Number(cur.clearance_epoch) !== Number(spec.before?.clearanceEpoch) ? 'venue clearance changed since request was filed' : null;
}

async function applyGatewayWatchdogOverride(client: PoolClient, row: any, approved: Record<string, any>, input: any, actor: AuditActor) {
  try {
    const within = { stepUp: extractStepUp(input), approvalId: String(row.id), seam: 'change-request' };
    const rec = await gatewayVenueService.setWatchdogOverrideWithin(
      client,
      { venueBindingId: approved.venueBindingId ?? row.target_id, overrideUntil: approved.overrideUntil, reason: approved.reason },
      actor.principalId!,
      actor,
      within,
    );
    return { after: { overrideUntil: rec.overrideUntil, clearanceEpoch: rec.clearanceEpoch }, effect: { watchdog: rec }, revertAt: null };
  } catch (e) { mapExecutorError(e); }
}

// ── Target Registration ──────────────────────────────────────────────────────

defineChangeTarget({
  type: GATEWAY_INSTALLATION_BIND_TARGET, family: 'gateway', actIds: ['GW1', 'GW2'], filerTier: 'administrator',
  decider: { tier: 'root', rule: "A root login session signed in to the dashboard, with step-up: binding or revoking a messaging gateway installation is root-only." },
  storedSession: true, objectType: null, fields: GATEWAY_INSTALLATION_BIND_FIELDS, narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: 'Bind or revoke a messaging gateway installation',
  resolve: resolveGatewayInstallationBind, stale: staleGatewayInstallationBind, apply: applyGatewayInstallationBind,
});

defineChangeTarget({
  type: GATEWAY_VENUE_OVERRIDE_TARGET, family: 'gateway', actIds: ['GW3', 'GW4'], filerTier: 'administrator',
  decider: { tier: 'root', rule: "A root login session signed in to the dashboard, with step-up: binding or raising a room disclosure clearance is root-only." },
  storedSession: true, objectType: null, fields: GATEWAY_VENUE_OVERRIDE_FIELDS, narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: 'Bind or raise a messaging room disclosure clearance ceiling',
  resolve: resolveGatewayVenueOverride, stale: staleGatewayVenueOverride, apply: applyGatewayVenueOverride,
});

defineChangeTarget({
  type: GATEWAY_VENUE_BIND_TARGET, family: 'gateway', actIds: ['GW5', 'GW5b'], filerTier: 'administrator',
  decider: { tier: 'administrator', requiredScopes: ['services:admin'], rule: 'Root, or an administrator signed in to the dashboard with services:admin, with step-up.' },
  storedSession: true, objectType: null, fields: GATEWAY_VENUE_BIND_FIELDS, narrowableFields: ['clearanceScopes', 'projectFilterIds', 'inheritToThreads'],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: 'Protectively narrow or revoke a messaging room disclosure clearance',
  resolve: resolveGatewayVenueBind, narrow: narrowGatewayVenueBind, stale: staleGatewayVenueBind, apply: applyGatewayVenueBind,
});

defineChangeTarget({
  type: IDENTITY_PLATFORM_LINK_REVOKE_TARGET, family: 'identity', actIds: ['GW6'], filerTier: 'administrator',
  decider: { tier: 'administrator', requiredScopes: ['principals:admin'], rule: 'Root, or an administrator signed in to the dashboard with principals:admin, with step-up.' },
  storedSession: true, objectType: null, fields: IDENTITY_PLATFORM_LINK_REVOKE_FIELDS, narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none', caseDPrincipalFields: ['accountPrincipalId'] }, built: true,
  summary: 'Revoke a linked external messaging identity and all active gateway OBO sessions under it',
  resolve: resolveIdentityPlatformLinkRevoke, stale: staleIdentityPlatformLinkRevoke, apply: applyIdentityPlatformLinkRevoke,
});

defineChangeTarget({
  type: GATEWAY_BROKER_AUDIENCE_TARGET, family: 'gateway', actIds: ['GW7', 'GW7b'], filerTier: 'administrator',
  decider: { tier: 'root', rule: 'A root login session signed in to the dashboard, with step-up: binding or revoking a gateway broker audience is root-only.' },
  storedSession: true, objectType: null, fields: GATEWAY_BROKER_AUDIENCE_FIELDS, narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: 'Bind or revoke a gateway broker audience entitlement',
  resolve: resolveGatewayBrokerAudience, stale: staleGatewayBrokerAudience, apply: applyGatewayBrokerAudience,
});

defineChangeTarget({
  type: GATEWAY_WATCHDOG_OVERRIDE_TARGET, family: 'gateway', actIds: ['GW8'], filerTier: 'administrator',
  decider: { tier: 'root', rule: 'A root login session signed in to the dashboard, with step-up: overriding a muted gateway venue watchdog is root-only.' },
  storedSession: true, objectType: null, fields: GATEWAY_WATCHDOG_OVERRIDE_FIELDS, narrowableFields: [],
  selfDecision: { mode: 'admin_step_up_only', caseC: 'none' }, built: true,
  summary: 'Grant a time-bounded root override on a muted gateway venue watchdog',
  resolve: resolveGatewayWatchdogOverride, stale: staleGatewayWatchdogOverride, apply: applyGatewayWatchdogOverride,
});
