/**
 * RestChangeTargets.ts — Tranche 3c (F2-MAIN T3c, owner ruling E721, section 7 row T3c)
 * change targets for the remaining four fileable human acts:
 *   1. `task.stream_redact`         (T7; `POST /tasks/:id/stream/:entryId/redact`)
 *   2. `task.native_quarantine`     (T8, T9; `POST /tasks/:id/native-executions/quarantine` and `/dry-run`)
 *   3. `project.create_group_owned` (PJ6; `POST /projects` with Group owner)
 *   4. `group.home_pointer`         (R17; `DELETE /groups/:id/home-pointers`)
 */

import crypto, { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR } from '../utils/administratorSession';
import { changeDecidersRule, defineChangeTarget } from '../utils/changeTargets';
import { scopesForRole } from '../utils/identityScopes';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { taskElementService, TaskElementError, type TaskElementActor } from './TaskElementService';
import { nativeExecutionService } from './NativeExecutionService';
import { validateLegacyNativeImport } from './LegacyNativeImport';
import { reviewDigest } from '../utils/nativeReview';
import { projectOwnershipService } from './ProjectOwnershipService';
import type { CreateProjectInput, CreationActor } from './ProjectService';
import { GroupOwnershipTransferError } from './GroupOwnershipTransfer';
import { auditChainFor } from '../utils/auditChain';
import { ResourceContractError } from './ProjectResourceService';
import { LifecyclePolicyDeniedError } from './LifecyclePolicyService';
import { homeGroupService, HomeGroupError } from './HomeGroupService';
import { groupStewardService } from './GroupStewardService';
import { RequestFaultError } from '../utils/httpErrors';
import type { TaskActor } from './TaskHistoryService';
import { isAcceptedOperation } from '../utils/changeTargetOperations';

export const TASK_STREAM_REDACT_TARGET = 'task.stream_redact' as const;
export const TASK_NATIVE_QUARANTINE_TARGET = 'task.native_quarantine' as const;
export const PROJECT_CREATE_GROUP_OWNED_TARGET = 'project.create_group_owned' as const;
export const GROUP_HOME_POINTER_TARGET = 'group.home_pointer' as const;

export const TASK_STREAM_REDACT_FIELDS = [
  'entryId',
  'mode',
  'reason',
  'target',
  'dryRun',
] as const;

export const TASK_NATIVE_QUARANTINE_MANIFEST_KEYS = [
  'schemaVersion',
  'deploymentId',
  'storeId',
  'snapshotSha256',
  'taskId',
  'legacyReservation',
  'bindRows',
  'consumeRows',
  'jobs',
  'outbox',
  'artifacts',
] as const;

export const TASK_NATIVE_QUARANTINE_FIELDS = [
  ...TASK_NATIVE_QUARANTINE_MANIFEST_KEYS,
  'manifest',
  'dryRun',
  'operation',
] as const;

export const PROJECT_CREATE_GROUP_OWNED_FIELDS = [
  'name',
  'description',
  'goal',
  'status',
  'is_hidden',
  'ownerPrincipalId',
  'projectId',
] as const;

export const GROUP_HOME_POINTER_FIELDS = [
  'operation',
  'action',
] as const;

/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const TASK_NATIVE_QUARANTINE_OPERATIONS = ['import', 'dry_run', 'dry-run'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const GROUP_HOME_POINTER_OPERATIONS = ['clear'] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function lower(value: string): string {
  return value.toLowerCase();
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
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
    deciderStanding: input.deciderStanding,
    stepUp: input.stepUp,
    evidence: input.evidence,
  };
}

