/**
 * TaskChangeTargets.ts — Tranche 2a (F2-MAIN T2a, owner ruling E721, section 7 row T2a)
 * change targets for Task archive/restore (`task.archive`), Task deletion (`task.delete`),
 * Phase deletion (`phase.delete`), Report deletion (`report.delete`), and Subtask / Task
 * completion under account-control authority (`task.owner_completion`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR } from '../utils/administratorSession';
import { changeDecidersRule, defineChangeTarget } from '../utils/changeTargets';
import { scopesForRole } from '../utils/identityScopes';
import { scopesSatisfy } from '../utils/scopeMap';
import { isValidSubtaskId, SUBTASK_ID_ERROR } from '../utils/taskIds';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { taskManagerDB } from './TaskManagerDB';
import type { TaskActor } from './TaskHistoryService';
import { phaseService } from './PhaseService';
import { reportManager } from './ReportManager';
import { RequestFaultError } from '../utils/httpErrors';
import { LifecyclePolicyDeniedError } from './LifecyclePolicyService';
import { taskReportLinkService } from './TaskReportLinkService';
import { TaskElementError, type TaskElementActor } from './TaskElementService';
import { isAcceptedOperation } from '../utils/changeTargetOperations';

export const TASK_ARCHIVE_TARGET = 'task.archive' as const;
export const TASK_DELETE_TARGET = 'task.delete' as const;
export const PHASE_DELETE_TARGET = 'phase.delete' as const;
export const REPORT_DELETE_TARGET = 'report.delete' as const;
export const TASK_OWNER_COMPLETION_TARGET = 'task.owner_completion' as const;

export const TASK_ARCHIVE_FIELDS = ['operation', 'reason'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const TASK_ARCHIVE_OPERATIONS = ['archive', 'restore', 'unarchive'] as const;
export const TASK_DELETE_FIELDS = ['expectedStatus'] as const;
export const PHASE_DELETE_FIELDS = ['expectedRevision'] as const;
export const REPORT_DELETE_FIELDS = ['mode'] as const;
export const TASK_OWNER_COMPLETION_FIELDS = ['subtaskId', 'status', 'reviewNote'] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

async function buildChainRootActor(accountId: string): Promise<AuthorizationActor> {
  const accRow = (
    await pool.query('SELECT id, handle, role FROM principals WHERE id = $1', [accountId])
  ).rows[0];
  const actorRole = resolveActorRole({
    handle: String(accRow?.handle ?? ''),
    principalRole: accRow?.role ?? null,
  });
  return {
    authenticated: true,
    principalId: accountId,
    handle: String(accRow?.handle ?? 'account'),
    role: actorRole,
    scopes: scopesForRole(actorRole) as string[],
  };
}

async function assertFilerStandingForObject(args: {
  targetType: string;
  objectType: 'task' | 'phase' | 'report';
  id: string;
  located: { objects: Array<{ objectId: string; ownerIds: string[] }>; scope: { projectIds: string[]; reportIds: string[]; groupIds: string[] } };
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor };
  service: any;
  allowWrite?: boolean;
}): Promise<void> {
  const { targetType, objectType, id, located, ctx, service, allowWrite } = args;
  if (ctx.tier === 'root' || ctx.tier === 'administrator') {
    return;
  }
  const chainRootActor = await buildChainRootActor(ctx.accountId);
  if (allowWrite) {
    const canWrite =
      scopesSatisfy(chainRootActor.scopes, `${objectType}s:write` as never) &&
      (await authorizationRepository.authorizedIds(chainRootActor, objectType, [id], 'write')).has(id);
    if (canWrite) return;
  }
  const owned = await service.ownedObjects(chainRootActor, located.objects);
  if (owned.length > 0 && owned.length === located.objects.length) {
    return;
  }
  const canAdmin =
    scopesSatisfy(chainRootActor.scopes, `${objectType}s:admin` as never) &&
    (await authorizationRepository.authorizedIds(chainRootActor, objectType, [id], 'admin')).has(id);
  if (canAdmin) return;
  throw refuse(
    403,
    'REQUEST_STANDING_NONE',
    `an ordinary user asks for a ${targetType} change only where its Account could perform the act directly or owns the ${objectType}`,
    'requester',
    '4.1',
    'filer standing is what the chain-root Account could do directly',
    { tier: ctx.tier },
  );
}

function deciderTaskActor(input: any, actor: AuditActor): TaskActor {
  const req = input.deciderRequest;
  if (req && req.authorization?.authenticated && req.principalId) {
    return {
      principalId: req.principalId,
      handle: req.handle ?? actor.handle ?? 'decider',
      authMethod: (req.authMethod ?? actor.authMethod ?? 'session') as AuditActor['authMethod'],
      credentialId: req.credentialId ?? actor.credentialId ?? null,
      sessionId: req.sessionId ?? null,
      authorization: req.authorization,
    };
  }
  return {
    principalId: input.deciderPrincipalId,
    handle: actor.handle ?? 'decider',
    authMethod: (actor.authMethod ?? 'session') as AuditActor['authMethod'],
    credentialId: actor.credentialId ?? null,
    authorization: {
      authenticated: true,
      principalId: input.deciderPrincipalId,
      handle: actor.handle ?? 'decider',
      role: 'admin',
      scopes: input.deciderScopes ?? ['root'],
    },
  };
}

/**
 * E767 amendment A1 rule (i): the decider of a `report.delete` change, as the
 * caller of the direct delete's evidence check, built ONLY from the deciding
 * session's own server-derived facts (`deciderRequest`). A missing request, a
 * null principal or an unauthenticated authorization answers null, which the
 * check refuses: never the made-up actor of deciderTaskActor's fallback.
 */
