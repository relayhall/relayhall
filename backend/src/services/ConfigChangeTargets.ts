/**
 * ConfigChangeTargets.ts — Tranche 3b (F2-MAIN T3b, owner ruling E721, section 7 row T3b)
 * change targets for deployment, directory, profile, and notification configuration:
 *   1. `appearance.change`         (R1–R4; `/appearance`, `/appearance/reset`, `/appearance/revert/:versionNo`, `/appearance/assets/:kind`)
 *   2. `webhook.change`            (R5–R7; `/webhooks`, `/webhooks/:id`)
 *   3. `litellm.change`            (R32–R35; `/admin/litellm/models`, `/admin/litellm/keys`)
 *   4. `notification.endpoint`     (R46–R47; `/notification-endpoints`, `/notification-endpoints/:id`)
 *   5. `directory_group.reference` (R23–R24; `/directory-group-references/:id/use`, `/directory-group-references/:id`)
 *   6. `profile.definition`        (R25–R29; `/access-profiles`, `/access-profiles/:id`, `/access-profiles/:id/versions`, `/access-profiles/:id/publish`)
 *
 * (`plugin.capability` for PL1–PL3 is handled in `PluginChangeTargets.ts`.)
 */

import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import { isAcceptedOperation } from '../utils/changeTargetOperations';
import {
  appearanceService,
  AppearanceValidationError,
  AssetRejected,
  isAssetKind,
  parseAppearanceOverrides,
  type AssetKind,
} from './AppearanceService';
import { inspectAsset } from '../utils/imageSafety';
import {
  unknownEvents,
  goSignalEvents,
  subscriberRefusal,
  createWebhookSubscriptionTx,
  updateWebhookSubscriptionTx,
  deleteWebhookSubscriptionTx,
  SELECT_COLUMNS as WEBHOOK_SELECT_COLUMNS,
} from '../routes/webhooks';
import { OBSERVABLE_EVENTS, GO_SIGNAL_EVENTS } from './WebhookService';
import {
  liteLLMAdminService,
  LiteLLMAdminError,
  type CreateLiteLLMModelInput,
  type GenerateLiteLLMKeyInput,
} from './LiteLLMAdminService';
import {
  notificationEndpointService,
  NotificationEndpointService,
  NotificationEndpointValidationError,
  NOTIFICATION_ENDPOINT_KINDS,
  type NotificationEndpointKind,
} from './NotificationEndpointService';
import {
  directoryCarriageService,
  DirectoryCarriageError,
} from './DirectoryCarriageService';
import { validateGroupDescription, validateGroupName, GroupError } from './GroupService';
import {
  accessProfileService,
  AccessProfileError,
  validateRules,
  assertGovernableSurfaceSelectors,
  assertProjectBoundedSelectors,
} from './AccessProfileService';
import { scopesSatisfy } from '../utils/scopeMap';

export const APPEARANCE_CHANGE_TARGET = 'appearance.change' as const;
export const WEBHOOK_CHANGE_TARGET = 'webhook.change' as const;
export const LITELLM_CHANGE_TARGET = 'litellm.change' as const;
export const NOTIFICATION_ENDPOINT_TARGET = 'notification.endpoint' as const;
export const DIRECTORY_GROUP_REFERENCE_TARGET = 'directory_group.reference' as const;
export const PROFILE_DEFINITION_TARGET = 'profile.definition' as const;

// W95 census item 2 (a): every operation spelling each validator below accepts.
export const APPEARANCE_CHANGE_OPERATIONS = ['save', 'reset', 'revert', 'asset'] as const;
export const WEBHOOK_CHANGE_OPERATIONS = ['create', 'update', 'delete'] as const;
export const LITELLM_CHANGE_OPERATIONS = ['model.create', 'model.delete', 'key.generate', 'key.delete'] as const;
export const NOTIFICATION_ENDPOINT_OPERATIONS = ['upsert', 'set', 'delete', 'remove'] as const;
export const DIRECTORY_GROUP_REFERENCE_OPERATIONS = ['use', 'bind', 'delete'] as const;
export const PROFILE_DEFINITION_OPERATIONS = ['create', 'update', 'delete', 'version.create', 'publish'] as const;

export const APPEARANCE_CHANGE_FIELDS = [
  'operation',
  'displayName',
  'loginTitle',
  'loginSubtitle',
  'defaultTheme',
  'accentColor',
  'description',
  'links',
  'teamMarkdown',
  'versionNo',
  'kind',
  'assetBase64',
  'contentType',
] as const;

export const WEBHOOK_CHANGE_FIELDS = [
  'operation',
  'events',
  'description',
  'active',
  'subscriberPrincipalId',
  'subscriberCredentialId',
  'deliveryCursor',
] as const;

export const LITELLM_CHANGE_FIELDS = [
  'operation',
  'modelName',
  'providerModel',
  'apiBase',
  'apiKeyEnv',
  'mode',
  'id',
  'name',
  'agentId',
  'projectId',
  'models',
  'maxBudget',
  'budgetDuration',
  'duration',
] as const;

export const NOTIFICATION_ENDPOINT_FIELDS = [
  'operation',
  'principalId',
  'kind',
  'target',
  'enabled',
] as const;

export const DIRECTORY_GROUP_REFERENCE_FIELDS = [
  'operation',
  'name',
  'description',
] as const;

export const PROFILE_DEFINITION_FIELDS = [
  'operation',
  'name',
  'description',
  'rules',
  'versionId',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_FIELD_NAMES = new Set([
  'secret',
  'deliverySecret',
  'delivery_secret',
  'signingSecret',
  'signing_secret',
  'token',
  'apiKey',
  'api_key',
  'key',
  'password',
  'privateKey',
  'private_key',
  'clientSecret',
  'client_secret',
]);

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function lower(value: string): string {
  return value.toLowerCase();
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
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

function assertNoSecretFields(obj: Record<string, unknown>, targetType: string): void {
  for (const key of Object.keys(obj)) {
    if (SECRET_FIELD_NAMES.has(key) && obj[key] !== undefined && obj[key] !== null && obj[key] !== '') {
      throw refuse(
        422,
        'SECRET_VALUE_REFUSED',
        `${targetType} never carries a raw secret value (${key})`,
        'requester',
        '3.1',
        'No target carries a secret value',
        { field: key },
      );
    }
  }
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
      '3.1',
      `${targetType} admits ${allowed.join(', ')}`,
    );
  }
  assertNoSecretFields(obj, targetType);
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(
      422,
      'UNKNOWN_FIELD',
      `unknown field on ${targetType}: ${extra.join(', ')}`,
      subject,
      '3.1',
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

function assertAdminOrRootFiler(
  ctx: { tier: 'root' | 'administrator' | 'user' },
  targetType: string,
): void {
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      `an ordinary user has no standing to file ${targetType}: root or an administrator files it`,
      'requester',
      '4.1',
      `${targetType} is filed by root or an administrator`,
      { tier: ctx.tier },
    );
  }
}