function mapExecutorError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof TaskElementError) {
    throw refuse(
      e.status,
      e.code,
      e.message,
      'target',
      '7.1',
      e.message,
      e.field ? { field: e.field } : {},
    );
  }
  if (e instanceof GroupOwnershipTransferError) {
    throw refuse(
      e.status,
      e.code,
      e.message,
      'target',
      '7.1',
      e.message,
      e.field ? { field: e.field } : {},
    );
  }
  if (e instanceof ResourceContractError) {
    throw refuse(
      e.status,
      e.code,
      e.message,
      'target',
      '7.1',
      e.message,
      e.field ? { field: e.field } : {},
    );
  }
  if (e instanceof LifecyclePolicyDeniedError) {
    throw refuse(403, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e instanceof HomeGroupError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e instanceof RequestFaultError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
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
// 1. task.stream_redact (T7: POST /tasks/:id/stream/:entryId/redact)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveTaskStreamRedactFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const taskId = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absentTask = () =>
    refuse(404, 'TARGET_NOT_FOUND', 'the task resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!taskId || !(await authorizationRepository.authorizedIds(ctx.filer, 'task', [taskId], 'read')).has(taskId)) {
    throw absentTask();
  }
  const taskRow = (await pool.query('SELECT id, title, status, project_id FROM tasks WHERE id = $1', [taskId])).rows[0];
  if (!taskRow) throw absentTask();

  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to ask for a task.stream_redact change',
      'requester',
      '4.1',
      'task.stream_redact is filed by root or an administrator',
      { tier: ctx.tier },
    );
  }

  onlyKeys(change, TASK_STREAM_REDACT_TARGET, TASK_STREAM_REDACT_FIELDS);

  const entryId = typeof change.entryId === 'string' && UUID_PATTERN.test(change.entryId) ? lower(change.entryId) : null;
  if (!entryId) {
    throw refuse(
      422,
      'INVALID_STREAM_ENTRY',
      'entryId must be a valid UUID',
      'requester',
      '3.7',
      'task.stream_redact names a stream entry UUID',
      { field: 'entryId' },
    );
  }

  const mode = change.mode;
  if (mode !== 'span' && mode !== 'tombstone' && mode !== 'author-erasure') {
    throw refuse(
      422,
      'INVALID_REDACTION_MODE',
      "mode must be 'span', 'tombstone', or 'author-erasure'",
      'requester',
      '3.7',
      "mode is 'span', 'tombstone', or 'author-erasure'",
      { field: 'mode' },
    );
  }

  const reason = change.reason;
  if (reason !== 'secret-hygiene' && reason !== 'personal-data' && reason !== 'owner-order') {
    throw refuse(
      422,
      'INVALID_REDACTION_REASON',
      "reason must be 'secret-hygiene', 'personal-data', or 'owner-order'",
      'requester',
      '3.7',
      "reason is 'secret-hygiene', 'personal-data', or 'owner-order'",
      { field: 'reason' },
    );
  }

  const target = change.target;
  if (mode === 'span' && (typeof target !== 'string' || target.length === 0)) {
    throw refuse(
      422,
      'REDACTION_TARGET_REQUIRED',
      'span redaction requires a non-empty target string',
      'requester',
      '3.7',
      'span redaction names the target substring',
      { field: 'target' },
    );
  }

  if (change.dryRun !== undefined && typeof change.dryRun !== 'boolean') {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'dryRun must be a boolean when supplied',
      'requester',
      '3.7',
      'dryRun is a boolean',
      { field: 'dryRun' },
    );
  }

  const entryRow = (
    await pool.query('SELECT * FROM task_stream_entries WHERE id = $1 AND task_id = $2', [entryId, taskId])
  ).rows[0];
  if (!entryRow) {
    throw refuse(
      404,
      'STREAM_ENTRY_NOT_FOUND',
      'Task stream entry not found',
      'target',
      '3.7',
      'entryId names an existing stream entry on the Task',
    );
  }
  if (entryRow.redacted_at) {
    throw refuse(
      409,
      'ALREADY_REDACTED',
      'Task stream entry is already redacted',
      'target',
      '3.7',
      'the stream entry is not yet redacted',
    );
  }
  if (mode === 'span' && !String(entryRow.content ?? '').includes(target as string)) {
    throw refuse(
      422,
      'REDACTION_TARGET_NOT_FOUND',
      'target does not occur in the stream entry',
      'target',
      '3.7',
      'the target span occurs in the stream entry',
      { field: 'target' },
    );
  }

  const located = await service.locateObjects(pool, [{ type: 'task', id: taskId }]);
  const dryRun = Boolean(change.dryRun);

  return {
    targetType: TASK_STREAM_REDACT_TARGET,
    targetId: taskId,
    targetObjects: null,
    grantee: null,
    before: {
      taskId,
      entryId,
      redactedAt: entryRow.redacted_at ?? null,
      contentSha256: sha256(String(entryRow.content ?? '')),
      authorPrincipalId: entryRow.author_principal_id ? lower(String(entryRow.author_principal_id)) : null,
      authorHandle: String(entryRow.author_handle ?? ''),
      authorRole: entryRow.author_role ? String(entryRow.author_role) : null,
    },
    requested: {
      entryId,
      mode,
      reason,
      ...(mode === 'span' ? { target: String(target) } : {}),
      ...(change.dryRun !== undefined ? { dryRun } : {}),
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `task.stream_redact (${mode}) on ${taskId}/${entryId}`,
  };
}

