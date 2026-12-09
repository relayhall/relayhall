import { grantAllows, ownObjectsFor, type AuthorizationActor, type AuthorizationResource } from './AuthorizationService';
import type { DelegationActorLink } from './AuthorizationService';
import { normalizePathForScope } from '../utils/scopeMap';
import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';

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
/**
 * TRM Shepherd execution delta v2 section 3.4 (E1190/E1194, ratified with C1):
 * a shepherd-bound Agent is a Shepherd RUN. Its acting link is the Agent
 * itself, never an Account or Connector acting for it.
 */
export function isShepherdRunLink(
  acting: Pick<DelegationActorLink, 'kind' | 'boundTaskRole'> | null | undefined,
): boolean {
  return acting?.kind === 'agent' && acting.boundTaskRole === 'shepherd';
}

/** Section 3.4.1 row 4: the only PATCH keys a Shepherd run may send. */
export const SHEPHERD_RUN_PATCH_KEYS: readonly string[] = ['autoStart', 'model', 'thinking'];
/** Section 3.4.1 row 5: the exact guidance body (the MCP `relayhall_task_guide` body). */
export const SHEPHERD_RUN_GUIDANCE_KEYS: readonly string[] = ['content', 'provenance', 'entryType', 'eventType', 'metadata'];
const SHEPHERD_RUN_READS = new Set(['GET', 'HEAD', 'OPTIONS']);

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

/** `{}` or absent. */
function emptyBody(body: unknown): boolean {
  return body === undefined || body === null || (plainObject(body) && Object.keys(body).length === 0);
}

function sameKeys(row: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(row);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(row, key));
}

/** Section 3.4.1 row 4: a non-empty subset of {autoStart, model, thinking}, each well typed. */
export function isShepherdRunPatch(body: unknown): boolean {
  if (!plainObject(body)) return false;
  const keys = Object.keys(body);
  if (keys.length === 0 || !keys.every((key) => SHEPHERD_RUN_PATCH_KEYS.includes(key))) return false;
  if ('autoStart' in body && typeof body.autoStart !== 'boolean') return false;
  if ('model' in body && (typeof body.model !== 'string' || body.model.trim().length === 0)) return false;
  if ('thinking' in body && !(TELEMETRY_REASONING_EFFORTS as readonly unknown[]).includes(body.thinking)) return false;
  return true;
}

/** Section 3.4.1 row 5: exactly the guidance body, nothing more and nothing looser. */
export function isShepherdRunGuidance(body: unknown): boolean {
  if (!plainObject(body) || !sameKeys(body, SHEPHERD_RUN_GUIDANCE_KEYS)) return false;
  const metadata = body.metadata;
  return typeof body.content === 'string' && body.content.trim().length > 0
    && body.provenance === 'authored' && body.entryType === 'guidance' && body.eventType === 'guidance'
    && plainObject(metadata) && sameKeys(metadata, ['kind']) && metadata.kind === 'guidance';
}

/**
 * Section 3.4: the default-deny act cap of a Shepherd run. Every link that is
 * not a shepherd-bound Agent passes (the cap is not its business), and a read
 * is not an act. Otherwise exactly the eight (method, path, body) targets of
 * section 3.4.1 pass, the Task being the Agent's own bound Task, and everything
 * else is refused: `/roles`, `/recover`, `/release`, `/guide`, `/claim`,
 * `/finish`, the verdict routes and every other route. It reads only the
 * Agent's own link, the method, the path and the body (section 3.4.4), so a
 * refusal says nothing about the target.
 */
export function shepherdRunActAllowed(
  acting: Pick<DelegationActorLink, 'kind' | 'boundTaskRole' | 'boundTaskId'> | null | undefined,
  request: { method: string; path: string; body?: unknown },
): boolean {
  if (!isShepherdRunLink(acting)) return true;
  const method = String(request.method || '').toUpperCase();
  if (SHEPHERD_RUN_READS.has(method)) return true;
  const bound = acting?.boundTaskId ? String(acting.boundTaskId).toLowerCase() : null;
  if (!bound) return false;
  const path = normalizePathForScope(request.path);
  const body = request.body;
  const task = `/tasks/${bound}`;
  if (method === 'POST') {
    if (path === `${task}/arm` || path === `${task}/park` || path === `${task}/rearm`) return emptyBody(body);
    if (path === `${task}/stream`) return isShepherdRunGuidance(body);
    if (path === '/principals/me/brief' || path === `${task}/brief`) return emptyBody(body);
    // Row 8: the run's usage envelopes; the telemetry route's own checks apply.
    if (path === '/telemetry/events') return true;
    return false;
  }
  if (method === 'PATCH' && path === task) return isShepherdRunPatch(body);
  return false;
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