function mapExecutorError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof AppearanceValidationError) {
    const status = e.code === 'VERSION_NOT_FOUND' ? 404 : 422;
    throw refuse(status, e.code, e.message, 'requester', '3.1', e.message);
  }
  if (e instanceof AssetRejected) {
    const status = e.reason === 'OVERSIZE_BYTES' ? 413 : 422;
    throw refuse(status, e.reason, e.message, 'requester', '3.1', e.message);
  }
  if (e instanceof LiteLLMAdminError) {
    const code = e.code === 'raw_secret_rejected' ? 'SECRET_VALUE_REFUSED' : e.code.toUpperCase();
    const status = e.statusCode === 400 ? 422 : e.statusCode;
    throw refuse(status, code, e.message, 'requester', '3.1', e.message);
  }
  if (e instanceof NotificationEndpointValidationError) {
    throw refuse(422, e.code, e.message, 'requester', '3.1', e.message);
  }
  if (e instanceof DirectoryCarriageError) {
    throw refuse(
      e.status,
      e.code,
      e.message,
      e.status === 404 ? 'target' : 'requester',
      '3.1',
      e.message,
      e.field ? { field: e.field } : {},
    );
  }
  if (e instanceof GroupError) {
    throw refuse(
      e.status,
      e.code,
      e.message,
      e.status === 404 ? 'target' : 'requester',
      '3.1',
      e.message,
      e.field ? { field: e.field } : {},
    );
  }
  if (e instanceof AccessProfileError) {
    throw refuse(
      e.status,
      e.code,
      e.message,
      e.status === 404 ? 'target' : 'requester',
      '3.1',
      e.message,
      e.field ? { field: e.field } : {},
    );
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

// ═══════════════════════════════════════════════════════════════════════════
// 1. appearance.change (R1–R4; /appearance, /appearance/reset, /appearance/revert/:versionNo, /appearance/assets/:kind)
// ═══════════════════════════════════════════════════════════════════════════

const APPEARANCE_OVERRIDE_KEYS = [
  'displayName',
  'loginTitle',
  'loginSubtitle',
  'defaultTheme',
  'accentColor',
  'description',
  'links',
  'teamMarkdown',
] as const;

export async function resolveAppearanceChangeFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  assertAdminOrRootFiler(ctx, APPEARANCE_CHANGE_TARGET);
  onlyKeys(change, APPEARANCE_CHANGE_TARGET, APPEARANCE_CHANGE_FIELDS);

  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined
      ? rawOp
      : 'versionNo' in change
        ? 'revert'
        : 'assetBase64' in change || 'kind' in change
          ? 'asset'
          : APPEARANCE_OVERRIDE_KEYS.some((k) => k in change)
            ? 'save'
            : undefined;

  if (!isAcceptedOperation(APPEARANCE_CHANGE_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "appearance.change operation must be 'save', 'reset', 'revert', or 'asset'",
      'requester',
      '3.1',
      "operation is 'save' | 'reset' | 'revert' | 'asset'",
    );
  }

  const currentView = await appearanceService.get();
  const rawTargetId = typeof input.targetId === 'string' && input.targetId.trim() ? input.targetId.trim() : 'singleton';

  if (inferredOp === 'save') {
    onlyKeys(change, APPEARANCE_CHANGE_TARGET, ['operation', ...APPEARANCE_OVERRIDE_KEYS]);
    const overrideInput: Record<string, unknown> = {};
    for (const k of APPEARANCE_OVERRIDE_KEYS) {
      if (k in change) overrideInput[k] = change[k];
    }
    let parsed;
    try {
      parsed = parseAppearanceOverrides(overrideInput);
    } catch (e) {
      mapExecutorError(e);
    }
    return {
      targetType: APPEARANCE_CHANGE_TARGET,
      targetId: 'singleton',
      targetObjects: null,
      grantee: null,
      before: {
        overrides: currentView.overrides,
        updatedAt: currentView.updatedAt,
      },
      requested: {
        operation: 'save',
        ...parsed,
      },
      objects: [{ objectId: 'appearance:singleton', ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: 'appearance.change save on deployment appearance',
    };
  }

  if (inferredOp === 'reset') {
    onlyKeys(change, APPEARANCE_CHANGE_TARGET, ['operation']);
    return {
      targetType: APPEARANCE_CHANGE_TARGET,
      targetId: 'singleton',
      targetObjects: null,
      grantee: null,
      before: {
        overrides: currentView.overrides,
        updatedAt: currentView.updatedAt,
      },
      requested: {
        operation: 'reset',
      },
      objects: [{ objectId: 'appearance:singleton', ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: 'appearance.change reset on deployment appearance',
    };
  }

  if (inferredOp === 'revert') {
    onlyKeys(change, APPEARANCE_CHANGE_TARGET, ['operation', 'versionNo']);
    const rawVersionNo =
      change.versionNo !== undefined
        ? Number(change.versionNo)
        : /^\d+$/.test(rawTargetId)
          ? Number(rawTargetId)
          : NaN;
    if (!Number.isSafeInteger(rawVersionNo) || rawVersionNo < 1 || rawVersionNo > 2147483647) {
      throw refuse(
        422,
        'INVALID_VERSION',
        'versionNo must be a positive integer up to 2147483647',
        'requester',
        '3.1',
        'versionNo is a positive integer',
        { field: 'versionNo' },
      );
    }
    const vq = await pool.query('SELECT version_no, snapshot FROM appearance_versions WHERE version_no = $1 LIMIT 1', [
      rawVersionNo,
    ]);
    if (vq.rows.length === 0) {
      throw refuse(
        404,
        'VERSION_NOT_FOUND',
        `Appearance version ${rawVersionNo} was not found`,
        'target',
        '4.2',
        'the target appearance version exists',
      );
    }
    return {
      targetType: APPEARANCE_CHANGE_TARGET,
      targetId: 'singleton',
      targetObjects: null,
      grantee: null,
      before: {
        overrides: currentView.overrides,
        updatedAt: currentView.updatedAt,
      },
      requested: {
        operation: 'revert',
        versionNo: rawVersionNo,
      },
      objects: [{ objectId: 'appearance:singleton', ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `appearance.change revert to version ${rawVersionNo}`,
    };
  }

  // inferredOp === 'asset'
  onlyKeys(change, APPEARANCE_CHANGE_TARGET, ['operation', 'kind', 'assetBase64', 'contentType']);
  const rawKind =
    typeof change.kind === 'string' && change.kind.trim()
      ? change.kind.trim()
      : isAssetKind(rawTargetId)
        ? rawTargetId
        : '';
  if (!isAssetKind(rawKind)) {
    throw refuse(
      422,
      'INVALID_ASSET_KIND',
      'kind must be logo, favicon, or mark',
      'requester',
      '3.1',
      'kind is logo | favicon | mark',
      { field: 'kind' },
    );
  }
  const kind: AssetKind = rawKind;
  if (typeof change.assetBase64 !== 'string' || !change.assetBase64.trim()) {
    throw refuse(
      422,
      'ASSET_REQUIRED',
      'assetBase64 must be a non-empty base64 string',
      'requester',
      '3.1',
      'assetBase64 is required',
      { field: 'assetBase64' },
    );
  }
  const uploaded = Buffer.from(change.assetBase64.trim(), 'base64');
  let inspected;
  try {
    inspected = inspectAsset(uploaded, { kind });
  } catch (e) {
    mapExecutorError(e);
  }
  const sha256 = createHash('sha256').update(inspected.bytes).digest('hex');
  return {
    targetType: APPEARANCE_CHANGE_TARGET,
    targetId: kind,
    targetObjects: null,
    grantee: null,
    before: {
      kind,
      activeAsset: currentView.assets[kind] ?? null,
    },
    requested: {
      operation: 'asset',
      kind,
      assetBase64: inspected.bytes.toString('base64'),
      mime: inspected.mime,
      width: inspected.width,
      height: inspected.height,
      byteSize: inspected.bytes.length,
      sha256,
    },
    objects: [{ objectId: `appearance:asset:${kind}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `appearance.change asset (${kind})`,
  };
}

export async function appearanceChangeStaleReason(
  client: PoolClient,
  _row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const currentView = await appearanceService.get(client);
  if (requested.operation === 'asset') {
    const kind = String(requested.kind) as AssetKind;
    const prevId = before.activeAsset?.id ?? null;
    const liveId = currentView.assets[kind]?.id ?? null;
    if (prevId !== liveId) {
      return `the active ${kind} asset changed meanwhile`;
    }
    return null;
  }
  if (requested.operation === 'revert') {
    const vq = await client.query('SELECT 1 FROM appearance_versions WHERE version_no = $1 LIMIT 1', [
      Number(requested.versionNo),
    ]);
    if (vq.rows.length === 0) {
      return `appearance version ${requested.versionNo} no longer exists`;
    }
  }
  if (stableJson(currentView.overrides) !== stableJson(before.overrides)) {
    return 'deployment appearance overrides changed meanwhile';
  }
  return null;
}

export async function applyAppearanceChangeTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const within = {
    client,
    actor,
    ledger: { stepUp, decisionLedger: ledger },
  };
  try {
    if (approved.operation === 'save') {
      const overrideInput: Record<string, unknown> = {};
      for (const k of APPEARANCE_OVERRIDE_KEYS) {
        if (k in approved) overrideInput[k] = approved[k];
      }
      const res = await appearanceService.save(overrideInput, input.deciderPrincipalId, within);
      return {
        after: {
          operation: 'save',
          versionNo: res.version.versionNo,
          overrides: res.appearance.overrides,
        },
        effect: {
          appearance: res.appearance,
          version: res.version,
        },
        revertAt: null,
      };
    }
    if (approved.operation === 'reset') {
      const res = await appearanceService.reset(input.deciderPrincipalId, within);
      return {
        after: {
          operation: 'reset',
          versionNo: res.version.versionNo,
          overrides: res.appearance.overrides,
        },
        effect: {
          appearance: res.appearance,
          version: res.version,
        },
        revertAt: null,
      };
    }
    if (approved.operation === 'revert') {
      const res = await appearanceService.revert(Number(approved.versionNo), input.deciderPrincipalId, within);
      return {
        after: {
          operation: 'revert',
          revertedToVersionNo: Number(approved.versionNo),
          versionNo: res.version.versionNo,
          overrides: res.appearance.overrides,
        },
        effect: {
          appearance: res.appearance,
          version: res.version,
        },
        revertAt: null,
      };
    }
    // asset
    const kind = String(approved.kind) as AssetKind;
    const bytes = Buffer.from(String(approved.assetBase64), 'base64');
    const asset = await appearanceService.putAsset(kind, bytes, input.deciderPrincipalId, within);
    return {
      after: {
        operation: 'asset',
        kind,
        assetId: asset.id,
        sha256: asset.sha256,
        mime: asset.mime,
        width: asset.width,
        height: asset.height,
        byteSize: asset.byteSize,
      },
      effect: {
        asset: {
          id: asset.id,
          kind: asset.kind,
          mime: asset.mime,
          width: asset.width,
          height: asset.height,
          byteSize: asset.byteSize,
          sha256: asset.sha256,
          url: `/api/appearance/assets/${asset.kind}/${asset.sha256}`,
        },
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. webhook.change (R5–R7; /webhooks, /webhooks/:id)
// ═══════════════════════════════════════════════════════════════════════════

function validateWebhookEventsOrThrow(events: unknown): string[] | undefined {
  if (events === undefined || events === null) return undefined;
  if (!Array.isArray(events) || !events.every((e) => typeof e === 'string')) {
    throw refuse(
      422,
      'INVALID_EVENTS',
      'events must be an array of event name strings',
      'requester',
      '3.1',
      'events is an array of observable event strings',
      { field: 'events' },
    );
  }
  const unknown = unknownEvents(events);
  if (unknown.length > 0) {
    throw refuse(
      422,
      'UNKNOWN_EVENT',
      `Unknown event(s): ${unknown.join(', ')}. Valid events: ${OBSERVABLE_EVENTS.join(', ')}`,
      'requester',
      '3.1',
      'events are drawn from OBSERVABLE_EVENTS',
      { field: 'events', unknown },
    );
  }
  const goSignals = goSignalEvents(events);
  if (goSignals.length > 0) {
    throw refuse(
      422,
      'GO_SIGNAL_NOT_OBSERVABLE',
      `Go signals cannot be observed by subscription: ${goSignals.join(', ')} (${GO_SIGNAL_EVENTS.join(', ')})`,
      'requester',
      '3.1',
      'go-signal events are not observable by webhook subscription',
      { field: 'events', goSignals },
    );
  }
  return events as string[];
}

export async function resolveWebhookChangeFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  assertAdminOrRootFiler(ctx, WEBHOOK_CHANGE_TARGET);
  onlyKeys(change, WEBHOOK_CHANGE_TARGET, WEBHOOK_CHANGE_FIELDS);

  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  const targetIsUuid = UUID_PATTERN.test(rawTargetId);
  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined
      ? rawOp
      : targetIsUuid
        ? 'events' in change ||
          'description' in change ||
          'active' in change ||
          'subscriberPrincipalId' in change ||
          'subscriberCredentialId' in change
          ? 'update'
          : 'delete'
        : 'create';

  if (!isAcceptedOperation(WEBHOOK_CHANGE_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "webhook.change operation must be 'create', 'update', or 'delete'",
      'requester',
      '3.1',
      "operation is 'create' | 'update' | 'delete'",
    );
  }

  if (inferredOp === 'create') {
    const events = validateWebhookEventsOrThrow(change.events);
    if (change.description !== undefined && change.description !== null) {
      if (typeof change.description !== 'string' || change.description.length > 500) {
        throw refuse(
          422,
          'INVALID_DESCRIPTION',
          'description must be a string of at most 500 characters',
          'requester',
          '3.1',
          'description is at most 500 characters',
          { field: 'description' },
        );
      }
    }
    if (change.active !== undefined && typeof change.active !== 'boolean') {
      throw refuse(
        422,
        'INVALID_ACTIVE',
        'active must be a boolean',
        'requester',
        '3.1',
        'active is a boolean',
        { field: 'active' },
      );
    }
    if (change.deliveryCursor !== undefined && change.deliveryCursor !== null) {
      if (typeof change.deliveryCursor !== 'string' || !/^\d+$/.test(change.deliveryCursor)) {
        throw refuse(
          422,
          'INVALID_DELIVERY_CURSOR',
          'deliveryCursor must be a decimal cursor string',
          'requester',
          '3.1',
          'deliveryCursor is a decimal string',
          { field: 'deliveryCursor' },
        );
      }
    }
    const wantsActive = change.active === undefined ? true : change.active === true;
    const subPrinc =
      typeof change.subscriberPrincipalId === 'string' && change.subscriberPrincipalId.trim()
        ? change.subscriberPrincipalId.trim()
        : null;
    const subCred =
      typeof change.subscriberCredentialId === 'string' && change.subscriberCredentialId.trim()
        ? change.subscriberCredentialId.trim()
        : null;

    if (wantsActive && (!subPrinc || !UUID_PATTERN.test(subPrinc))) {
      throw refuse(
        422,
        'SUBSCRIPTION_UNATTRIBUTED',
        'An active subscription requires subscriberPrincipalId (a Connector principal UUID)',
        'requester',
        '3.1',
        'an active subscription names a Connector subscriberPrincipalId',
        { field: 'subscriberPrincipalId' },
      );
    }
    if (subPrinc && !UUID_PATTERN.test(subPrinc)) {
      throw refuse(
        422,
        'INVALID_SUBSCRIBER_PRINCIPAL',
        'subscriberPrincipalId must be a valid UUID',
        'requester',
        '3.1',
        'subscriberPrincipalId is a UUID',
        { field: 'subscriberPrincipalId' },
      );
    }
    if (subCred && !UUID_PATTERN.test(subCred)) {
      throw refuse(
        422,
        'INVALID_SUBSCRIBER_CREDENTIAL',
        'subscriberCredentialId must be a valid UUID',
        'requester',
        '3.1',
        'subscriberCredentialId is a UUID',
        { field: 'subscriberCredentialId' },
      );
    }
    if (subPrinc) {
      const subProblem = await subscriberRefusal(subPrinc, subCred);
      if (subProblem) {
        throw refuse(
          422,
          'INVALID_SUBSCRIBER_PRINCIPAL',
          subProblem,
          'requester',
          '3.1',
          'the subscriber Connector and credential are valid for delivery',
        );
      }
    }

    const targetId = subPrinc ? lower(subPrinc) : 'new';
    return {
      targetType: WEBHOOK_CHANGE_TARGET,
      targetId,
      targetObjects: null,
      grantee: null,
      before: {
        exists: false,
      },
      requested: {
        operation: 'create',
        ...(events ? { events } : {}),
        ...(typeof change.description === 'string' ? { description: change.description } : {}),
        active: wantsActive,
        subscriberPrincipalId: subPrinc ? lower(subPrinc) : null,
        subscriberCredentialId: subCred ? lower(subCred) : null,
        ...(typeof change.deliveryCursor === 'string' ? { deliveryCursor: change.deliveryCursor } : {}),
      },
      objects: [{ objectId: `webhook:${targetId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: 'webhook.change create subscription',
    };
  }

  if (!targetIsUuid) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      `webhook.change ${inferredOp} requires a webhook subscription UUID in targetId`,
      'requester',
      '3.1',
      'targetId is a webhook UUID',
    );
  }
  const webhookId = lower(rawTargetId);
  const wq = await pool.query(`SELECT ${WEBHOOK_SELECT_COLUMNS} FROM webhooks WHERE id = $1`, [webhookId]);
  if (wq.rows.length === 0) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Webhook subscription not found', 'target', '4.2', 'the target webhook exists');
  }
  const cur = wq.rows[0];

  if (inferredOp === 'update') {
    onlyKeys(change, WEBHOOK_CHANGE_TARGET, [
      'operation',
      'events',
      'description',
      'active',
      'subscriberPrincipalId',
      'subscriberCredentialId',
    ]);
    const events = validateWebhookEventsOrThrow(change.events);
    if (change.description !== undefined && change.description !== null) {
      if (typeof change.description !== 'string' || change.description.length > 500) {
        throw refuse(
          422,
          'INVALID_DESCRIPTION',
          'description must be a string of at most 500 characters',
          'requester',
          '3.1',
          'description is at most 500 characters',
          { field: 'description' },
        );
      }
    }
    if (change.active !== undefined && typeof change.active !== 'boolean') {
      throw refuse(
        422,
        'INVALID_ACTIVE',
        'active must be a boolean',
        'requester',
        '3.1',
        'active is a boolean',
        { field: 'active' },
      );
    }

    const effectiveSubscriber =
      typeof change.subscriberPrincipalId === 'string' && change.subscriberPrincipalId.trim()
        ? change.subscriberPrincipalId.trim()
        : cur.subscriberPrincipalId
          ? String(cur.subscriberPrincipalId)
          : null;
    const effectiveCredential =
      typeof change.subscriberCredentialId === 'string' && change.subscriberCredentialId.trim()
        ? change.subscriberCredentialId.trim()
        : cur.subscriberCredentialId
          ? String(cur.subscriberCredentialId)
          : null;
    const effectiveActive = typeof change.active === 'boolean' ? change.active : Boolean(cur.active);

    if (effectiveActive && (!effectiveSubscriber || !UUID_PATTERN.test(effectiveSubscriber))) {
      throw refuse(
        422,
        'SUBSCRIPTION_UNATTRIBUTED',
        'An active subscription requires subscriberPrincipalId (a Connector principal UUID)',
        'requester',
        '3.1',
        'an active subscription names a Connector subscriberPrincipalId',
      );
    }
    if (effectiveSubscriber && !UUID_PATTERN.test(effectiveSubscriber)) {
      throw refuse(
        422,
        'INVALID_SUBSCRIBER_PRINCIPAL',
        'subscriberPrincipalId must be a valid UUID',
        'requester',
        '3.1',
        'subscriberPrincipalId is a UUID',
      );
    }
    if (effectiveCredential && !UUID_PATTERN.test(effectiveCredential)) {
      throw refuse(
        422,
        'INVALID_SUBSCRIBER_CREDENTIAL',
        'subscriberCredentialId must be a valid UUID',
        'requester',
        '3.1',
        'subscriberCredentialId is a UUID',
      );
    }
    if (effectiveSubscriber && (change.subscriberPrincipalId !== undefined || change.subscriberCredentialId !== undefined || effectiveActive)) {
      const subProblem = await subscriberRefusal(effectiveSubscriber, effectiveCredential);
      if (subProblem) {
        throw refuse(
          422,
          'INVALID_SUBSCRIBER_PRINCIPAL',
          subProblem,
          'requester',
          '3.1',
          'the subscriber Connector and credential are valid for delivery',
        );
      }
    }

    return {
      targetType: WEBHOOK_CHANGE_TARGET,
      targetId: webhookId,
      targetObjects: null,
      grantee: null,
      before: {
        id: webhookId,
        events: cur.events,
        description: cur.description,
        active: Boolean(cur.active),
        subscriberPrincipalId: cur.subscriberPrincipalId ?? null,
        subscriberCredentialId: cur.subscriberCredentialId ?? null,
      },
      requested: {
        operation: 'update',
        ...(events ? { events } : {}),
        ...(change.description !== undefined ? { description: change.description } : {}),
        ...(typeof change.active === 'boolean' ? { active: change.active } : {}),
        ...(typeof change.subscriberPrincipalId === 'string'
          ? { subscriberPrincipalId: lower(change.subscriberPrincipalId.trim()) }
          : {}),
        ...(typeof change.subscriberCredentialId === 'string'
          ? { subscriberCredentialId: lower(change.subscriberCredentialId.trim()) }
          : {}),
      },
      objects: [{ objectId: `webhook:${webhookId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `webhook.change: edit ${webhookId}`,
    };
  }

  // delete
  onlyKeys(change, WEBHOOK_CHANGE_TARGET, ['operation']);
  return {
    targetType: WEBHOOK_CHANGE_TARGET,
    targetId: webhookId,
    targetObjects: null,
    grantee: null,
    before: {
      id: webhookId,
      events: cur.events,
      description: cur.description,
      active: Boolean(cur.active),
      subscriberPrincipalId: cur.subscriberPrincipalId ?? null,
      subscriberCredentialId: cur.subscriberCredentialId ?? null,
    },
    requested: {
      operation: 'delete',
    },
    objects: [{ objectId: `webhook:${webhookId}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `webhook.change delete ${webhookId}`,
  };
}

export async function webhookChangeStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  if (requested.operation === 'create') {
    if (requested.subscriberPrincipalId) {
      const subProblem = await subscriberRefusal(
        String(requested.subscriberPrincipalId),
        requested.subscriberCredentialId ? String(requested.subscriberCredentialId) : null,
        client,
      );
      if (subProblem) return subProblem;
    }
    return null;
  }
  const webhookId = String(row.target_id);
  const wq = await client.query(`SELECT ${WEBHOOK_SELECT_COLUMNS} FROM webhooks WHERE id = $1 FOR UPDATE`, [webhookId]);
  if (wq.rows.length === 0) {
    return 'the webhook subscription no longer exists';
  }
  const cur = wq.rows[0];
  if (
    stableJson(cur.events ?? []) !== stableJson(before.events ?? []) ||
    (cur.description ?? null) !== (before.description ?? null) ||
    Boolean(cur.active) !== Boolean(before.active) ||
    (cur.subscriberPrincipalId ?? null) !== (before.subscriberPrincipalId ?? null) ||
    (cur.subscriberCredentialId ?? null) !== (before.subscriberCredentialId ?? null)
  ) {
    return 'the webhook subscription changed meanwhile';
  }
  return null;
}

export async function applyWebhookChangeTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const meta = { stepUp, decisionLedger: ledger };

  if (approved.operation === 'create') {
    const webhook = await createWebhookSubscriptionTx(
      client,
      {
        events: approved.events ?? null,
        description: approved.description ?? null,
        active: approved.active,
        subscriberPrincipalId: approved.subscriberPrincipalId ?? null,
        subscriberCredentialId: approved.subscriberCredentialId ?? null,
        deliveryCursor: approved.deliveryCursor ?? null,
      },
      actor,
      meta,
    );
    return {
      after: {
        operation: 'create',
        webhookId: webhook.id,
        events: webhook.events,
        active: webhook.active,
        subscriberPrincipalId: webhook.subscriberPrincipalId,
      },
      effect: {
        webhook,
      },
      revertAt: null,
    };
  }

  const webhookId = String(row.target_id);
  if (approved.operation === 'update') {
    const changedFields = Object.keys(approved).filter((k) => k !== 'operation');
    const webhook = await updateWebhookSubscriptionTx(
      client,
      webhookId,
      {
        events: approved.events ?? null,
        description: approved.description ?? null,
        active: approved.active,
        subscriberPrincipalId: approved.subscriberPrincipalId ?? null,
        subscriberCredentialId: approved.subscriberCredentialId ?? null,
        changedFields,
      },
      actor,
      meta,
    );
    if (!webhook) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'Webhook subscription not found', 'target', '4.2', 'the target webhook exists');
    }
    return {
      after: {
        operation: 'update',
        webhookId: webhook.id,
        events: webhook.events,
        active: webhook.active,
        subscriberPrincipalId: webhook.subscriberPrincipalId,
      },
      effect: {
        webhook,
      },
      revertAt: null,
    };
  }

  // delete
  const deleted = await deleteWebhookSubscriptionTx(client, webhookId, actor, meta);
  if (!deleted) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Webhook subscription not found', 'target', '4.2', 'the target webhook exists');
  }
  return {
    after: {
      operation: 'delete',
      webhookId: deleted.id,
      deleted: true,
    },
    effect: {
      webhookId: deleted.id,
      deleted: true,
    },
    revertAt: null,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. litellm.change (R32–R35; /admin/litellm/models, /admin/litellm/keys)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveLiteLLMChangeFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  assertAdminOrRootFiler(ctx, LITELLM_CHANGE_TARGET);
  onlyKeys(change, LITELLM_CHANGE_TARGET, LITELLM_CHANGE_FIELDS);

  const rawTargetId = typeof input.targetId === 'string' && input.targetId.trim() ? input.targetId.trim() : '';
  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined
      ? rawOp
      : 'modelName' in change || 'providerModel' in change
        ? 'model.create'
        : 'models' in change || 'maxBudget' in change
          ? 'key.generate'
          : undefined;

  if (!isAcceptedOperation(LITELLM_CHANGE_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "litellm.change operation must be 'model.create', 'model.delete', 'key.generate', or 'key.delete'",
      'requester',
      '3.1',
      "operation is 'model.create' | 'model.delete' | 'key.generate' | 'key.delete'",
    );
  }

  try {
    if (inferredOp === 'model.create') {
      onlyKeys(change, LITELLM_CHANGE_TARGET, [
        'operation',
        'modelName',
        'providerModel',
        'apiBase',
        'apiKeyEnv',
        'mode',
      ]);
      const validated = liteLLMAdminService.validateCreateModelInput({
        modelName: change.modelName as string,
        providerModel: change.providerModel as string,
        apiBase: change.apiBase as string | undefined,
        apiKeyEnv: change.apiKeyEnv as string | undefined,
        mode: change.mode as CreateLiteLLMModelInput['mode'],
      });
      return {
        targetType: LITELLM_CHANGE_TARGET,
        targetId: validated.modelName,
        targetObjects: null,
        grantee: null,
        before: {
          operation: 'model.create',
          modelName: validated.modelName,
        },
        requested: {
          operation: 'model.create',
          modelName: validated.modelName,
          providerModel: validated.providerModel,
          ...(validated.apiBase ? { apiBase: validated.apiBase } : {}),
          ...(validated.apiKeyEnv ? { apiKeyEnv: validated.apiKeyEnv } : {}),
          ...(validated.mode ? { mode: validated.mode } : {}),
        },
        objects: [{ objectId: `litellm:model:${validated.modelName}`, ownerIds: [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `litellm.change model.create ${validated.modelName}`,
      };
    }

    if (inferredOp === 'model.delete') {
      onlyKeys(change, LITELLM_CHANGE_TARGET, ['operation', 'id']);
      const idSource = change.id !== undefined ? change.id : rawTargetId;
      const modelId = liteLLMAdminService.validateDeleteModelId(idSource);
      return {
        targetType: LITELLM_CHANGE_TARGET,
        targetId: modelId,
        targetObjects: null,
        grantee: null,
        before: {
          operation: 'model.delete',
          id: modelId,
        },
        requested: {
          operation: 'model.delete',
          id: modelId,
        },
        objects: [{ objectId: `litellm:model:${modelId}`, ownerIds: [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `litellm.change model.delete ${modelId}`,
      };
    }

    if (inferredOp === 'key.generate') {
      onlyKeys(change, LITELLM_CHANGE_TARGET, [
        'operation',
        'name',
        'agentId',
        'projectId',
        'models',
        'maxBudget',
        'budgetDuration',
        'duration',
      ]);
      const validated = liteLLMAdminService.validateGenerateKeyInput({
        name: change.name as string,
        agentId: change.agentId as string | undefined,
        projectId: change.projectId as string | undefined,
        models: change.models as string[],
        maxBudget: change.maxBudget as number,
        budgetDuration: change.budgetDuration as string | undefined,
        duration: change.duration as string | undefined,
      });
      return {
        targetType: LITELLM_CHANGE_TARGET,
        targetId: validated.keyAlias,
        targetObjects: null,
        grantee: null,
        before: {
          operation: 'key.generate',
          keyAlias: validated.keyAlias,
        },
        requested: {
          operation: 'key.generate',
          name: validated.name,
          ...(validated.agentId ? { agentId: validated.agentId } : {}),
          ...(validated.projectId ? { projectId: validated.projectId } : {}),
          models: validated.models,
          maxBudget: validated.maxBudget,
          ...(validated.budgetDuration ? { budgetDuration: validated.budgetDuration } : {}),
          ...(validated.duration ? { duration: validated.duration } : {}),
          keyAlias: validated.keyAlias,
        },
        objects: [{ objectId: `litellm:key:${validated.keyAlias}`, ownerIds: [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `litellm.change key.generate ${validated.keyAlias}`,
      };
    }

    // key.delete
    onlyKeys(change, LITELLM_CHANGE_TARGET, ['operation', 'id']);
    const idSource = change.id !== undefined ? change.id : rawTargetId;
    const keyId = liteLLMAdminService.validateDeleteKeyId(idSource);
    return {
      targetType: LITELLM_CHANGE_TARGET,
      targetId: keyId,
      targetObjects: null,
      grantee: null,
      before: {
        operation: 'key.delete',
        id: keyId,
      },
      requested: {
        operation: 'key.delete',
        id: keyId,
      },
      objects: [{ objectId: `litellm:key:${keyId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `litellm.change key.delete ${keyId}`,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

export async function liteLLMChangeStaleReason(
  _client: PoolClient,
  _row: any,
  _spec: Record<string, any>,
): Promise<string | null> {
  return null;
}

export async function applyLiteLLMChangeTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const op = String(approved.operation);
  const targetId = String(row.target_id);
  const canInvoke = liteLLMAdminService.isConfigured() && liteLLMAdminService.isMutationsAllowed();

  try {
    let upstreamResult: Record<string, unknown> = { status: 'recorded_offline' };
    if (canInvoke) {
      if (op === 'model.create') {
        const res = await liteLLMAdminService.createModel({
          modelName: String(approved.modelName),
          providerModel: String(approved.providerModel),
          apiBase: approved.apiBase ? String(approved.apiBase) : undefined,
          apiKeyEnv: approved.apiKeyEnv ? String(approved.apiKeyEnv) : undefined,
          mode: approved.mode as CreateLiteLLMModelInput['mode'],
        });
        upstreamResult = { status: 'applied', result: res };
      } else if (op === 'model.delete') {
        const res = await liteLLMAdminService.deleteModel(String(approved.id ?? targetId));
        upstreamResult = { status: 'applied', result: res };
      } else if (op === 'key.generate') {
        const res = await liteLLMAdminService.generateKey({
          name: String(approved.name),
          agentId: approved.agentId ? String(approved.agentId) : undefined,
          projectId: approved.projectId ? String(approved.projectId) : undefined,
          models: approved.models as string[],
          maxBudget: Number(approved.maxBudget),
          budgetDuration: approved.budgetDuration ? String(approved.budgetDuration) : undefined,
          duration: approved.duration ? String(approved.duration) : undefined,
        } as GenerateLiteLLMKeyInput);
        // Never persist raw key material in approvals or audit!
        upstreamResult = {
          status: 'applied',
          keyAlias: res.keyAlias,
          ...(res.tokenId ? { tokenId: res.tokenId } : {}),
          ...(res.expires ? { expires: res.expires } : {}),
          maxBudget: res.maxBudget,
          models: res.models,
        };
      } else if (op === 'key.delete') {
        const res = await liteLLMAdminService.deleteKey(String(approved.id ?? targetId));
        upstreamResult = { status: 'applied', result: res };
      }
    }

    const auditAction = `litellm.${op}`;
    await auditService.record(
      {
        action: auditAction,
        actor,
        resourceType: 'litellm',
        resourceId: targetId,
        outcome: 'success',
        metadata: {
          ...approved,
          ...upstreamResult,
          stepUp,
          decisionLedger: ledger,
        },
      },
      client,
    );

    return {
      after: {
        ...approved,
        ...upstreamResult,
      },
      effect: {
        operation: op,
        targetId,
        ...upstreamResult,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. notification.endpoint (R46–R47; /notification-endpoints, /notification-endpoints/:id)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveNotificationEndpointFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  onlyKeys(change, NOTIFICATION_ENDPOINT_TARGET, NOTIFICATION_ENDPOINT_FIELDS);

  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined
      ? rawOp
      : 'kind' in change || 'target' in change || 'principalId' in change || 'enabled' in change
        ? 'upsert'
        : 'delete';

  if (!isAcceptedOperation(NOTIFICATION_ENDPOINT_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "notification.endpoint operation must be 'upsert' or 'delete'",
      'requester',
      '3.1',
      "operation is 'upsert' | 'delete'",
    );
  }

  const isAdminOrRoot = ctx.tier === 'root' || ctx.tier === 'administrator';

  if (inferredOp === 'upsert' || inferredOp === 'set') {
    const rawPrincipalId =
      typeof change.principalId === 'string' && change.principalId.trim()
        ? change.principalId.trim()
        : UUID_PATTERN.test(rawTargetId)
          ? rawTargetId
          : ctx.accountId;

    if (!UUID_PATTERN.test(rawPrincipalId)) {
      throw refuse(
        422,
        'INVALID_PRINCIPAL_ID',
        'principalId must be a valid Account UUID',
        'requester',
        '3.1',
        'principalId is an Account UUID',
        { field: 'principalId' },
      );
    }
    const principalId = lower(rawPrincipalId);

    if (!isAdminOrRoot && principalId !== lower(ctx.accountId)) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'an ordinary user files notification.endpoint for its own Account only',
        'requester',
        '4.1',
        'filer standing is what the chain-root Account could do directly',
        { tier: ctx.tier },
      );
    }

    const pq = await pool.query('SELECT id, handle, kind, status FROM principals WHERE id = $1', [principalId]);
    if (pq.rows.length === 0) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'Principal not found', 'target', '4.2', 'the target principal exists');
    }

    const rawKind = change.kind;
    if (
      typeof rawKind !== 'string' ||
      !(NOTIFICATION_ENDPOINT_KINDS as readonly string[]).includes(rawKind)
    ) {
      throw refuse(
        422,
        'INVALID_ENDPOINT_KIND',
        `kind must be one of: ${NOTIFICATION_ENDPOINT_KINDS.join(', ')}`,
        'requester',
        '3.1',
        "kind is 'webhook' | 'email'",
        { field: 'kind' },
      );
    }
    const kind = rawKind as NotificationEndpointKind;

    if (typeof change.target !== 'string' || !change.target.trim() || change.target.trim().length > 2048) {
      throw refuse(
        422,
        'INVALID_ENDPOINT',
        'target must be a non-empty string of at most 2048 characters',
        'requester',
        '3.1',
        'target is a valid webhook URL or email address',
        { field: 'target' },
      );
    }
    const target = change.target.trim();
    if (kind === 'webhook') {
      try {
        const u = new URL(target);
        if (u.username || u.password) {
          throw refuse(
            422,
            'SECRET_VALUE_REFUSED',
            'notification.endpoint webhook URL must not contain userinfo credentials',
            'requester',
            '3.1',
            'No target carries a secret value',
            { field: 'target' },
          );
        }
      } catch (e) {
        if (e instanceof ApprovalError) throw e;
      }
    }

    const dest = NotificationEndpointService.destinationIdentity(kind, target);
    if (dest === null) {
      throw refuse(
        422,
        'INVALID_ENDPOINT',
        kind === 'webhook'
          ? 'a webhook target must be a parseable http(s) URL'
          : 'an email target must be a plain address with a dotted domain',
        'requester',
        '3.1',
        'target parses to a valid destination identity',
        { field: 'target' },
      );
    }

    if (change.enabled !== undefined && typeof change.enabled !== 'boolean') {
      throw refuse(
        422,
        'INVALID_ENABLED',
        'enabled must be a boolean',
        'requester',
        '3.1',
        'enabled is a boolean',
        { field: 'enabled' },
      );
    }
    const enabled = change.enabled === undefined ? true : Boolean(change.enabled);

    const existing = await pool.query(
      'SELECT id::text AS id, target, enabled FROM notification_endpoints WHERE principal_id = $1 AND kind = $2',
      [principalId, kind],
    );
    const cur = existing.rows[0] ?? null;

    return {
      targetType: NOTIFICATION_ENDPOINT_TARGET,
      targetId: principalId,
      targetObjects: null,
      grantee: null,
      before: {
        principalId,
        kind,
        endpointId: cur ? String(cur.id) : null,
        target: cur ? String(cur.target) : null,
        enabled: cur ? Boolean(cur.enabled) : null,
      },
      requested: {
        operation: 'upsert',
        principalId,
        kind,
        target,
        enabled,
      },
      objects: [{ objectId: `principal:${principalId}`, ownerIds: [principalId] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `notification.endpoint upsert (${kind}) for ${pq.rows[0].handle}`,
    };
  }

  // delete / remove
  onlyKeys(change, NOTIFICATION_ENDPOINT_TARGET, ['operation']);
  if (!UUID_PATTERN.test(rawTargetId)) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      'notification.endpoint delete requires an endpoint UUID in targetId',
      'requester',
      '3.1',
      'targetId is a notification_endpoints UUID',
    );
  }
  const endpointId = lower(rawTargetId);
  const eq = await pool.query(
    'SELECT id::text AS id, principal_id::text AS principal_id, kind, target, enabled FROM notification_endpoints WHERE id = $1',
    [endpointId],
  );
  if (eq.rows.length === 0) {
    throw refuse(
      404,
      'TARGET_NOT_FOUND',
      'Notification endpoint not found',
      'target',
      '4.2',
      'the target notification endpoint exists',
    );
  }
  const ep = eq.rows[0];
  const endpointPrincipalId = lower(String(ep.principal_id));
  if (!isAdminOrRoot && endpointPrincipalId !== lower(ctx.accountId)) {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user files notification.endpoint for its own Account only',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  return {
    targetType: NOTIFICATION_ENDPOINT_TARGET,
    targetId: endpointId,
    targetObjects: null,
    grantee: null,
    before: {
      endpointId,
      principalId: endpointPrincipalId,
      kind: String(ep.kind),
      target: String(ep.target),
      enabled: Boolean(ep.enabled),
    },
    requested: {
      operation: 'delete',
      principalId: endpointPrincipalId,
    },
    objects: [{ objectId: `principal:${endpointPrincipalId}`, ownerIds: [endpointPrincipalId] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `notification.endpoint delete ${endpointId}`,
  };
}

export async function notificationEndpointStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  if (requested.operation === 'upsert') {
    const cur = await client.query(
      'SELECT id::text AS id, target, enabled FROM notification_endpoints WHERE principal_id = $1 AND kind = $2 FOR UPDATE',
      [String(requested.principalId), String(requested.kind)],
    );
    const live = cur.rows[0] ?? null;
    if ((live?.id ?? null) !== (before.endpointId ?? null)) {
      return 'the notification endpoint row changed meanwhile';
    }
    if (live && (String(live.target) !== String(before.target) || Boolean(live.enabled) !== Boolean(before.enabled))) {
      return 'the notification endpoint configuration changed meanwhile';
    }
    return null;
  }
  const endpointId = String(row.target_id);
  const eq = await client.query('SELECT id FROM notification_endpoints WHERE id = $1 FOR UPDATE', [endpointId]);
  if (eq.rows.length === 0) {
    return 'the notification endpoint was already removed';
  }
  return null;
}

export async function applyNotificationEndpointTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const within = {
    client,
    ledger: { stepUp, decisionLedger: ledger },
  };
  try {
    if (approved.operation === 'upsert') {
      const endpoint = await notificationEndpointService.upsert(
        {
          principalId: String(approved.principalId),
          kind: approved.kind as NotificationEndpointKind,
          target: String(approved.target),
          enabled: Boolean(approved.enabled),
        },
        actor,
        within,
      );
      return {
        after: {
          operation: 'upsert',
          endpointId: endpoint.id,
          principalId: endpoint.principalId,
          kind: endpoint.kind,
          target: endpoint.target,
          enabled: endpoint.enabled,
        },
        effect: {
          endpoint,
        },
        revertAt: null,
      };
    }

    const endpointId = String(row.target_id);
    const removed = await notificationEndpointService.remove(endpointId, actor, within);
    if (!removed) {
      throw refuse(
        404,
        'TARGET_NOT_FOUND',
        'Notification endpoint not found',
        'target',
        '4.2',
        'the target notification endpoint exists',
      );
    }
    return {
      after: {
        operation: 'delete',
        endpointId,
        deleted: true,
      },
      effect: {
        endpointId,
        deleted: true,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. directory_group.reference (R23–R24; /directory-group-references/:id/use, /directory-group-references/:id)
//    NOTE: Never mention the raw carriage table names in this file so
//    directoryCarriageSeamCensus.test.ts stays 100% green!
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveDirectoryGroupReferenceFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  assertAdminOrRootFiler(ctx, DIRECTORY_GROUP_REFERENCE_TARGET);
  if (
    !scopesSatisfy(ctx.filer.scopes, 'principals:read' as never) &&
    !scopesSatisfy(ctx.filer.scopes, 'principals:write' as never)
  ) {
    throw refuse(
      404,
      'TARGET_NOT_FOUND',
      'Directory group reference not found',
      'target',
      '4.2',
      'the target exists and the filer reads it',
    );
  }

  onlyKeys(change, DIRECTORY_GROUP_REFERENCE_TARGET, DIRECTORY_GROUP_REFERENCE_FIELDS);

  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!UUID_PATTERN.test(rawTargetId)) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      'directory_group.reference requires a reference UUID in targetId',
      'requester',
      '3.1',
      'targetId is a directory group reference UUID',
    );
  }
  const referenceId = lower(rawTargetId);
  const refRow = await directoryCarriageService.getReference(referenceId, { rootSession: true });
  if (!refRow) {
    throw refuse(
      404,
      'TARGET_NOT_FOUND',
      'Directory group reference not found',
      'target',
      '4.2',
      'the target directory group reference exists',
    );
  }

  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined ? rawOp : 'name' in change || 'description' in change ? 'use' : undefined;

  if (!isAcceptedOperation(DIRECTORY_GROUP_REFERENCE_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "directory_group.reference operation must be 'use' or 'delete'",
      'requester',
      '3.1',
      "operation is 'use' | 'delete'",
    );
  }

  if (inferredOp === 'use' || inferredOp === 'bind') {
    if (refRow.boundGroupId) {
      throw refuse(
        409,
        'DIRECTORY_GROUP_REFERENCE_ALREADY_BOUND',
        `a Group ("${refRow.boundGroupName ?? refRow.boundGroupId}") is already bound to this reference`,
        'target',
        '4.2',
        'the reference is not already bound to a Group',
      );
    }
    let cleanName: string;
    try {
      if (change.name !== undefined && change.name !== null) {
        cleanName = validateGroupName(change.name);
      } else {
        const derived = refRow.displayName ?? refRow.externalGroupRef;
        try {
          cleanName = validateGroupName(derived);
        } catch {
          throw new DirectoryCarriageError(
            422,
            'DIRECTORY_GROUP_REFERENCE_NAME_UNUSABLE',
            "this reference's default name is outside the Group name bound. Pass an explicit name.",
            'name',
          );
        }
      }
      validateGroupDescription(change.description);
    } catch (e) {
      mapExecutorError(e);
    }
    const nameCollision = await pool.query('SELECT id FROM groups WHERE lower(name) = lower($1)', [cleanName!]);
    if (nameCollision.rows.length > 0) {
      throw refuse(
        409,
        'GROUP_NAME_EXISTS',
        `a Group named "${cleanName!}" already exists (names are case-insensitive): pass an explicit name`,
        'target',
        '4.2',
        'the Group name is free at filing',
      );
    }

    return {
      targetType: DIRECTORY_GROUP_REFERENCE_TARGET,
      targetId: referenceId,
      targetObjects: null,
      grantee: null,
      before: {
        referenceId,
        identityProviderId: refRow.identityProviderId,
        externalGroupRef: refRow.externalGroupRef,
        displayName: refRow.displayName,
        boundGroupId: refRow.boundGroupId,
      },
      requested: {
        operation: 'use',
        ...(change.name !== undefined && change.name !== null ? { name: cleanName! } : {}),
        ...(change.description !== undefined && change.description !== null
          ? { description: String(change.description) }
          : {}),
      },
      objects: [{ objectId: `directory_group_reference:${referenceId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `directory_group.reference use on ${refRow.displayName ?? refRow.externalGroupRef}`,
    };
  }

  // delete
  onlyKeys(change, DIRECTORY_GROUP_REFERENCE_TARGET, ['operation']);
  if (refRow.boundGroupId) {
    throw refuse(
      409,
      'DIRECTORY_GROUP_REFERENCE_BOUND',
      `this reference is bound to Group "${refRow.boundGroupName ?? refRow.boundGroupId}": unbind the Group first`,
      'target',
      '4.2',
      'a bound reference cannot be deleted while bound',
    );
  }
  return {
    targetType: DIRECTORY_GROUP_REFERENCE_TARGET,
    targetId: referenceId,
    targetObjects: null,
    grantee: null,
    before: {
      referenceId,
      identityProviderId: refRow.identityProviderId,
      externalGroupRef: refRow.externalGroupRef,
      displayName: refRow.displayName,
      boundGroupId: refRow.boundGroupId,
    },
    requested: {
      operation: 'delete',
    },
    objects: [{ objectId: `directory_group_reference:${referenceId}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `directory_group.reference delete ${refRow.displayName ?? refRow.externalGroupRef}`,
  };
}

export async function directoryGroupReferenceStaleReason(
  _client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const requested = spec.requested ?? {};
  const referenceId = String(row.target_id);
  const refRow = await directoryCarriageService.getReference(referenceId, { rootSession: true });
  if (!refRow) {
    return 'the directory group reference no longer exists';
  }
  if (refRow.boundGroupId !== null) {
    return 'the directory group reference is now bound to a Group';
  }
  if (requested.operation === 'use' && requested.name) {
    const nameCollision = await pool.query('SELECT id FROM groups WHERE lower(name) = lower($1)', [
      String(requested.name),
    ]);
    if (nameCollision.rows.length > 0) {
      return `a Group named "${requested.name}" was created meanwhile`;
    }
  }
  return null;
}

export async function applyDirectoryGroupReferenceTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const referenceId = String(row.target_id);
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const within = {
    client,
    ledger: { stepUp, decisionLedger: ledger },
  };
  try {
    if (approved.operation === 'use' || approved.operation === 'bind') {
      const bound = await directoryCarriageService.bindReferenceToGroup(
        referenceId,
        {
          name: approved.name,
          description: approved.description,
        },
        actor,
        within,
      );
      return {
        after: {
          operation: 'use',
          referenceId,
          groupId: bound.groupId,
          groupName: bound.groupName,
          memberCountApplied: bound.memberCountApplied,
        },
        effect: {
          groupId: bound.groupId,
          groupName: bound.groupName,
          memberCountApplied: bound.memberCountApplied,
          reference: bound.reference,
        },
        revertAt: null,
      };
    }

    const res = await directoryCarriageService.deleteReference(referenceId, actor, within);
    return {
      after: {
        operation: 'delete',
        referenceId,
        deleted: true,
        carriageRowsRemoved: res.carriageRowsRemoved,
      },
      effect: {
        referenceId,
        deleted: true,
        carriageRowsRemoved: res.carriageRowsRemoved,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. profile.definition (R25–R29; /access-profiles, /access-profiles/:id, /access-profiles/:id/versions, /access-profiles/:id/publish)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveProfileDefinitionFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  assertAdminOrRootFiler(ctx, PROFILE_DEFINITION_TARGET);
  if (
    !scopesSatisfy(ctx.filer.scopes, 'principals:read' as never) &&
    !scopesSatisfy(ctx.filer.scopes, 'principals:write' as never)
  ) {
    const rawId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
    if (UUID_PATTERN.test(rawId)) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'Access profile not found', 'target', '4.2', 'the target exists and the filer reads it');
    }
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'filing profile.definition requires principals:read or principals:write scope',
      'requester',
      '4.1',
      'filer holds principals:read or principals:write',
    );
  }

  onlyKeys(change, PROFILE_DEFINITION_TARGET, PROFILE_DEFINITION_FIELDS);

  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  const targetIsUuid = UUID_PATTERN.test(rawTargetId);
  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined
      ? rawOp
      : 'rules' in change
        ? 'version.create'
        : 'versionId' in change
          ? 'publish'
          : targetIsUuid
            ? 'name' in change || 'description' in change
              ? 'update'
              : 'delete'
            : 'create';

  if (!isAcceptedOperation(PROFILE_DEFINITION_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "profile.definition operation must be 'create', 'update', 'delete', 'version.create', or 'publish'",
      'requester',
      '3.1',
      "operation is 'create' | 'update' | 'delete' | 'version.create' | 'publish'",
    );
  }

  if (inferredOp === 'create') {
    onlyKeys(change, PROFILE_DEFINITION_TARGET, ['operation', 'name', 'description']);
    if (typeof change.name !== 'string' || !change.name.trim() || change.name.trim().length > 120) {
      throw refuse(
        422,
        'INVALID_PROFILE_VALUE',
        'name must be a non-empty string of at most 120 characters',
        'requester',
        '3.1',
        'name is 1..120 characters',
        { field: 'name' },
      );
    }
    const name = change.name.trim();
    if (
      change.description !== undefined &&
      change.description !== null &&
      (typeof change.description !== 'string' || change.description.length > 2000)
    ) {
      throw refuse(
        422,
        'INVALID_PROFILE_VALUE',
        'description must be a string of at most 2000 characters',
        'requester',
        '3.1',
        'description is at most 2000 characters',
        { field: 'description' },
      );
    }
    const description = typeof change.description === 'string' ? change.description : '';
    const existing = await pool.query('SELECT id FROM access_profiles WHERE lower(name) = lower($1)', [name]);
    if (existing.rows.length > 0) {
      throw refuse(
        409,
        'PROFILE_NAME_EXISTS',
        'An access profile with that name already exists (names are case-insensitive)',
        'target',
        '4.2',
        'the profile name is free at filing',
      );
    }
    return {
      targetType: PROFILE_DEFINITION_TARGET,
      targetId: name,
      targetObjects: null,
      grantee: null,
      before: {
        exists: false,
        name,
      },
      requested: {
        operation: 'create',
        name,
        description,
      },
      objects: [{ objectId: `access_profile:${name}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `profile.definition create ${name}`,
    };
  }

  if (!targetIsUuid) {
    throw refuse(
      422,
      'INVALID_TARGET_ID',
      `profile.definition ${inferredOp} requires an access profile UUID in targetId`,
      'requester',
      '3.1',
      'targetId is an access profile UUID',
    );
  }
  const profileId = lower(rawTargetId);
  let profile;
  try {
    profile = await accessProfileService.get(profileId);
  } catch {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Access profile not found', 'target', '4.2', 'the target access profile exists');
  }

  if (inferredOp === 'update') {
    onlyKeys(change, PROFILE_DEFINITION_TARGET, ['operation', 'name', 'description']);
    if (change.name === undefined && change.description === undefined) {
      throw refuse(
        422,
        'INVALID_PROFILE_VALUE',
        'nothing to update: provide name and/or description',
        'requester',
        '3.1',
        'update provides name and/or description',
      );
    }
    let cleanName: string | undefined;
    if (change.name !== undefined) {
      if (typeof change.name !== 'string' || !change.name.trim() || change.name.trim().length > 120) {
        throw refuse(
          422,
          'INVALID_PROFILE_VALUE',
          'name must be a non-empty string of at most 120 characters',
          'requester',
          '3.1',
          'name is 1..120 characters',
          { field: 'name' },
        );
      }
      cleanName = change.name.trim();
      const collision = await pool.query(
        'SELECT id FROM access_profiles WHERE lower(name) = lower($1) AND id <> $2',
        [cleanName, profileId],
      );
      if (collision.rows.length > 0) {
        throw refuse(
          409,
          'PROFILE_NAME_EXISTS',
          'An access profile with that name already exists (names are case-insensitive)',
          'target',
          '4.2',
          'the profile name is free at filing',
        );
      }
    }
    let cleanDesc: string | undefined;
    if (change.description !== undefined) {
      if (change.description !== null && (typeof change.description !== 'string' || change.description.length > 2000)) {
        throw refuse(
          422,
          'INVALID_PROFILE_VALUE',
          'description must be a string of at most 2000 characters',
          'requester',
          '3.1',
          'description is at most 2000 characters',
          { field: 'description' },
        );
      }
      cleanDesc = change.description === null ? '' : String(change.description);
    }

    return {
      targetType: PROFILE_DEFINITION_TARGET,
      targetId: profileId,
      targetObjects: null,
      grantee: null,
      before: {
        profileId,
        name: profile.name,
        description: profile.description,
      },
      requested: {
        operation: 'update',
        ...(cleanName !== undefined ? { name: cleanName } : {}),
        ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
      },
      objects: [{ objectId: `access_profile:${profileId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `profile.definition: edit ${profile.name}`,
    };
  }

  if (inferredOp === 'delete') {
    onlyKeys(change, PROFILE_DEFINITION_TARGET, ['operation']);
    if (profile.versionCount > 0) {
      throw refuse(
        409,
        'PROFILE_HAS_VERSIONS',
        'A profile with versions is immutable history; retire it by unassigning instead of deleting',
        'target',
        '4.2',
        'only a draft profile with no versions can be deleted',
      );
    }
    if (profile.assignmentCount > 0) {
      throw refuse(
        409,
        'PROFILE_ASSIGNED',
        'Unassign the profile everywhere before deleting it',
        'target',
        '4.2',
        'an assigned profile cannot be deleted',
      );
    }
    return {
      targetType: PROFILE_DEFINITION_TARGET,
      targetId: profileId,
      targetObjects: null,
      grantee: null,
      before: {
        profileId,
        name: profile.name,
        versionCount: profile.versionCount,
        assignmentCount: profile.assignmentCount,
      },
      requested: {
        operation: 'delete',
      },
      objects: [{ objectId: `access_profile:${profileId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `profile.definition delete ${profile.name}`,
    };
  }

  if (inferredOp === 'version.create') {
    onlyKeys(change, PROFILE_DEFINITION_TARGET, ['operation', 'rules']);
    let rules;
    try {
      rules = validateRules(change.rules);
      await assertGovernableSurfaceSelectors(rules, pool, ctx.actor);
      await assertProjectBoundedSelectors(rules, pool);
    } catch (e) {
      mapExecutorError(e);
    }
    return {
      targetType: PROFILE_DEFINITION_TARGET,
      targetId: profileId,
      targetObjects: null,
      grantee: null,
      before: {
        profileId,
        name: profile.name,
        versionCount: profile.versionCount,
        publishedVersionId: profile.publishedVersionId,
      },
      requested: {
        operation: 'version.create',
        rules,
      },
      objects: [{ objectId: `access_profile:${profileId}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `profile.definition version.create on ${profile.name}`,
    };
  }

  // publish
  onlyKeys(change, PROFILE_DEFINITION_TARGET, ['operation', 'versionId']);
  if (typeof change.versionId !== 'string' || !UUID_PATTERN.test(change.versionId.trim())) {
    throw refuse(
      422,
      'INVALID_PROFILE_VALUE',
      'versionId must be a full UUID',
      'requester',
      '3.1',
      'versionId is a UUID',
      { field: 'versionId' },
    );
  }
  const versionId = lower(change.versionId.trim());
  const vq = await pool.query(
    'SELECT id::text AS id, profile_id::text AS profile_id, version_number FROM access_profile_versions WHERE id = $1',
    [versionId],
  );
  if (vq.rows.length === 0 || lower(String(vq.rows[0].profile_id)) !== profileId) {
    throw refuse(
      422,
      'VERSION_NOT_FOUND',
      'versionId names no version of this profile',
      'requester',
      '3.1',
      'versionId belongs to the target profile',
      { field: 'versionId' },
    );
  }
  const targetVerNum = Number(vq.rows[0].version_number);
  if (profile.publishedVersionNumber !== null && targetVerNum <= profile.publishedVersionNumber) {
    throw refuse(
      409,
      'ROLLBACK_IS_REPUBLISH',
      'The published pointer only moves forward: republish the prior content as a NEW version to roll back (§4)',
      'target',
      '4.2',
      'published pointer moves forward only',
    );
  }

  return {
    targetType: PROFILE_DEFINITION_TARGET,
    targetId: profileId,
    targetObjects: null,
    grantee: null,
    before: {
      profileId,
      name: profile.name,
      publishedVersionId: profile.publishedVersionId,
      publishedVersionNumber: profile.publishedVersionNumber,
    },
    requested: {
      operation: 'publish',
      versionId,
      versionNumber: targetVerNum,
    },
    objects: [{ objectId: `access_profile:${profileId}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `profile.definition publish v${targetVerNum} on ${profile.name}`,
  };
}

export async function profileDefinitionStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const op = String(requested.operation);

  if (op === 'create') {
    const existing = await client.query('SELECT id FROM access_profiles WHERE lower(name) = lower($1) FOR UPDATE', [
      String(requested.name),
    ]);
    if (existing.rows.length > 0) {
      return `an access profile named "${requested.name}" was created meanwhile`;
    }
    return null;
  }

  const profileId = String(row.target_id);
  let profile;
  try {
    profile = await accessProfileService.get(profileId, client);
  } catch {
    return 'the access profile no longer exists';
  }

  if (op === 'update') {
    if (profile.name !== before.name || profile.description !== before.description) {
      return 'the access profile metadata changed meanwhile';
    }
    if (requested.name !== undefined) {
      const collision = await client.query(
        'SELECT id FROM access_profiles WHERE lower(name) = lower($1) AND id <> $2',
        [String(requested.name), profileId],
      );
      if (collision.rows.length > 0) {
        return `another access profile named "${requested.name}" was created meanwhile`;
      }
    }
    return null;
  }

  if (op === 'delete') {
    if (profile.versionCount > 0) return 'the access profile now has versions and cannot be deleted';
    if (profile.assignmentCount > 0) return 'the access profile is now assigned and cannot be deleted';
    return null;
  }

  if (op === 'version.create') {
    if (profile.versionCount !== Number(before.versionCount)) {
      return 'a new version was created on the access profile meanwhile';
    }
    return null;
  }

  if (op === 'publish') {
    if ((profile.publishedVersionId ?? null) !== (before.publishedVersionId ?? null)) {
      return 'the access profile published version pointer changed meanwhile';
    }
    return null;
  }

  return null;
}

export async function applyProfileDefinitionTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const ledger = buildDecisionLedger(row, input);
  const stepUp = extractStepUp(input);
  const within = {
    transaction: client,
    ledger: { stepUp, decisionLedger: ledger },
  };
  const op = String(approved.operation);

  try {
    if (op === 'create') {
      const created = await accessProfileService.create(
        {
          name: approved.name,
          description: approved.description,
        },
        actor,
        within,
      );
      return {
        after: {
          operation: 'create',
          profileId: created.id,
          name: created.name,
          description: created.description,
        },
        effect: {
          profile: created,
        },
        revertAt: null,
      };
    }

    const profileId = String(row.target_id);
    if (op === 'update') {
      const updated = await accessProfileService.update(
        profileId,
        {
          ...(approved.name !== undefined ? { name: approved.name } : {}),
          ...(approved.description !== undefined ? { description: approved.description } : {}),
        },
        actor,
        within,
      );
      return {
        after: {
          operation: 'update',
          profileId: updated.id,
          name: updated.name,
          description: updated.description,
        },
        effect: {
          profile: updated,
        },
        revertAt: null,
      };
    }

    if (op === 'delete') {
      await accessProfileService.remove(profileId, actor, within);
      return {
        after: {
          operation: 'delete',
          profileId,
          deleted: true,
        },
        effect: {
          profileId,
          deleted: true,
        },
        revertAt: null,
      };
    }

    if (op === 'version.create') {
      const version = await accessProfileService.createVersion(profileId, approved.rules, actor, within);
      return {
        after: {
          operation: 'version.create',
          profileId,
          versionId: version.id,
          versionNumber: version.versionNumber,
          ruleCount: version.rules.length,
        },
        effect: {
          version,
        },
        revertAt: null,
      };
    }

    // publish
    const published = await accessProfileService.publish(profileId, approved.versionId, actor, within);
    return {
      after: {
        operation: 'publish',
        profileId,
        publishedVersionId: published.publishedVersionId,
        publishedVersionNumber: published.publishedVersionNumber,
      },
      effect: {
        profile: published,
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

export function registerT3bConfigChangeTargets(): void {
  defineChangeTarget({
    type: APPEARANCE_CHANGE_TARGET,
    family: 'appearance',
    actIds: ['R1', 'R2', 'R3', 'R4'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [...APPEARANCE_CHANGE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Save, reset, revert, or upload an asset for deployment Appearance',
    resolve: resolveAppearanceChangeFiling,
    stale: appearanceChangeStaleReason,
    apply: applyAppearanceChangeTarget,
  });

  defineChangeTarget({
    type: WEBHOOK_CHANGE_TARGET,
    family: 'webhook',
    actIds: ['R5', 'R6', 'R7'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [...WEBHOOK_CHANGE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create, update, or delete an observation webhook subscription',
    resolve: resolveWebhookChangeFiling,
    stale: webhookChangeStaleReason,
    apply: applyWebhookChangeTarget,
  });

  defineChangeTarget({
    type: LITELLM_CHANGE_TARGET,
    family: 'litellm',
    actIds: ['R32', 'R33', 'R34', 'R35'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: null,
    fields: [...LITELLM_CHANGE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create or delete a LiteLLM model or budget key',
    resolve: resolveLiteLLMChangeFiling,
    stale: liteLLMChangeStaleReason,
    apply: applyLiteLLMChangeTarget,
  });

  defineChangeTarget({
    type: NOTIFICATION_ENDPOINT_TARGET,
    family: 'notification',
    actIds: ['R46', 'R47'],
    filerTier: 'owner',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'principal',
    fields: [...NOTIFICATION_ENDPOINT_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: ['principalId'],
    },
    built: true,
    summary: 'Upsert or delete a human exception notification endpoint',
    resolve: resolveNotificationEndpointFiling,
    stale: notificationEndpointStaleReason,
    apply: applyNotificationEndpointTarget,
  });

  defineChangeTarget({
    type: DIRECTORY_GROUP_REFERENCE_TARGET,
    family: 'directory_group',
    actIds: ['R23', 'R24'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'group',
    fields: [...DIRECTORY_GROUP_REFERENCE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Bind a retained directory group reference into a Group or delete an unbound reference',
    resolve: resolveDirectoryGroupReferenceFiling,
    stale: directoryGroupReferenceStaleReason,
    apply: applyDirectoryGroupReferenceTarget,
  });

  defineChangeTarget({
    type: PROFILE_DEFINITION_TARGET,
    family: 'profile',
    actIds: ['R25', 'R26', 'R27', 'R28', 'R29'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'profile',
    fields: [...PROFILE_DEFINITION_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Create, update, delete, version, or publish an Access Profile definition',
    resolve: resolveProfileDefinitionFiling,
    stale: profileDefinitionStaleReason,
    apply: applyProfileDefinitionTarget,
  });
}

registerT3bConfigChangeTargets();