export function reportDeleteDeciderActor(input: any): TaskElementActor | null {
  const req = input?.deciderRequest;
  if (!req || typeof req.principalId !== 'string' || !req.principalId) return null;
  if (!req.authorization?.authenticated || req.authorization.principalId !== req.principalId) return null;
  return {
    principalId: req.principalId,
    handle: String(req.handle ?? ''),
    credentialId: req.credentialId ?? null,
    sessionId: req.sessionId ?? undefined,
    requestAuthMethod: req.authMethod ?? undefined,
    root: scopesSatisfy(Array.isArray(req.scopes) ? req.scopes : null, 'root' as never),
    authorization: req.authorization,
  };
}

/** The evidence check's refusals, in the approval's refusal shape (the direct delete's code and message, naming no Task). */
function reportDeleteRefusal(error: unknown, subject: Subject): never {
  if (error instanceof TaskElementError) {
    throw refuse(error.status, error.code, error.message, subject, '2.10',
      'a report.delete change applies only what its decider could delete directly, and never for a requester that implements a linked Task');
  }
  throw error;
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
  if (e instanceof LifecyclePolicyDeniedError) {
    throw refuse(403, 'FORBIDDEN', e.message, 'target', '7.1', e.message);
  }
  if (e instanceof RequestFaultError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e && typeof e === 'object' && 'status' in e && 'code' in e) {
    const errObj = e as { status: number; code: string; message?: string };
    throw refuse(errObj.status, errObj.code, String(errObj.message ?? errObj.code), 'target', '7.1', String(errObj.message ?? errObj.code));
  }
  throw e;
}

// ── 1. task.archive ──────────────────────────────────────────────────────────