export async function taskStreamRedactStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const taskId = lower(String(row.target_id));
  const entryId = String(requested.entryId ?? before.entryId ?? '');
  const taskRow = (await client.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!taskRow) return 'the Task no longer exists';
  const entryRow = (
    await client.query('SELECT * FROM task_stream_entries WHERE id = $1 AND task_id = $2 FOR UPDATE', [entryId, taskId])
  ).rows[0];
  if (!entryRow) return 'the Task stream entry no longer exists';
  if (entryRow.redacted_at) return 'the Task stream entry is already redacted';
  if (before.contentSha256 && sha256(String(entryRow.content ?? '')) !== String(before.contentSha256)) {
    return 'the Task stream entry content changed';
  }
  return null;
}

export async function applyTaskStreamRedactTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  if (input.deciderStanding !== 'root') {
    throw refuse(
      403,
      APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR,
      'a task.stream_redact change is decided by a root session only',
      'decider',
      '5.1',
      changeDecidersRule(TASK_STREAM_REDACT_TARGET),
    );
  }
  const taskId = lower(String(row.target_id));
  const entryId = lower(String(approved.entryId));
  const ledger = buildDecisionLedger(row, input);
  const elementActor: TaskElementActor = {
    principalId: String(input.deciderPrincipalId),
    handle: actor.handle ?? 'root',
    sessionId: input.deciderRequest?.sessionId ?? undefined,
    credentialId: actor.credentialId ?? null,
    root: true,
    authorization: input.deciderRequest?.authorization ?? {
      authenticated: true,
      principalId: String(input.deciderPrincipalId),
      handle: actor.handle ?? 'root',
      role: 'admin',
      scopes: ['root'],
    },
  };
  try {
    const updated = await taskElementService.redactWithClient(
      client,
      taskId,
      entryId,
      {
        mode: approved.mode,
        reason: approved.reason,
        ...(approved.target !== undefined ? { target: String(approved.target) } : {}),
        ...(approved.dryRun !== undefined ? { dryRun: Boolean(approved.dryRun) } : {}),
      },
      elementActor,
      { decisionLedger: ledger, auditActor: actor },
    );
    if (approved.dryRun) {
      return {
        after: {
          taskId,
          entryId,
          dryRun: true,
          valid: true,
        },
        effect: {
          taskId,
          entryId,
          mode: approved.mode,
          reason: approved.reason,
          dryRun: true,
        },
        revertAt: null,
      };
    }
    return {
      after: {
        taskId,
        entryId,
        redactedAt: updated?.redacted_at ? new Date(updated.redacted_at).toISOString() : new Date().toISOString(),
        redactionMode: updated?.redaction_mode ?? approved.mode,
        redactionReason: updated?.redaction_reason ?? approved.reason,
        authorPrincipalId: updated?.author_principal_id ? lower(String(updated.author_principal_id)) : null,
        authorHandle: String(updated?.author_handle ?? ''),
      },
      effect: {
        taskId,
        entryId,
        mode: approved.mode,
        reason: approved.reason,
        redacted: true,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. task.native_quarantine (T8, T9: POST /tasks/:id/native-executions/quarantine[/dry-run])
// ═══════════════════════════════════════════════════════════════════════════

function extractQuarantineManifestAndDryRun(change: Record<string, unknown>): {
  manifest: Record<string, unknown>;
  dryRun: boolean;
} {
  onlyKeys(change, TASK_NATIVE_QUARANTINE_TARGET, TASK_NATIVE_QUARANTINE_FIELDS);
  if (change.dryRun !== undefined && typeof change.dryRun !== 'boolean') {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'dryRun must be a boolean when supplied',
      'requester',
      '3.7',
      'dryRun is a boolean',
      { field: 'dryRun' },
    );
  }
  if (change.operation !== undefined && !isAcceptedOperation(TASK_NATIVE_QUARANTINE_OPERATIONS, change.operation)) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "operation must be 'import' or 'dry_run' when supplied",
      'requester',
      '3.7',
      "operation is 'import' or 'dry_run'",
      { field: 'operation' },
    );
  }
  const dryRun =
    change.dryRun === true || change.operation === 'dry_run' || change.operation === 'dry-run';

  let manifestCandidate: Record<string, unknown>;
  if (change.manifest && typeof change.manifest === 'object' && !Array.isArray(change.manifest)) {
    manifestCandidate = { ...(change.manifest as Record<string, unknown>) };
  } else {
    manifestCandidate = {};
    for (const key of TASK_NATIVE_QUARANTINE_MANIFEST_KEYS) {
      if (change[key] !== undefined) {
        manifestCandidate[key] = change[key];
      }
    }
  }
  return { manifest: manifestCandidate, dryRun };
}

export async function resolveTaskNativeQuarantineFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const taskId = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absentTask = () =>
    refuse(404, 'TARGET_NOT_FOUND', 'the task resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!taskId || !(await authorizationRepository.authorizedIds(ctx.filer, 'task', [taskId], 'read')).has(taskId)) {
    throw absentTask();
  }
  const taskRow = (await pool.query('SELECT id, title, status, project_id FROM tasks WHERE id = $1', [taskId])).rows[0];
  if (!taskRow) throw absentTask();

  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to ask for a task.native_quarantine change',
      'requester',
      '4.1',
      'task.native_quarantine is filed by root or an administrator',
      { tier: ctx.tier },
    );
  }

  const { manifest, dryRun } = extractQuarantineManifestAndDryRun(change);
  try {
    validateLegacyNativeImport(manifest);
  } catch (e) {
    if (e instanceof RequestFaultError) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', e.message, 'requester', '3.7', e.message);
    }
    throw e;
  }

  const deploymentId = process.env.RELAYHALL_DEPLOYMENT_ID;
  if (!deploymentId || !UUID_PATTERN.test(deploymentId)) {
    throw refuse(
      409,
      'DEPLOYMENT_UNBOUND',
      'Versioned coordination deployment identity is unbound',
      'target',
      '3.7',
      'RELAYHALL_DEPLOYMENT_ID is bound',
    );
  }
  if (lower(String(manifest.deploymentId)) !== lower(deploymentId) || lower(String(manifest.taskId)) !== taskId) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      'Exact deployment and Task required',
      'requester',
      '3.7',
      'manifest deploymentId and taskId match the deployment and target Task',
    );
  }

  const manifestSha256 = reviewDigest(manifest);
  const prior = (
    await pool.query(
      'SELECT id, manifest_digest FROM task_native_import_quarantine WHERE deployment_id = $1 AND store_id = $2 AND task_id = $3',
      [manifest.deploymentId, manifest.storeId, taskId],
    )
  ).rows[0];
  if (prior && String(prior.manifest_digest) !== manifestSha256) {
    throw refuse(
      409,
      'QUARANTINE_SNAPSHOT_CONFLICT',
      'Quarantine snapshot differs',
      'target',
      '3.7',
      'quarantine snapshot matches any existing imported snapshot for (deploymentId, storeId, taskId)',
    );
  }

  const located = await service.locateObjects(pool, [{ type: 'task', id: taskId }]);
  return {
    targetType: TASK_NATIVE_QUARANTINE_TARGET,
    targetId: taskId,
    targetObjects: null,
    grantee: null,
    before: {
      taskId,
      storeId: lower(String(manifest.storeId)),
      existingQuarantineId: prior ? String(prior.id) : null,
      existingManifestSha256: prior ? String(prior.manifest_digest) : null,
    },
    requested: {
      ...manifest,
      dryRun,
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `task.native_quarantine (${dryRun ? 'dry-run' : 'import'}) on ${taskId}`,
  };
}

export async function taskNativeQuarantineStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const taskId = lower(String(row.target_id));
  const taskRow = (await client.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!taskRow) return 'the Task no longer exists';
  const { manifest } = extractQuarantineManifestAndDryRun(requested);
  const manifestSha256 = reviewDigest(manifest);
  const prior = (
    await client.query(
      'SELECT id, manifest_digest FROM task_native_import_quarantine WHERE deployment_id = $1 AND store_id = $2 AND task_id = $3 FOR UPDATE',
      [manifest.deploymentId, manifest.storeId, taskId],
    )
  ).rows[0];
  const priorId = prior ? String(prior.id) : null;
  if (priorId !== (before.existingQuarantineId ?? null)) {
    return 'the Task quarantine state changed';
  }
  if (prior && String(prior.manifest_digest) !== manifestSha256) {
    return 'a conflicting quarantine snapshot was imported';
  }
  return null;
}

export async function applyTaskNativeQuarantineTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const taskId = lower(String(row.target_id));
  const { manifest, dryRun } = extractQuarantineManifestAndDryRun(approved);
  const ledger = buildDecisionLedger(row, input);
  try {
    const result = await nativeExecutionService.quarantineImportWithClient(
      client,
      taskId,
      manifest,
      String(input.deciderPrincipalId),
      dryRun,
      { decisionLedger: ledger, auditActor: actor },
    );
    return {
      after: {
        taskId,
        dryRun,
        quarantineId: (result as any).id ?? null,
        manifestSha256: result.manifestSha256,
        cutoverAuthorized: false,
      },
      effect: {
        taskId,
        dryRun,
        ...result,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. project.create_group_owned (PJ6: POST /projects with Group owner)
// ═══════════════════════════════════════════════════════════════════════════

function validateGroupOwnedProjectInput(change: Record<string, unknown>): {
  createInput: CreateProjectInput;
  ownerGroupId: string;
  explicitProjectId: string | null;
} {
  onlyKeys(change, PROJECT_CREATE_GROUP_OWNED_TARGET, PROJECT_CREATE_GROUP_OWNED_FIELDS);
  if (typeof change.name !== 'string' || change.name.trim().length === 0) {
    throw refuse(
      422,
      'INVALID_PROJECT_VALUE',
      'name must be a non-blank string',
      'requester',
      '3.7',
      'name is a non-blank string of 1..120 characters',
      { field: 'name' },
    );
  }
  if (change.name.trim().length > 120) {
    throw refuse(
      422,
      'INVALID_PROJECT_VALUE',
      'name must be 1..120 characters after trimming',
      'requester',
      '3.7',
      'name is 1..120 characters after trimming',
      { field: 'name' },
    );
  }
  if (change.description !== undefined && change.description !== null) {
    if (typeof change.description !== 'string' || change.description.length > 4000) {
      throw refuse(
        422,
        'INVALID_PROJECT_VALUE',
        'description must be a string of at most 4000 characters',
        'requester',
        '3.7',
        'description is at most 4000 characters',
        { field: 'description' },
      );
    }
  }
  if (change.goal !== undefined && change.goal !== null) {
    if (typeof change.goal !== 'string' || change.goal.length > 8192) {
      throw refuse(
        422,
        'INVALID_PROJECT_VALUE',
        'goal must be a string of at most 8192 characters, or null',
        'requester',
        '3.7',
        'goal is at most 8192 characters',
        { field: 'goal' },
      );
    }
  }
  if (change.is_hidden !== undefined && typeof change.is_hidden !== 'boolean') {
    throw refuse(
      422,
      'INVALID_PROJECT_VALUE',
      'is_hidden must be a boolean',
      'requester',
      '3.7',
      'is_hidden is a boolean',
      { field: 'is_hidden' },
    );
  }
  if (change.status !== undefined && change.status !== 'active') {
    throw refuse(
      422,
      'INVALID_PROJECT_VALUE',
      'status archived is not valid at creation; create the project, then POST /projects/{id}/archive',
      'requester',
      '3.7',
      'status at creation is active',
      { field: 'status' },
    );
  }
  if (typeof change.ownerPrincipalId !== 'string' || !UUID_PATTERN.test(change.ownerPrincipalId)) {
    throw refuse(
      422,
      'INVALID_OWNER',
      'ownerPrincipalId must be a valid Group principal UUID',
      'requester',
      '3.7',
      'ownerPrincipalId names an active Group principal',
      { field: 'ownerPrincipalId' },
    );
  }
  let explicitProjectId: string | null = null;
  if (change.projectId !== undefined && change.projectId !== null) {
    if (typeof change.projectId !== 'string' || !UUID_V4_PATTERN.test(change.projectId)) {
      throw refuse(
        422,
        'INVALID_OWNER',
        'projectId must be a version-4 UUID when supplied',
        'requester',
        '3.7',
        'projectId is a version-4 UUID',
        { field: 'projectId' },
      );
    }
    explicitProjectId = lower(change.projectId);
  }
  return {
    createInput: {
      name: change.name,
      ...(change.description !== undefined ? { description: change.description as string } : {}),
      ...(change.goal !== undefined ? { goal: change.goal as string | null } : {}),
      status: 'active',
      is_hidden: Boolean(change.is_hidden ?? false),
    },
    ownerGroupId: lower(change.ownerPrincipalId),
    explicitProjectId,
  };
}

export async function resolveProjectCreateGroupOwnedFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const { createInput, ownerGroupId, explicitProjectId } = validateGroupOwnedProjectInput(change);

  const rawTargetId = typeof input.targetId === 'string' && input.targetId.trim().length > 0 ? lower(input.targetId.trim()) : null;
  let allocatedProjectId: string;
  if (explicitProjectId) {
    if (rawTargetId && rawTargetId !== 'new' && rawTargetId !== ownerGroupId && rawTargetId !== explicitProjectId) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'targetId must match change.projectId when both are supplied',
        'requester',
        '3.7',
        'targetId matches change.projectId',
      );
    }
    allocatedProjectId = explicitProjectId;
  } else if (rawTargetId && UUID_V4_PATTERN.test(rawTargetId) && rawTargetId !== ownerGroupId) {
    allocatedProjectId = rawTargetId;
  } else {
    allocatedProjectId = crypto.randomUUID().toLowerCase();
  }

  const groupRow = (
    await pool.query(
      `SELECT p.id, p.kind, p.status, g.name AS group_name
         FROM principals p
         LEFT JOIN groups g ON g.id = p.id
        WHERE p.id = $1`,
      [ownerGroupId],
    )
  ).rows[0];
  if (!groupRow) {
    throw refuse(
      422,
      'INVALID_OWNER',
      'The selected Group does not exist',
      'target',
      '3.7',
      'ownerPrincipalId names an active Group principal',
      { field: 'ownerPrincipalId' },
    );
  }
  if (groupRow.kind !== 'group' || !groupRow.group_name) {
    throw refuse(
      422,
      'OWNER_AT_CREATE_GROUP_ONLY',
      'The create form owner selector accepts a Group principal only; a person owner at creation uses the default creator path',
      'target',
      '3.7',
      'ownerPrincipalId at creation is a Group principal',
      { field: 'ownerPrincipalId' },
    );
  }
  if (groupRow.status !== 'active') {
    throw refuse(
      422,
      'INVALID_OWNER',
      'The selected Group is not an active Group principal',
      'target',
      '3.7',
      'ownerPrincipalId names an active Group principal',
      { field: 'ownerPrincipalId' },
    );
  }

  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    const isSteward = await groupStewardService.isLive(pool, ownerGroupId, ctx.accountId, ['owner', 'manager']);
    if (!isSteward) {
      throw refuse(
        403,
        'REQUEST_STANDING_NONE',
        'an ordinary user asks for a project.create_group_owned change only as a live owner or manager of the target Group',
        'requester',
        '4.1',
        'project.create_group_owned is filed by root, an administrator, or a live steward of the target Group',
        { tier: ctx.tier },
      );
    }
  }

  const idConflict = (await pool.query('SELECT id FROM projects WHERE id = $1', [allocatedProjectId])).rows[0];
  if (idConflict) {
    throw refuse(
      409,
      'PROJECT_ID_CONFLICT',
      'A project with that projectId already exists',
      'target',
      '3.7',
      'allocatedProjectId is unused',
      { field: 'projectId' },
    );
  }
  const nameConflict = (
    await pool.query(
      `SELECT id FROM projects WHERE status != 'archived' AND lower(trim(name)) = lower(trim($1))`,
      [createInput.name],
    )
  ).rows[0];
  if (nameConflict) {
    throw refuse(
      409,
      'PROJECT_NAME_CONFLICT',
      'An active project already uses that name',
      'target',
      '3.7',
      'active project names are unique',
      { field: 'name' },
    );
  }

  const located = await service.locateObjects(pool, [{ type: 'group', id: ownerGroupId }]);
  return {
    targetType: PROJECT_CREATE_GROUP_OWNED_TARGET,
    targetId: allocatedProjectId,
    targetObjects: null,
    grantee: null,
    before: {
      projectExists: false,
      projectId: allocatedProjectId,
      ownerPrincipalId: ownerGroupId,
      ownerGroupName: String(groupRow.group_name),
    },
    requested: {
      projectId: allocatedProjectId,
      name: createInput.name,
      ...(createInput.description !== undefined ? { description: createInput.description } : {}),
      ...(createInput.goal !== undefined ? { goal: createInput.goal } : {}),
      status: 'active',
      is_hidden: Boolean(createInput.is_hidden ?? false),
      ownerPrincipalId: ownerGroupId,
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `project.create_group_owned (${createInput.name.trim()}) for group ${ownerGroupId}`,
  };
}

export async function projectCreateGroupOwnedStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const requested = spec.requested ?? {};
  const allocatedProjectId = lower(String(requested.projectId ?? row.target_id));
  const ownerGroupId = lower(String(requested.ownerPrincipalId ?? ''));
  const existingId = (await client.query('SELECT id FROM projects WHERE id = $1', [allocatedProjectId])).rows[0];
  if (existingId) return 'the allocated Project ID already exists';
  if (typeof requested.name === 'string') {
    const existingName = (
      await client.query(
        `SELECT id FROM projects WHERE status != 'archived' AND lower(trim(name)) = lower(trim($1))`,
        [requested.name],
      )
    ).rows[0];
    if (existingName) return 'an active Project already uses that name';
  }
  const groupRow = (
    await client.query(
      `SELECT p.id, p.kind, p.status FROM principals p JOIN groups g ON g.id = p.id WHERE p.id = $1 FOR SHARE`,
      [ownerGroupId],
    )
  ).rows[0];
  if (!groupRow || groupRow.kind !== 'group' || groupRow.status !== 'active') {
    return 'the target owner Group is no longer active';
  }
  return null;
}

export async function applyProjectCreateGroupOwnedTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; afterCommit?: () => void }> {
  const { createInput, ownerGroupId, explicitProjectId } = validateGroupOwnedProjectInput(approved);
  const allocatedProjectId = explicitProjectId ?? lower(String(row.target_id));
  const decisionLedger = buildDecisionLedger(row, input);
  const requesterChain = await auditChainFor(client, String(row.requester_principal_id));
  const ledger: Record<string, unknown> = {
    ...decisionLedger,
    requesterChain,
    decisionLedger,
  };

  const deciderPrincipalRow = (
    await client.query('SELECT id, handle, role FROM principals WHERE id = $1', [input.deciderPrincipalId])
  ).rows[0];
  const deciderRole = resolveActorRole({
    handle: String(deciderPrincipalRow?.handle ?? actor.handle ?? 'decider'),
    principalRole: deciderPrincipalRow?.role ?? (input.deciderStanding === 'root' ? 'admin' : 'operator'),
  });
  const deciderScopes = input.deciderScopes ?? (scopesForRole(deciderRole) as string[]);
  const authorization: AuthorizationActor = input.deciderRequest?.authorization ?? {
    authenticated: true,
    principalId: String(input.deciderPrincipalId),
    handle: String(deciderPrincipalRow?.handle ?? actor.handle ?? 'decider'),
    role: deciderRole,
    scopes: deciderScopes,
  };
  const creator: CreationActor = {
    authorization,
    principalId: String(input.deciderPrincipalId),
    authMethod: (input.deciderRequest?.authMethod ?? actor.authMethod ?? 'session') as any,
    scopes: deciderScopes,
    audit: actor,
  };
  const taskActor: TaskActor = {
    principalId: String(input.deciderPrincipalId),
    handle: String(deciderPrincipalRow?.handle ?? actor.handle ?? 'decider'),
    authMethod: (input.deciderRequest?.authMethod ?? actor.authMethod ?? 'session') as AuditActor['authMethod'],
    credentialId: input.deciderRequest?.credentialId ?? actor.credentialId ?? null,
    sessionId: input.deciderRequest?.sessionId ?? null,
    authorization,
  };
  const transferStanding = {
    authMethod: input.deciderRequest?.authMethod ?? actor.authMethod ?? 'session',
    handle: String(deciderPrincipalRow?.handle ?? actor.handle ?? 'decider'),
    principalId: String(input.deciderPrincipalId),
    principalRole: deciderPrincipalRow?.role ?? deciderRole,
    sessionRole: input.deciderRequest?.sessionRole ?? deciderRole,
    scopes: deciderScopes,
    stepUpToken: '',
    decisionEvidence: input.evidence,
  };

  try {
    const created = await projectOwnershipService.createWithGroupOwnerWithin(
      client,
      createInput,
      allocatedProjectId,
      ownerGroupId,
      creator,
      taskActor,
      {
        authorization,
        authMethod: taskActor.authMethod,
        sessionId: taskActor.sessionId,
        credentialId: taskActor.credentialId,
        audit: actor,
        standing: transferStanding,
      },
      ledger,
    );
    return {
      after: {
        projectExists: true,
        projectId: created.project.id,
        name: created.project.name,
        ownerPrincipalId: created.project.ownerPrincipalId,
        ownerKind: created.project.ownerKind,
        status: created.project.status,
      },
      effect: {
        projectId: created.project.id,
        name: created.project.name,
        ownerPrincipalId: created.project.ownerPrincipalId,
        ownerKind: created.project.ownerKind,
      },
      revertAt: null,
      afterCommit: () => {
        void created.afterCommit();
      },
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. group.home_pointer (R17: DELETE /groups/:id/home-pointers)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolveGroupHomePointerFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const groupId = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absentGroup = () =>
    refuse(404, 'TARGET_NOT_FOUND', 'the group resolves to no row', 'target', '4.2', 'the target Group exists');
  if (!groupId) throw absentGroup();

  const groupRow = (
    await pool.query('SELECT id, name, featured FROM groups WHERE id = $1', [groupId])
  ).rows[0];
  if (!groupRow) throw absentGroup();

  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to ask for a group.home_pointer change',
      'requester',
      '4.1',
      'group.home_pointer is filed by root or an administrator',
      { tier: ctx.tier },
    );
  }

  onlyKeys(change, GROUP_HOME_POINTER_TARGET, GROUP_HOME_POINTER_FIELDS);
  const op = change.operation ?? change.action ?? 'clear';
  if (!isAcceptedOperation(GROUP_HOME_POINTER_OPERATIONS, op)) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a group.home_pointer change admits only operation 'clear'",
      'requester',
      '3.7',
      "group.home_pointer operation is 'clear'",
      { field: 'operation' },
    );
  }

  const pointerCount = await homeGroupService.countPointersTo(groupId, pool);
  const located = await service.locateObjects(pool, [{ type: 'group', id: groupId }]);

  return {
    targetType: GROUP_HOME_POINTER_TARGET,
    targetId: groupId,
    targetObjects: null,
    grantee: null,
    before: {
      groupId,
      groupName: String(groupRow.name),
      pointerCount,
    },
    requested: {
      operation: 'clear',
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `group.home_pointer (clear) on ${groupId}`,
  };
}

