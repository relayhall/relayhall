import { taskAccountControl, recordAccountTaskDisposition } from './AccountControlService';
import type { PoolClient } from 'pg';
import type { TaskActor } from './TaskHistoryService';
import { authorizationRepository } from './AuthorizationRepository';
import { taskAuthoritySnapshot } from './TaskAuthoritySnapshot';
import { ConflictFault, ForbiddenFault } from '../utils/httpErrors';
import { verifierStanding } from './VerificationModes';

type CompletionTaskRow = {
  id: string;
  status: string;
  archived_at?: unknown;
  verifier_principal_id?: string | null;
  owner_principal_id?: string | null;
};

async function hasIndependentStanding(
  client: PoolClient,
  current: CompletionTaskRow,
  actor: TaskActor,
): Promise<boolean> {
  if (current.archived_at || !actor.principalId || current.owner_principal_id === actor.principalId) return false;
  // Section 6.8 (E462 S4b) & Q3c: ONLY the assigned independent Verifier
  // (exact human/service Verifier or a `verifier-agent` of the service Verifier).
  // Account ownership or Main Connector status alone never substitutes.
  if (!(await verifierStanding(client, current, actor.principalId))) return false;
  const actors = await taskAuthoritySnapshot(client, actor, current.id, ['tasks:verify', 'tasks:write']);
  if (!actors) return false;
  for (const value of actors) {
    if (!(await authorizationRepository.authorizedIds(value, 'task', [current.id], 'verify', client)).has(current.id)) return false;
  }
  return true;
}

/**
 * Exported wrapper for independent-Verifier standing regardless of parent Task
 * status (used when an assigned Verifier skips leftover empty subtasks). Runs
 * under the caller's FOR UPDATE row lock.
 */
export async function hasIndependentVerifierStanding(
  client: PoolClient,
  current: CompletionTaskRow,
  actor: TaskActor,
): Promise<boolean> {
  return hasIndependentStanding(client, current, actor);
}

/**
 * Shared independent-Verifier review check (E462 S4b / CC-5 / Q3c): true when
 * the Task is active in `review`, the caller is not the Task owner/claimant,
 * `verifierStanding` holds (exact Verifier or `verifier-agent` of it), and the
 * acting chain carries `tasks:verify` + `tasks:write` and `verify` on the Task.
 */
export async function canVerifierJudgeReviewTask(
  client: PoolClient,
  current: CompletionTaskRow,
  actor: TaskActor,
): Promise<boolean> {
  if (current.status !== 'review') return false;
  return hasIndependentStanding(client, current, actor);
}

async function verifyIndependentStanding(
  client: PoolClient,
  current: CompletionTaskRow,
  actor: TaskActor,
  message: string,
): Promise<void> {
  if (!(await hasIndependentStanding(client, current, actor))) {
    throw new ForbiddenFault(message, 'TASK_COMPLETION_FORBIDDEN');
  }
}

/**
 * Owner ruling E1417 (Q3c option C): a human Account Owner keeps direct
 * completion. Returns the Account id only when the acting principal IS that
 * person. `controllerAccount` answers the acting principal itself only for an
 * unparented human on a live stored login session, and the parent Account for
 * an appointed Main Connector, so the equality excludes every Connector and
 * Agent: those complete only as the Task's assigned independent Verifier.
 */
export async function humanAccountOwnerControl(
  client: PoolClient,
  taskId: string,
  actor: TaskActor | undefined,
): Promise<string | null> {
  if (!actor?.principalId) return null;
  const account = await taskAccountControl(client, taskId, actor);
  return account && account === actor.principalId ? account : null;
}

export const TASK_COMPLETION_REFUSAL = 'Completion requires the current independent Verifier: a Connector or Agent completes a Task only as its assigned Verifier, never as its claimant or the principal that moved it to review; only a human Account Owner completes directly';
export const SUBTASK_COMPLETION_REFUSAL = 'Only an independent Verifier identity can complete a subtask: a Connector or Agent completes a subtask only as the Task\'s assigned Verifier, never as its claimant or the principal that moved it to review; only a human Account Owner completes directly';