export async function resolveTaskArchiveFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the task resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'task', [id], 'read')).has(id)) {
    throw absent();
  }
  const taskRow = (
    await pool.query('SELECT id, title, status, archive_disposition, project_id FROM tasks WHERE id = $1', [id])
  ).rows[0];
  if (!taskRow) throw absent();
  const located = await service.locateObjects(pool, [{ type: 'task', id }]);
  await assertFilerStandingForObject({
    targetType: TASK_ARCHIVE_TARGET,
    objectType: 'task',
    id,
    located,
    ctx,
    service,
    allowWrite: true,
  });

  onlyKeys(change, TASK_ARCHIVE_TARGET, TASK_ARCHIVE_FIELDS);
  if (change.operation === undefined || change.operation === null) {
    throw refuse(
      422,
      'OPERATION_REQUIRED',
      "a task.archive change requires operation 'archive' or 'restore'",
      'requester',
      '3.7',
      "operation is 'archive' or 'restore'",
      { field: 'operation' },
    );
  }
  if (!isAcceptedOperation(TASK_ARCHIVE_OPERATIONS, change.operation)) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a task.archive change requires operation 'archive' or 'restore'",
      'requester',
      '3.7',
      "operation is 'archive' or 'restore'",
      { field: 'operation' },
    );
  }
  const operation: 'archive' | 'restore' = change.operation === 'unarchive' ? 'restore' : change.operation;
  let reason: string | undefined;
  if (change.reason !== undefined && change.reason !== null) {
    if (typeof change.reason !== 'string' || change.reason.trim().length === 0 || change.reason.trim().length > 2000) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'reason must be a non-empty string up to 2000 characters',
        'requester',
        '3.7',
        'reason is an optional string up to 2000 characters',
        { field: 'reason' },
      );
    }
    reason = change.reason.trim();
  }
  if (operation === 'archive' && String(taskRow.status) === 'archived') {
    throw refuse(
      409,
      'ALREADY_ARCHIVED',
      'the Task is already archived',
      'target',
      '3.7',
      'an archive change targets an unarchived Task',
    );
  }
  if (operation === 'restore' && String(taskRow.status) !== 'archived') {
    throw refuse(
      409,
      'NOT_ARCHIVED',
      'the Task is not archived',
      'target',
      '3.7',
      'a restore change targets an archived Task',
    );
  }
  return {
    targetType: TASK_ARCHIVE_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      status: String(taskRow.status),
      archiveDisposition: taskRow.archive_disposition ?? null,
    },
    requested: {
      operation,
      ...(reason ? { reason } : {}),
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `task.archive (${operation}) on ${id}`,
  };
}

export async function taskArchiveStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const taskRow = (
    await client.query('SELECT id, status, archive_disposition FROM tasks WHERE id = $1 FOR UPDATE', [row.target_id])
  ).rows[0];
  if (!taskRow) return 'the Task no longer exists';
  if (before.status !== undefined && String(taskRow.status) !== String(before.status)) {
    return 'the Task status changed';
  }
  if (requested.operation === 'archive' && String(taskRow.status) === 'archived') {
    return 'the Task is already archived';
  }
  if (requested.operation === 'restore' && String(taskRow.status) !== 'archived') {
    return 'the Task is no longer archived';
  }
  return null;
}

export async function applyTaskArchiveTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; afterCommit?: () => void }> {
  const taskId = lower(String(row.target_id));
  const taskActor = deciderTaskActor(input, actor);
  const ledger = buildDecisionLedger(row, input);
  const operation = approved.operation === 'restore' ? 'restore' : 'archive';
  try {
    if (operation === 'archive') {
      const res = await taskManagerDB.archiveTaskWithin(
        client,
        taskId,
        typeof approved.reason === 'string' ? approved.reason : undefined,
        taskActor,
        ledger,
      );
      return {
        after: {
          status: 'archived',
          archiveDisposition: res.disposition,
        },
        effect: {
          taskId,
          operation: 'archive',
          previousStatus: res.previousStatus,
          status: 'archived',
          disposition: res.disposition,
        },
        revertAt: null,
        afterCommit: res.afterCommit,
      };
    } else {
      const res = await taskManagerDB.unarchiveTaskWithin(client, taskId, taskActor, ledger);
      return {
        after: {
          status: res.restoredTo,
          archiveDisposition: null,
        },
        effect: {
          taskId,
          operation: 'restore',
          previousStatus: 'archived',
          status: res.restoredTo,
        },
        revertAt: null,
        afterCommit: res.afterCommit,
      };
    }
  } catch (e) {
    mapExecutorError(e);
  }
}

// ── 2. task.delete ───────────────────────────────────────────────────────────