export async function groupHomePointerStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const groupId = lower(String(row.target_id));
  const groupRow = (await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [groupId])).rows[0];
  if (!groupRow) return 'the Group no longer exists';
  const currentCount = await homeGroupService.countPointersTo(groupId, client);
  if (Number(before.pointerCount ?? 0) > 0 && currentCount === 0) {
    return 'all home pointers to the Group have already been cleared';
  }
  return null;
}

export async function applyGroupHomePointerTarget(
  client: PoolClient,
  row: any,
  _approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const groupId = lower(String(row.target_id));
  const ledger = buildDecisionLedger(row, input);
  try {
    const result = await homeGroupService.clearPointersToGroupWithClient(client, groupId, actor, {
      decisionLedger: ledger,
    });
    return {
      after: {
        groupId,
        pointerCount: 0,
        cleared: result.cleared,
      },
      effect: {
        groupId,
        cleared: result.cleared,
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

export function registerRestChangeTargets(): void {
  defineChangeTarget({
    type: TASK_STREAM_REDACT_TARGET,
    family: 'task',
    actIds: ['T7'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: 'A root login session signed in to the dashboard, with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: TASK_STREAM_REDACT_FIELDS,
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Redact a Task stream entry',
    resolve: ({ input, change, ctx, service }) =>
      resolveTaskStreamRedactFiling({ input, change, ctx, service }),
    stale: (client, row, spec) => taskStreamRedactStaleReason(client, row, spec),
    apply: (client, row, approved, input, actor) =>
      applyTaskStreamRedactTarget(client, row, approved, input, actor),
  });

  defineChangeTarget({
    type: TASK_NATIVE_QUARANTINE_TARGET,
    family: 'task',
    actIds: ['T8', 'T9'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'task',
    fields: TASK_NATIVE_QUARANTINE_FIELDS,
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Import or dry-run a legacy native-execution quarantine snapshot',
    resolve: ({ input, change, ctx, service }) =>
      resolveTaskNativeQuarantineFiling({ input, change, ctx, service }),
    stale: (client, row, spec) => taskNativeQuarantineStaleReason(client, row, spec),
    apply: (client, row, approved, input, actor) =>
      applyTaskNativeQuarantineTarget(client, row, approved, input, actor),
  });

  defineChangeTarget({
    type: PROJECT_CREATE_GROUP_OWNED_TARGET,
    family: 'project',
    actIds: ['PJ6'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['projects:write'],
      rule: 'Root, or an administrator signed in to the dashboard with projects:write, with step-up.',
    },
    storedSession: true,
    objectType: 'project',
    fields: PROJECT_CREATE_GROUP_OWNED_FIELDS,
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDGroupFields: ['ownerPrincipalId'],
    },
    built: true,
    summary: 'Create a Group-owned Project',
    resolve: ({ input, change, ctx, service }) =>
      resolveProjectCreateGroupOwnedFiling({ input, change, ctx, service }),
    stale: (client, row, spec) => projectCreateGroupOwnedStaleReason(client, row, spec),
    apply: (client, row, approved, input, actor) =>
      applyProjectCreateGroupOwnedTarget(client, row, approved, input, actor),
  });

  defineChangeTarget({
    type: GROUP_HOME_POINTER_TARGET,
    family: 'group',
    actIds: ['R17'],
    filerTier: 'administrator',
    decider: {
      tier: 'root',
      rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
    },
    storedSession: true,
    objectType: 'group',
    fields: GROUP_HOME_POINTER_FIELDS,
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Clear all Account home Group pointers to a Group',
    resolve: ({ input, change, ctx, service }) =>
      resolveGroupHomePointerFiling({ input, change, ctx, service }),
    stale: (client, row, spec) => groupHomePointerStaleReason(client, row, spec),
    apply: (client, row, approved, input, actor) =>
      applyGroupHomePointerTarget(client, row, approved, input, actor),
  });
}

registerRestChangeTargets();
