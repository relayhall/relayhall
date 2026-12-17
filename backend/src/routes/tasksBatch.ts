import { randomUUID } from 'node:crypto';
import { Router, Request, Response } from 'express';
import { runWithBulkBatch } from '../utils/bulkBatchContext';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { taskManagerDB as taskManager } from '../services/TaskManagerDB';
import { sendApiError } from '../utils/apiErrors';
import { validateBody, UUID_RE } from '../middleware/validate';
import { idempotent, resumedAnswer } from '../middleware/idempotency';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest, authorizedProjectTarget, filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { resolveTaskLifecycleRole } from '../utils/taskAutomationRole';
import { normalizeTaskNotesWrite, sendTaskFieldRefusal } from '../utils/taskWriteFields';
import { RequestFaultError } from '../utils/httpErrors';
import {
  TaskTextLockedWhileClaimedError,
  taskContentConsentService,
  type ContentHoldWarning,
  type SealedFieldKey,
  type TaskTextLockedDetails,
} from '../services/TaskContentConsentService';
import { pool } from '../db/connection';
import { consentCallerOf } from './tasks';
import { shepherdAcknowledgeService, sendShepherdAcknowledgeError, type ShepherdTaskSnapshot } from '../services/ShepherdAcknowledgeService';
import { isShepherdTaskPatch } from '../utils/taskRoleActShapes';

/**
 * Batch task updates: PATCH /tasks/batch (task 3c7da35b).
 * Mounted BEFORE the main tasks router so /batch wins over /:id.
 * Applies the same per-task update path (lifecycle gates included);
 * returns per-id results — partial success is expected behavior.
 */

const router = Router();

// Exported for the schema-wide Task column contract (card c3880767): every
// batch field is a public request key.
export const ALLOWED_FIELDS = ['status', 'priority', 'project', 'autoStart', 'tags', 'notes', 'blockedReason'] as const;

const batchSchema = {
  ids: { type: 'array' as const, required: true, itemsType: 'string' as const },
  updates: { type: 'object' as const, required: true },
};

async function assertBatchShepherdAcknowledge(
  authorizedIds: string[],
  updates: Record<string, unknown>,
  actor: Parameters<typeof shepherdAcknowledgeService.enforceBatchInTransaction>[2],
): Promise<void> {
  if (authorizedIds.length === 0) return;
  const checkClient = await pool.connect();
  try {
    const snapRes = await checkClient.query<ShepherdTaskSnapshot>(
      `SELECT id::text AS id,
              status,
              project_id::text AS project_id,
              shepherd_principal_id::text AS shepherd_principal_id,
              shepherd_source,
              owner_principal_id::text AS owner_principal_id,
              execution_service_id::text AS execution_service_id,
              intended_assignee_principal_id::text AS intended_assignee_principal_id,
              verifier_principal_id::text AS verifier_principal_id,
              archive_disposition
         FROM tasks
        WHERE id = ANY($1::uuid[])`,
      [authorizedIds],
    );
    const shepherdShaped = isShepherdTaskPatch(updates);
    await shepherdAcknowledgeService.enforceBatchInTransaction(checkClient, snapRes.rows, actor, {
      act: shepherdShaped ? 'shepherd_patch' : 'batch',
      category: shepherdShaped ? 'shepherd_act' : 'work',
      checkOnly: true,
    });
  } finally {
    checkClient.release();
  }
}


interface BatchResultRow {
  id: string;
  success: boolean;
  error?: string;
  code?: string;
  details?: TaskTextLockedDetails;
  warnings?: ContentHoldWarning[];
  errorId?: string;
  carried?: boolean;
}

function carriedBatchUpdate(stored: string | undefined): Map<string, BatchResultRow> {
  const out = new Map<string, BatchResultRow>();
  if (stored === undefined) return out;
  try {
    const answer = JSON.parse(stored) as { results?: unknown };
    if (!Array.isArray(answer.results)) return out;
    for (const row of answer.results as Array<Partial<BatchResultRow>>) {
      if (row && typeof row.id === 'string' && UUID_RE.test(row.id) && row.success === true) {
        out.set(row.id, {
          id: row.id,
          success: true,
          ...(Array.isArray(row.warnings) && row.warnings.length > 0 ? { warnings: row.warnings } : {}),
        });
      }
    }
  } catch { /* Unreadable stored answer carries nothing: every Task is updated afresh. */ }
  return out;
}