export async function resolveTaskDeleteFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the task resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'task', [id], 'read')).has(id)) {
    throw absent();
  }
  const taskRow = (
    await pool.query('SELECT id, title, status, project_id FROM tasks WHERE id = $1', [id])
  ).rows[0];
  if (!taskRow) throw absent();
  const located = await service.locateObjects(pool, [{ type: 'task', id }]);
  await assertFilerStandingForObject({
    targetType: TASK_DELETE_TARGET,
    objectType: 'task',
    id,
    located,
    ctx,
    service,
  });

  onlyKeys(change, TASK_DELETE_TARGET, TASK_DELETE_FIELDS);
  let expectedStatus = String(taskRow.status);
  if (change.expectedStatus !== undefined && change.expectedStatus !== null) {
    if (typeof change.expectedStatus !== 'string' || change.expectedStatus.trim().length === 0) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'expectedStatus must be a non-empty status string',
        'requester',
        '3.7',
        'expectedStatus is the Task status',
        { field: 'expectedStatus' },
      );
    }
    if (change.expectedStatus.trim() !== String(taskRow.status)) {
      throw refuse(
        409,
        'STATUS_CONFLICT',
        `expectedStatus ${change.expectedStatus} does not match current status ${taskRow.status}`,
        'target',
        '3.7',
        'expectedStatus matches the Task current status',
        { expectedStatus: change.expectedStatus, currentStatus: taskRow.status },
      );
    }
    expectedStatus = change.expectedStatus.trim();
  }
  return {
    targetType: TASK_DELETE_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      status: String(taskRow.status),
      projectId: taskRow.project_id ? lower(String(taskRow.project_id)) : null,
    },
    requested: {
      expectedStatus,
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `task.delete on ${id}`,
  };
}

export async function taskDeleteStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const taskRow = (
    await client.query('SELECT id, status FROM tasks WHERE id = $1 FOR UPDATE', [row.target_id])
  ).rows[0];
  if (!taskRow) return 'the Task no longer exists';
  if (before.status !== undefined && String(taskRow.status) !== String(before.status)) {
    return 'the Task status changed';
  }
  return null;
}

export async function applyTaskDeleteTarget(
  client: PoolClient,
  row: any,
  _approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; afterCommit?: () => void }> {
  const taskId = lower(String(row.target_id));
  const taskActor = deciderTaskActor(input, actor);
  const ledger = buildDecisionLedger(row, input);
  try {
    const out = await taskManagerDB.deleteTaskWithin(client, taskId, taskActor, ledger);
    return {
      after: {
        deleted: true,
      },
      effect: {
        taskId,
        deleted: true,
        previousStatus: out.previousStatus,
        projectId: out.projectId,
      },
      revertAt: null,
      afterCommit: out.afterCommit,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ── 3. phase.delete ──────────────────────────────────────────────────────────

export async function resolvePhaseDeleteFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the phase resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'phase', [id], 'read')).has(id)) {
    throw absent();
  }
  const phaseRow = (
    await pool.query('SELECT id, name, status, revision, project_id FROM phases WHERE id = $1', [id])
  ).rows[0];
  if (!phaseRow) throw absent();
  const located = await service.locateObjects(pool, [{ type: 'phase', id }]);
  await assertFilerStandingForObject({
    targetType: PHASE_DELETE_TARGET,
    objectType: 'phase',
    id,
    located,
    ctx,
    service,
  });

  onlyKeys(change, PHASE_DELETE_TARGET, PHASE_DELETE_FIELDS);
  let expectedRevision = String(phaseRow.revision);
  if (change.expectedRevision !== undefined && change.expectedRevision !== null) {
    if (typeof change.expectedRevision !== 'string' || change.expectedRevision.trim().length === 0) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'expectedRevision must be a non-empty revision string',
        'requester',
        '3.7',
        'expectedRevision is the Phase revision',
        { field: 'expectedRevision' },
      );
    }
    if (change.expectedRevision.trim() !== String(phaseRow.revision)) {
      throw refuse(
        409,
        'REVISION_CONFLICT',
        `expectedRevision ${change.expectedRevision} does not match current revision ${phaseRow.revision}`,
        'target',
        '3.7',
        'expectedRevision matches the Phase current revision',
        { expectedRevision: change.expectedRevision, currentRevision: phaseRow.revision },
      );
    }
    expectedRevision = change.expectedRevision.trim();
  }
  const inbox = (await pool.query('SELECT 1 FROM projects WHERE inbox_phase_id = $1 LIMIT 1', [id])).rows.length > 0;
  if (inbox) {
    throw refuse(
      409,
      'PHASE_IS_INBOX',
      "Phase is its Project's inbox phase; name another inbox phase or clear it first",
      'target',
      '3.7',
      'an inbox Phase cannot be deleted',
    );
  }
  const inUseCount = Number((await pool.query('SELECT COUNT(*)::int AS n FROM tasks WHERE phase_id = $1', [id])).rows[0]?.n ?? 0);
  if (inUseCount > 0) {
    throw refuse(
      409,
      'PHASE_IN_USE',
      `Phase still holds ${inUseCount} task(s); move or unphase them first, or archive the Phase instead`,
      'target',
      '3.7',
      'only an empty Phase can be deleted',
    );
  }
  return {
    targetType: PHASE_DELETE_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      status: String(phaseRow.status),
      revision: String(phaseRow.revision),
      projectId: phaseRow.project_id ? lower(String(phaseRow.project_id)) : null,
    },
    requested: {
      expectedRevision,
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `phase.delete on ${id}`,
  };
}