/** The ordinary-account whole-Task approval path, distinct from the internal
 * structured reviewer. The caller has locked the current Task and subtasks.
 * A human Account Owner records an account disposition (E1417 option C);
 * every other caller needs independent Verifier standing on a Task in review. */
export async function assertTaskCompletionAuthority(
  client: PoolClient,
  current: CompletionTaskRow,
  actor: TaskActor,
): Promise<void> {
  const owner = current.archived_at ? null : await humanAccountOwnerControl(client, current.id, actor);
  if (owner) {
    await recordAccountTaskDisposition(client, current.id, actor, owner, 'completed');
    return;
  }
  if (current.status !== 'review') {
    throw new ForbiddenFault(TASK_COMPLETION_REFUSAL, 'TASK_COMPLETION_FORBIDDEN');
  }
  await verifyIndependentStanding(client, current, actor, TASK_COMPLETION_REFUSAL);
}

/** Subtask completion authority (Q3c, owner ruling E1417 option C). A human
 * Account Owner completes directly: the Account id is returned and the caller
 * records the disposition. Every Connector and Agent, an appointed Main
 * included, needs the Task's assigned independent Verifier standing (or an
 * independent `verifier-agent` of it) and completes a Subtask from review;
 * null is returned. */
export async function assertSubtaskCompletionAuthority(
  client: PoolClient,
  current: CompletionTaskRow,
  actor: TaskActor,
  currentSubtaskStatus?: string,
  subtaskId?: string,
): Promise<string | null> {
  const owner = current.archived_at ? null : await humanAccountOwnerControl(client, current.id, actor);
  if (owner) return owner;
  await verifyIndependentStanding(client, current, actor, SUBTASK_COMPLETION_REFUSAL);
  if (subtaskId && actor.principalId) {
    const mover = await client.query(
      `SELECT 1 FROM (
         SELECT fe.actor_principal_id
           FROM feed_events fe
          WHERE fe.object_type = 'task' AND fe.object_id = $1::uuid
            AND fe.name = 'subtask.review_requested' AND fe.payload->>'subtaskId' = $3
          ORDER BY fe.cursor DESC LIMIT 1
       ) srm WHERE srm.actor_principal_id = $2::uuid`,
      [current.id, actor.principalId, subtaskId],
    );
    if (mover.rows.length > 0) {
      throw new ForbiddenFault(SUBTASK_COMPLETION_REFUSAL, 'TASK_COMPLETION_FORBIDDEN');
    }
  }
  if (current.status !== 'review' && current.status !== 'in-progress') {
    throw new ConflictFault('Subtask verdicts require the parent Task to be in progress or in review', 'SUBTASK_REVIEW_REQUIRES_TASK_REVIEW');
  }
  if (currentSubtaskStatus !== undefined && currentSubtaskStatus !== 'review') {
    throw new ConflictFault(
      `A subtask can only be completed from review (current status: ${currentSubtaskStatus})`,
      'SUBTASK_NOT_IN_REVIEW',
    );
  }
  return null;
}

/** A mixed request may repeat Completed while editing metadata, but only a
 * real canonical writer may do so. This is not a verification transition. */
export async function assertCompletedTaskWriteAuthority(
  client: PoolClient, current: { id: string; status: string }, actor: TaskActor,
): Promise<void> {
  if (current.status !== 'completed') {
    throw new ForbiddenFault('Completion requires a status-only task update', 'TASK_COMPLETION_PATCH_REQUIRED');
  }
  const actors = await taskAuthoritySnapshot(client, actor, current.id);
  if (!actors) throw new ForbiddenFault('Task-write authority is required', 'TASK_WRITE_FORBIDDEN');
  for (const value of actors) {
    if (!(await authorizationRepository.authorizedIds(value, 'task', [current.id], 'write', client)).has(current.id)) {
      throw new ForbiddenFault('Task-write authority is required', 'TASK_WRITE_FORBIDDEN');
    }
  }
}
