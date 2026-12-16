import { assignedClaimBindingSql, assignedClaimPrincipalSql, assignedClaimCaps } from './AssignedClaimAuthority';
import { pool } from '../db/connection';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor } from './AuthorizationService';

export interface LifecycleAccessDecision { allowed: boolean; reason: string | null; expectedAssignmentEpoch?: string; }
export interface TaskLifecycleAccess {
  arm: LifecycleAccessDecision;
  park: LifecycleAccessDecision;
  claim: LifecycleAccessDecision;
}

/** Display-only current decision; every mutation repeats its own checks.
 * Never include identities, grant rows, or inaccessible dependency details. */
export async function taskLifecycleAccess(actor: AuthorizationActor, task: {
  id: string; status: string; autoStart: boolean; ownerPrincipalId?: string | null;
  intendedAssigneePrincipalId?: string | null;
  verifierPrincipalId?: string | null; projectId?: string | null; projectArchived?: boolean;
}, blocked: boolean): Promise<TaskLifecycleAccess> {
  const deny = (reason: string): LifecycleAccessDecision => ({ allowed: false, reason });
  const yes: LifecycleAccessDecision = { allowed: true, reason: null };
  const hasWriteScope = authorizationService.authorizeRoute(actor, 'tasks:write').allowed;
  const hasShepherdScope = authorizationService.authorizeRoute(actor, 'tasks:shepherd').allowed;
  if (!hasWriteScope && !hasShepherdScope) {
    return { arm: deny('WRITE_SCOPE_REQUIRED'), park: deny('WRITE_SCOPE_REQUIRED'), claim: deny('WRITE_SCOPE_REQUIRED') };
  }
  const allowed = async (action: 'write' | 'shepherd' | 'claim') =>
    (await authorizationRepository.authorizedIds(actor, 'task', [task.id], action)).has(task.id);
  const write = hasWriteScope ? await allowed('write') : false;
  const shepherd = hasShepherdScope ? await allowed('shepherd') : false;
  const armOrPark = write || shepherd;
  const armAccess = !armOrPark ? deny('TASK_WRITE_REQUIRED') : task.projectArchived ? deny('PROJECT_ARCHIVED') : yes;
  let claim: LifecycleAccessDecision = hasWriteScope && await allowed('claim') ? yes : deny('TASK_WRITE_REQUIRED');
  if (claim.allowed && task.projectArchived) claim = deny('PROJECT_ARCHIVED');
  if (claim.allowed && task.verifierPrincipalId === actor.principalId) claim = deny('INDEPENDENT_VERIFIER');
  if (claim.allowed && task.ownerPrincipalId && task.ownerPrincipalId !== actor.principalId) claim = deny('TASK_ALREADY_ASSIGNED');
  let assignedRow: { epoch: string; project_id: string | null } | undefined;
  let assignedClaimAllowed = false;
  if (claim.allowed && actor.delegation?.links[0]?.kind === 'service') {
    assignedRow = (await pool.query(`SELECT e.epoch::text, t.project_id FROM tasks t JOIN task_native_assignment_epochs e ON e.task_id=t.id
      WHERE t.id=$1 AND ${assignedClaimBindingSql('t')} AND ${assignedClaimPrincipalSql('t')}=$2`, [task.id, actor.principalId])).rows[0];
    // The public Task carries a Project name, not its selector coordinate.
    // Use the server-owned UUID read by this same current assignment query.
    assignedClaimAllowed = Boolean(assignedRow && assignedClaimCaps(actor, { type: 'task', id: task.id, projectId: assignedRow.project_id }));
  }
  const leadLink = actor.delegation?.links?.[0];
  const isHumanCaller = !actor.delegation?.links?.length && actor.role !== 'service' && actor.role !== 'agent';
  const isIntendedGroupMember = Boolean(
    task.intendedAssigneePrincipalId
    && isHumanCaller
    && task.intendedAssigneePrincipalId !== actor.principalId
    && (await pool.query(
      `SELECT 1 FROM principals g
         JOIN group_members gm ON gm.group_id = g.id
        WHERE g.id = $1::uuid AND g.kind = 'group' AND g.status = 'active'
          AND gm.account_principal_id = $2::uuid`,
      [task.intendedAssigneePrincipalId, actor.principalId],
    )).rows.length > 0,
  );
  const isIntendedWorker = Boolean(
    (task.intendedAssigneePrincipalId && task.intendedAssigneePrincipalId === actor.principalId)
    || isIntendedGroupMember,
  );
  const isExplicitBoundAgent = Boolean(
    leadLink?.kind === 'agent'
    && !leadLink.legacyIdentity
    && leadLink.boundTaskId === task.id
    && (leadLink.boundTaskRole ?? 'implementer') === 'implementer',
  );
  const allowUnarmedClaim = isHumanCaller || isIntendedWorker || isExplicitBoundAgent || assignedClaimAllowed;
  if (claim.allowed && !task.autoStart && !allowUnarmedClaim) claim = deny('TASK_NOT_ARMED');
  if (claim.allowed && blocked) claim = deny('TASK_BLOCKED');
  if (claim.allowed && assignedClaimAllowed && assignedRow) {
    claim = { ...claim, expectedAssignmentEpoch: assignedRow.epoch };
  }
  return { arm: armAccess, park: armOrPark ? yes : deny('TASK_WRITE_REQUIRED'), claim };
}