export async function phaseDeleteStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const phaseRow = (
    await client.query('SELECT id, status, revision FROM phases WHERE id = $1 FOR UPDATE', [row.target_id])
  ).rows[0];
  if (!phaseRow) return 'the Phase no longer exists';
  if (before.revision !== undefined && String(phaseRow.revision) !== String(before.revision)) {
    return 'the Phase revision changed';
  }
  if (before.status !== undefined && String(phaseRow.status) !== String(before.status)) {
    return 'the Phase status changed';
  }
  return null;
}

export async function applyPhaseDeleteTarget(
  client: PoolClient,
  row: any,
  _approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const phaseId = lower(String(row.target_id));
  const ledger = buildDecisionLedger(row, input);
  try {
    const removed = await phaseService.removeWithin(
      client,
      phaseId,
      {
        principalId: input.deciderPrincipalId,
        handle: actor.handle ?? 'decider',
        authMethod: actor.authMethod,
        credentialId: actor.credentialId ?? null,
      },
      ledger,
    );
    return {
      after: {
        deleted: true,
      },
      effect: {
        phaseId,
        deleted: true,
        projectId: removed.projectId ? lower(String(removed.projectId)) : null,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ── 4. report.delete ─────────────────────────────────────────────────────────

export async function resolveReportDeleteFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the report resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'report', [id], 'read')).has(id)) {
    throw absent();
  }
  const reportRow = (
    await pool.query('SELECT id, title, status, project_id, deleted_at FROM reports WHERE id = $1', [id])
  ).rows[0];
  if (!reportRow) throw absent();
  const located = await service.locateObjects(pool, [{ type: 'report', id }]);
  await assertFilerStandingForObject({
    targetType: REPORT_DELETE_TARGET,
    objectType: 'report',
    id,
    located,
    ctx,
    service,
  });

  onlyKeys(change, REPORT_DELETE_TARGET, REPORT_DELETE_FIELDS);
  const mode = change.mode === undefined ? 'soft' : change.mode;
  if (mode !== 'soft' && mode !== 'hard') {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a report.delete change requires mode 'soft' or 'hard'",
      'requester',
      '3.7',
      "mode is 'soft' or 'hard'",
      { field: 'mode' },
    );
  }
  if (mode === 'soft' && reportRow.deleted_at !== null) {
    throw refuse(
      409,
      'ALREADY_DELETED',
      'the Report is already soft-deleted',
      'target',
      '3.7',
      'soft delete targets a live Report',
    );
  }
  // E767 amendment A1 section 4: the early, advisory refusal. A filer that
  // implements a live-linked Task it can read is refused here; the apply
  // repeats the binding check under its locks.
  try {
    await taskReportLinkService.assertFilerNotSeat(id, ctx.filer);
  } catch (e) {
    reportDeleteRefusal(e, 'requester');
  }
  return {
    targetType: REPORT_DELETE_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      status: String(reportRow.status ?? 'active'),
      deleted: reportRow.deleted_at !== null,
      projectId: reportRow.project_id ? lower(String(reportRow.project_id)) : null,
    },
    requested: {
      mode,
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `report.delete (${mode}) on ${id}`,
  };
}

/**
 * The decide's stale hook for `report.delete`, which is also where the E767
 * amendment A1 evidence check runs (sections 3 to 5), before the decision's
 * evidence check and before any write:
 *   1. the direct delete's lock phase, NOWAIT (the approval row is already
 *      held): the live-linked Tasks ascending, then the Report, re-read, at
 *      most three rounds; a miss is the retryable 409 TASK_REVIEW_EVIDENCE_BUSY;
 *   2. the stale compare, on the Report row that phase locked (a difference
 *      lapses the request TARGET_CHANGED);
 *   3. rule (ii): a requester that implements any linked Task is refused;
 *   4. rule (i): the decider passes exactly the direct delete's check.
 * A refusal throws 409 REPORT_IS_TASK_EVIDENCE (subject decider): the decide
 * rolls back, the request stays pending and the step-up is not consumed.
 */
