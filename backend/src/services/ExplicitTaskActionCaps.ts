import { grantAllows, ownObjectsFor, type AuthorizationActor, type AuthorizationResource } from './AuthorizationService';
import type { DelegationActorLink } from './AuthorizationService';
import { normalizePathForScope } from '../utils/scopeMap';

/**
 * Card f3322b25 (owner ruling E767, ratified design 2.2, 2.3 step 2 and Q3 = A):
 * the two WRITE routes of the Task Report link door, `POST /tasks/{id}/report-links`
 * and `POST /tasks/{id}/report-links/{reportId}/unlink`, in the spelling the
 * route stage folds to (Express matches case-insensitively and without strict
 * trailing slashes).
 */
const REPORT_LINK_DOOR_WRITE = /^\/tasks\/[^/]+\/report-links(?:\/[^/]+\/unlink)?$/;
export function isReportLinkDoorWrite(route: { method: string; path: string } | undefined): boolean {
  return Boolean(route && route.method.toUpperCase() === 'POST' && REPORT_LINK_DOOR_WRITE.test(normalizePathForScope(route.path)));
}

/**
 * AZ-A10 11c, shared by route admission and current-authority projection: a
 * verifier Agent's tasks:write buys only its own verify act on its bound Task.
 * One exception, on its bound Task only: the Report link door's link and
 * unlink (E767; the design gives a `verifier-agent` link standing and the
 * review-evidence unlink basis). The door's point stage asks `read`, so the
 * route is passed in to name it; the handler then decides the standing, as
 * it does for every other caller. `route` is omitted where no route exists
 * (the authority projection), which keeps the cap exactly as before there.
 */
export function verifierTaskActAllowed(
  acting: Pick<DelegationActorLink, 'kind' | 'boundTaskRole' | 'boundTaskId'> | undefined,
  target: { type: string; action: string; identifier: string } | null,
  route?: { method: string; path: string },
): boolean {
  if (acting?.kind !== 'agent' || acting.boundTaskRole !== 'verifier') return true;
  if (!target || target.type !== 'task' || target.identifier !== acting.boundTaskId) return false;
  return target.action === 'verify' || (target.action === 'read' && isReportLinkDoorWrite(route));
}
/** Explicit delegated Task ceilings for scoped lifecycle exceptions.
 * This does not confer positive object authority or change legacy Task roles. */
export function explicitTaskActionCaps(actor: AuthorizationActor, task: AuthorizationResource & { projectId?: string | null }, action: 'read' | 'write'): boolean {
  const links = actor.delegation?.links;
  const validSyntheticObo = Boolean(
    links && links.length === 2 && links[0]?.syntheticOboLink === true && links[1]?.principalId === actor.principalId,
  );
  if (!actor.authenticated || !actor.principalId || task.type !== 'task'
    || (links && links[0]?.principalId !== actor.principalId && !validSyntheticObo)) return false;
  if (!links || links.length < 2 || links[0].legacyIdentity) return true;
  if (links[0].kind === 'agent' && links[0].boundTaskId !== task.id) return false;
  return links.filter(link => link.parentPrincipalId).every(link => {
    const own = link.ownExpression;
    if (!own || (own.scopes !== 'parent' && !own.scopes.includes(action === 'write' ? 'tasks:write' : 'tasks:read'))) return false;
    // AZ-A10: an empty own() object list is capped by the bound role's
    // stored rows. This helper is only a cap, never a positive grant; the
    // authorization predicate checks the live role link and its expiry.
    const objects = ownObjectsFor(link) ?? [];
    if (objects === 'parent') return true;
    if (objects.length === 0 && link.kind === 'agent' && link.boundTaskId === task.id) {
      return action === 'read' || link.boundTaskRole === 'implementer';
    }
    return objects.some(rule => {
      if (rule.resourceType !== 'task' || !rule.verbs.some(v => grantAllows(v, action))) return false;
      switch (rule.selectorForm) {
        case 'all-of-type': return true;
        case 'exact': return rule.selectorIds.includes(task.id);
        case 'all-except': return !rule.selectorIds.includes(task.id);
        case 'all-in-project': return Boolean(task.projectId && rule.selectorIds.includes(task.projectId));
        default: return false;
      }
    });
  });
}