function carriedBatchId(stored: string | undefined): string | null {
  if (stored === undefined) return null;
  try {
    const answer = JSON.parse(stored) as { batchId?: unknown };
    return typeof answer.batchId === 'string' && UUID_RE.test(answer.batchId) ? answer.batchId : null;
  } catch {
    return null;
  }
}

router.patch('/batch', idempotent('task.batch.patch'), validateBody(batchSchema), async (req: Request, res: Response) => {
  const { ids, updates } = req.body as { ids: string[]; updates: Record<string, unknown> };

  if (ids.length === 0 || ids.length > 100) {
    sendApiError(res, 400, 'BATCH_SIZE', 'ids must contain between 1 and 100 task ids'); return;
  }
  const badIds = ids.filter(id => !UUID_RE.test(id));
  if (badIds.length) {
    sendApiError(res, 400, 'INVALID_TASK_ID', `Not UUIDs: ${badIds.slice(0, 5).join(', ')}${badIds.length > 5 ? '…' : ''}`,
      'Batch requires full task UUIDs (the CLI resolves short prefixes client-side).');
    return;
  }
  const unknownFields = Object.keys(updates).filter(k => !(ALLOWED_FIELDS as readonly string[]).includes(k));
  if (unknownFields.length) {
    sendApiError(res, 400, 'UNSUPPORTED_BATCH_FIELD', `Not batch-updatable: ${unknownFields.join(', ')}`,
      `Batch supports: ${ALLOWED_FIELDS.join(', ')}. Use PATCH /tasks/:id for anything else.`);
    return;
  }
  if (Object.keys(updates).length === 0) {
    sendApiError(res, 400, 'EMPTY_UPDATES', 'updates must set at least one field'); return;
  }
  // Card 9c3a1aa4. Three surfaces write this column; one function decides what
  // a value in it may be. A batch refusal is answered ONCE, before any task is
  // touched, because a body that is wrong is wrong for every id in it.
  try {
    if ('notes' in updates) updates.notes = normalizeTaskNotesWrite(updates.notes);
  } catch (err) {
    if (sendTaskFieldRefusal(res, err)) return;
    throw err;
  }

  // Same operation as a single-task PATCH, so it must attribute identically —
  // otherwise history says 'user' for a batch edit and names the principal for
  // the individual one.

  // Card 9c177e6a. `project` is a batch-updatable field, so this route is a
  // MOVE surface: without a target decision a caller could move a hundred
  // Tasks it owns INTO a Project it cannot read, one PATCH at a time. Built
  // ONCE for the request rather than per id - it closes over the actor, and
  // rebuilding it per row would suggest the decision differs per row.
  const authReq = req as AuthRequest;
  const projectTarget = authorizedProjectTarget(authReq);

  const sealedFieldsForBatch: SealedFieldKey[] = [];
  if (updates.title !== undefined) sealedFieldsForBatch.push('title');
  if (updates.description !== undefined) sealedFieldsForBatch.push('description');
  if (updates.notes !== undefined) sealedFieldsForBatch.push('notes');
  if (updates.tags !== undefined) sealedFieldsForBatch.push('tags');
  if (updates.project !== undefined) sealedFieldsForBatch.push('projectId');
  if (updates.phaseId !== undefined) sealedFieldsForBatch.push('phaseId');

  const resumed = resumedAnswer(req);
  const carried = carriedBatchUpdate(resumed);
  const results: BatchResultRow[] = [];
  const existingTasks = (await Promise.all(ids.map((id) => taskManager.getTask(id))))
    .filter((task): task is NonNullable<typeof task> => Boolean(task));
  const authorizedTasks = await filterAuthorizedResources(
    authReq,
    'write',
    existingTasks,
    (task) => ({ type: 'task', id: task.id }),
  );
  // Card f9b7febe, the same rule per ROW. This loop reported TASK_NOT_FOUND for
  // an absent id and FORBIDDEN for an existing one the caller could not write,
  // which made the batch an id oracle a hundred ids at a time - the very shape
  // the point route was answering 403 in. A row the caller cannot READ is
  // reported exactly as an absent one; a row it can read and cannot write
  // keeps FORBIDDEN, because that caller already knows the row is there.
  const readableTasks = await filterAuthorizedResources(
    authReq,
    'read',
    existingTasks,
    (task) => ({ type: 'task', id: task.id }),
  );
  const existingIds = new Set(existingTasks.map((task) => task.id));
  const authorizedIds = new Set(authorizedTasks.map((task) => task.id));
  const readableIds = new Set(readableTasks.map((task) => task.id));

  const actor = {
    principalId: authReq.principal?.id ?? null,
    principalKind: authReq.principal?.kind ?? null,
    handle: authReq.userId || 'user',
    role: resolveTaskLifecycleRole({
      handle: authReq.userId || '',
      principalRole: authReq.principal?.role ?? null,
      sessionRole: authReq.sessionRole ?? null,
      mainAccountRole: authReq.mainAccountRole ?? null,
    }),
    authMethod: authReq.authMethod,
    authorization: authReq.authorizationActor ?? actorFromRequest(authReq),
    acknowledgeShepherd: authReq.acknowledgeShepherd === true,
    consentCaller: consentCallerOf(req),
  };
  const writableIds = authorizedTasks.map((t) => t.id);
  const pendingWritableIds = writableIds.filter((id) => !carried.has(id));
  // §3(a) row 52 (T12): check remaining authorized writable Tasks BEFORE any write.
  try {
    await assertBatchShepherdAcknowledge(pendingWritableIds, updates, actor);
  } catch (err) {
    if (sendShepherdAcknowledgeError(res, err)) return;
    throw err;
  }
  const before = await taskManager.batchUpdateSnapshot(writableIds);
  const startedAt = new Date();
  const batchId = carriedBatchId(resumed) ?? randomUUID();
  const batchStatus = (updates as { status?: unknown }).status;
  const batchEventNames = batchStatus === 'archived' ? ['task.archived'] : ['task.updated'];
  await runWithBulkBatch(batchId, async () => {
  for (const id of ids) {
    if (!existingIds.has(id) || !readableIds.has(id)) {
      results.push({ id, success: false, error: 'TASK_NOT_FOUND' });
      continue;
    }
    if (!authorizedIds.has(id)) {
      results.push({ id, success: false, error: 'FORBIDDEN' });
      continue;
    }
    const prior = carried.get(id);
    if (prior) {
      results.push({ ...prior, carried: true });
      continue;
    }
    try {
      const updated = await taskManager.updateTask(id, updates as never, actor, projectTarget);
      if (!updated) {
        results.push({ id, success: false, error: 'TASK_NOT_FOUND' });
      } else {
        const rowWarnings = sealedFieldsForBatch.length > 0
          ? await taskContentConsentService.warningsForSealedEdit(pool, { taskId: id, fields: sealedFieldsForBatch })
          : [];
        results.push({
          id,
          success: true,
          ...(rowWarnings.length > 0 ? { warnings: rowWarnings } : {}),
        });
      }
    } catch (err) {
      if (err instanceof TaskTextLockedWhileClaimedError) {
        results.push({
          id,
          success: false,
          code: err.code,
          error: err.message,
          details: err.details,
        });
        continue;
      }
      const errorId = logCaughtFailure('[Tasks API] Batch update failed for a task:', err);
      // Card RF-5: the archive check's refusal keeps its code on the row, so
      // the standard block names the act (T11 archive, T15 restore).
      const code = err instanceof RequestFaultError && err.code === 'TASK_ARCHIVE_FORBIDDEN' ? err.code : undefined;
      results.push({ id, success: false, error: 'TASK_UPDATE_FAILED', ...(code ? { code } : {}), errorId });
    }
  }
  }, batchEventNames);
  const succeeded = results.filter(r => r.success).length;
  let readBack: Record<string, unknown>;
  try {
    readBack = { ...(await taskManager.batchUpdateReadBack(results, updates, before, startedAt)) };
  } catch (readBackError) {
    const errorId = logCaughtFailure('[Tasks API] batch update read-back failed:', readBackError);
    readBack = { checked: 0, clean: false, drift: [], unavailable: true, errorId };
  }
  res.status(succeeded ? 200 : 422).json({
    success: succeeded > 0,
    batchId,
    total: ids.length,
    succeeded,
    results,
    readBack,
    ...(resumed !== undefined ? { retry: { resumed: true, carried: results.filter((r) => r.carried).length } } : {}),
  });
});

export default router;