export async function reportDeleteStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
  input?: any,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const reportId = lower(String(row.target_id));
  try {
    const guard = await taskReportLinkService.lockForDelete(client, reportId, true);
    const reportRow = guard.report;
    if (!reportRow) return 'the Report no longer exists';
    if (requested.mode === 'soft' && reportRow.deleted_at !== null) {
      return 'the Report is already soft-deleted';
    }
    if (before.deleted !== undefined && Boolean(reportRow.deleted_at !== null) !== Boolean(before.deleted)) {
      return 'the Report deletion state changed';
    }
    await taskReportLinkService.assertRequesterNotSeat(client, guard, String(row.requester_principal_id));
    await taskReportLinkService.assertDeciderStanding(client, reportId, guard, reportDeleteDeciderActor(input));
    return null;
  } catch (e) {
    return reportDeleteRefusal(e, 'decider');
  }
}

export async function applyReportDeleteTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const reportId = lower(String(row.target_id));
  const mode = approved.mode === 'hard' ? 'hard' : 'soft';
  const ledger = buildDecisionLedger(row, input);
  if (mode === 'hard' && input.deciderStanding !== 'root') {
    throw refuse(
      403,
      APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR,
      'a report.delete change with mode hard is decided by a root session only',
      'decider',
      '5.1',
      changeDecidersRule(REPORT_DELETE_TARGET),
    );
  }
  // E767 amendment A1 rule (i): applied on the deciding session's own facts
  // only; without them it is refused, never decided by a made-up actor.
  if (!reportDeleteDeciderActor(input)) {
    throw refuse(
      403,
      APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR,
      'a report.delete change is applied on the deciding session\'s own facts, and this decision carries none',
      'decider',
      '5.1',
      changeDecidersRule(REPORT_DELETE_TARGET),
    );
  }
  try {
    if (mode === 'hard') {
      const taskActor = deciderTaskActor(input, actor);
      const ok = await reportManager.hardDeleteWithin(client, reportId, taskActor, ledger);
      if (!ok) {
        throw refuse(409, 'EDIT_STALE', 'the Report no longer exists', 'decider', '6', 'the target exists at apply');
      }
      return {
        after: {
          deleted: true,
          mode: 'hard',
        },
        effect: {
          reportId,
          deleted: true,
          mode: 'hard',
        },
        revertAt: null,
      };
    } else {
      const ok = await reportManager.softDeleteWithin(client, reportId, actor, ledger);
      if (!ok) {
        throw refuse(409, 'EDIT_STALE', 'the Report is already soft-deleted or no longer exists', 'decider', '6', 'the target is live at apply');
      }
      return {
        after: {
          deleted: true,
          mode: 'soft',
        },
        effect: {
          reportId,
          deleted: true,
          mode: 'soft',
        },
        revertAt: null,
      };
    }
  } catch (e) {
    mapExecutorError(e);
  }
}

// ── 5. task.owner_completion ─────────────────────────────────────────────────

export async function resolveTaskOwnerCompletionFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx, service } = args;
  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the task resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'task', [id], 'read')).has(id)) {
    throw absent();
  }
  const taskRow = (
    await pool.query('SELECT id, title, status, project_id FROM tasks WHERE id = $1', [id])
  ).rows[0];
  if (!taskRow) throw absent();
  const located = await service.locateObjects(pool, [{ type: 'task', id }]);
  await assertFilerStandingForObject({
    targetType: TASK_OWNER_COMPLETION_TARGET,
    objectType: 'task',
    id,
    located,
    ctx,
    service,
  });

  if (String(taskRow.status) === 'archived') {
    throw refuse(
      409,
      'TASK_ARCHIVED',
      'the Task is archived and read-only: restore it first',
      'target',
      '3',
      'the object is live',
    );
  }

  onlyKeys(change, TASK_OWNER_COMPLETION_TARGET, TASK_OWNER_COMPLETION_FIELDS);
  if (change.subtaskId === undefined && change.status === undefined) {
    throw refuse(
      422,
      'SUBTASK_REQUIRED',
      'a task.owner_completion change names subtaskId (or status: completed)',
      'requester',
      '3.7',
      'the task.owner_completion spec names subtaskId',
      { field: 'subtaskId' },
    );
  }
  if (change.status !== undefined && change.status !== 'completed') {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a task.owner_completion change sets status 'completed'",
      'requester',
      '3.7',
      "status is 'completed'",
      { field: 'status' },
    );
  }
  let reviewNote: string | undefined;
  if (change.reviewNote !== undefined && change.reviewNote !== null) {
    if (typeof change.reviewNote !== 'string' || change.reviewNote.trim().length > 2000) {
      throw refuse(
        422,
        'INVALID_ACCESS_REQUEST',
        'reviewNote must be a string up to 2000 characters',
        'requester',
        '3.7',
        'reviewNote is an optional string up to 2000 characters',
        { field: 'reviewNote' },
      );
    }
    if (change.reviewNote.trim().length > 0) {
      reviewNote = change.reviewNote.trim();
    }
  }

  if (change.subtaskId !== undefined && change.subtaskId !== null) {
    const rawSubtaskId = typeof change.subtaskId === 'number' ? String(change.subtaskId) : change.subtaskId;
    if (!isValidSubtaskId(rawSubtaskId)) {
      throw refuse(
        422,
        'INVALID_SUBTASK_ID',
        SUBTASK_ID_ERROR,
        'requester',
        '3.7',
        'subtaskId is a stable Subtask integer id',
        { field: 'subtaskId' },
      );
    }
    const subtaskId = String(rawSubtaskId);
    const subtaskRow = (
      await pool.query('SELECT id, status FROM subtasks WHERE task_id = $1 AND id = $2', [id, subtaskId])
    ).rows[0];
    if (!subtaskRow) {
      throw refuse(
        404,
        'SUBTASK_NOT_FOUND',
        `Subtask not found on Task: ${subtaskId}`,
        'target',
        '4.2',
        'the Subtask exists on the Task',
      );
    }
    if (String(subtaskRow.status) === 'completed') {
      throw refuse(
        409,
        'ALREADY_HELD',
        'the Subtask is already completed',
        'target',
        '4.2',
        'a completion change targets an incomplete Subtask',
      );
    }
    if (String(taskRow.status) === 'completed') {
      throw refuse(
        409,
        'TASK_ALREADY_COMPLETED',
        'cannot modify subtasks of a completed Task',
        'target',
        '3.7',
        'the parent Task is not completed',
      );
    }
    return {
      targetType: TASK_OWNER_COMPLETION_TARGET,
      targetId: id,
      targetObjects: null,
      grantee: null,
      before: {
        taskStatus: String(taskRow.status),
        subtaskId,
        subtaskStatus: String(subtaskRow.status),
      },
      requested: {
        subtaskId,
        status: 'completed',
        ...(reviewNote ? { reviewNote } : {}),
      },
      objects: located.objects,
      scope: located.scope,
      lifetime: null,
      subject: `task.owner_completion on ${id} (subtask ${subtaskId})`,
    };
  }

  if (String(taskRow.status) === 'completed') {
    throw refuse(
      409,
      'ALREADY_HELD',
      'the Task is already completed',
      'target',
      '4.2',
      'a completion change targets an incomplete Task',
    );
  }
  return {
    targetType: TASK_OWNER_COMPLETION_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      taskStatus: String(taskRow.status),
    },
    requested: {
      status: 'completed',
      ...(reviewNote ? { reviewNote } : {}),
    },
    objects: located.objects,
    scope: located.scope,
    lifetime: null,
    subject: `task.owner_completion on ${id}`,
  };
}

export async function taskOwnerCompletionStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const taskRow = (
    await client.query('SELECT id, status FROM tasks WHERE id = $1 FOR UPDATE', [row.target_id])
  ).rows[0];
  if (!taskRow) return 'the Task no longer exists';
  if (String(taskRow.status) === 'archived') return 'the Task was archived';
  if (requested.subtaskId) {
    const subRow = (
      await client.query('SELECT id, status FROM subtasks WHERE task_id = $1 AND id = $2 FOR UPDATE', [
        row.target_id,
        requested.subtaskId,
      ])
    ).rows[0];
    if (!subRow) return 'the Subtask no longer exists';
    if (before.subtaskStatus !== undefined && String(subRow.status) !== String(before.subtaskStatus)) {
      return 'the Subtask status changed';
    }
    return null;
  }
  if (before.taskStatus !== undefined && String(taskRow.status) !== String(before.taskStatus)) {
    return 'the Task status changed';
  }
  return null;
}

export async function applyTaskOwnerCompletionTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null; afterCommit?: () => void }> {
  const taskId = lower(String(row.target_id));
  const taskActor = deciderTaskActor(input, actor);
  const ledger = buildDecisionLedger(row, input);
  try {
    if (typeof approved.subtaskId === 'string' && approved.subtaskId.length > 0) {
      const subtaskId = lower(approved.subtaskId);
      const res = await taskManagerDB.completeSubtaskByOwnerWithin(
        client,
        taskId,
        subtaskId,
        typeof approved.reviewNote === 'string' ? approved.reviewNote : undefined,
        taskActor,
        ledger,
      );
      return {
        after: {
          subtaskId,
          subtaskStatus: 'completed',
        },
        effect: {
          taskId,
          subtaskId,
          previousStatus: res.previousStatus,
          status: res.status,
        },
        revertAt: null,
        afterCommit: res.afterCommit,
      };
    }
    const res = await taskManagerDB.completeTaskByOwnerWithin(client, taskId, taskActor, ledger);
    return {
      after: {
        taskStatus: 'completed',
      },
      effect: {
        taskId,
        previousStatus: res.previousStatus,
        status: res.status,
      },
      revertAt: null,
      afterCommit: res.afterCommit,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

export function registerTaskChangeTargets(): void {
  defineChangeTarget({
    type: TASK_ARCHIVE_TARGET,
    family: 'task',
    actIds: ['T3', 'T4', 'T5', 'T10', 'T11', 'A-7'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['tasks:write'],
      objectAction: 'write',
      rule: 'Root, or an administrator signed in to the dashboard with tasks:write and write on the Task, with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: [...TASK_ARCHIVE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Archive or restore a Task across account-ownership or project-archive lock',
    resolve: resolveTaskArchiveFiling,
    stale: taskArchiveStaleReason,
    apply: applyTaskArchiveTarget,
  });

  defineChangeTarget({
    type: TASK_DELETE_TARGET,
    family: 'task',
    actIds: ['X2', 'A-9'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['tasks:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with tasks:admin and admin on the Task, with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: [...TASK_DELETE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Permanently delete a Task',
    resolve: resolveTaskDeleteFiling,
    stale: taskDeleteStaleReason,
    apply: applyTaskDeleteTarget,
  });

  defineChangeTarget({
    type: PHASE_DELETE_TARGET,
    family: 'phase',
    actIds: ['X12', 'A-8'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['phases:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with phases:admin and admin on the Phase, with step-up.',
    },
    storedSession: true,
    objectType: 'phase',
    fields: [...PHASE_DELETE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Permanently delete an empty non-inbox Phase',
    resolve: resolvePhaseDeleteFiling,
    stale: phaseDeleteStaleReason,
    apply: applyPhaseDeleteTarget,
  });

  defineChangeTarget({
    type: REPORT_DELETE_TARGET,
    family: 'report',
    actIds: ['X13', 'A-12'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['reports:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with reports:admin and admin on the Report, with step-up.',
    },
    storedSession: true,
    objectType: 'report',
    fields: [...REPORT_DELETE_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Soft-delete or hard-delete a Report',
    resolve: resolveReportDeleteFiling,
    stale: reportDeleteStaleReason,
    apply: applyReportDeleteTarget,
  });

  defineChangeTarget({
    type: TASK_OWNER_COMPLETION_TARGET,
    family: 'task',
    actIds: ['T12', 'A-11'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['tasks:write'],
      objectAction: 'write',
      rule: 'Root or an administrator signed in to the dashboard with tasks:write and write on the Task, who also holds account control of the Task (or is its independent Verifier in review for a whole-Task completion), with step-up.',
    },
    storedSession: true,
    objectType: 'task',
    fields: [...TASK_OWNER_COMPLETION_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Mark a Subtask completed under account-control authority',
    resolve: resolveTaskOwnerCompletionFiling,
    stale: taskOwnerCompletionStaleReason,
    apply: applyTaskOwnerCompletionTarget,
  });
}

registerTaskChangeTargets();
