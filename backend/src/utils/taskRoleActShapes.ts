import { isTaskCompletionPatch, isTaskVerifierReturnPatch } from './taskLifecycle';
import { normalizePathForScope } from './scopeMap';

/**
 * Card 0e8d333e (Verifier V-62, Steering option A under E1169): the bounded
 * role scopes `tasks:shepherd` and `tasks:verify` stand in for `tasks:write`
 * at the ROUTE stage only for the acts their role performs, judged on the
 * method, the path AND the body. Before this card the substitution was judged
 * on the path alone, so a `tasks:shepherd` (or `tasks:verify`) credential with
 * no `tasks:write` reached `PATCH /tasks/{id}` with any body and the object
 * stage then judged a plain `write` (an Account-owner Connector passes it):
 * title, description, status, priority, every role profile and the roles
 * route were all writable. The shapes below are the whole allowance; anything
 * else, including a body that mixes an allowed field with any other field,
 * needs a real `tasks:write` and is refused whole before a handler runs.
 *
 * One module owns the shapes so the route stage (AuthorizationService) and
 * the point stage (sharedAuthorization's `alternativeAction`) cannot drift.
 */

/** Vocabulary5.3: park and Service reassignment are bounded Shepherd acts.
 * This classifies only the payload shape. Authority still uses the canonical
 * point predicate, and execution descriptor/invoke checks stay in the writer.
 * AZ-A10 clause 6 / E62: the assigning act carries its own date, so
 * `roleGrantExpiresAt` belongs to the reassignment shape — whoever may
 * perform the reassignment may date it. It never makes a body shepherd-shaped
 * on its own: `executionProfile` is still required. E1218: the reassignment
 * (`executionProfile`) stays a Shepherd act, and the writer still requires
 * `services:invoke` for it (PROFILE_INVOKE_REQUIRED), so a Shepherd-only
 * credential without invoke is refused there with nothing written. */
const SHEPHERD_TASK_PATCH_KEYS = new Set([
  'autoStart', 'model', 'thinking', 'effort', 'roleProfiles',
  'executionProfile', 'executionWarrantId', 'roleGrantExpiresAt',
]);

export function isShepherdTaskPatch(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.getPrototypeOf(body) !== Object.prototype) return false;
  const row = body as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.length === 0 || !keys.every((key) => SHEPHERD_TASK_PATCH_KEYS.has(key))) return false;
  if (keys.some((key) => key === 'executionWarrantId' || key === 'roleGrantExpiresAt')
    && !keys.includes('executionProfile')) {
    return false;
  }
  if ('autoStart' in row && typeof row.autoStart !== 'boolean') return false;
  if ('executionProfile' in row && (!row.executionProfile || typeof row.executionProfile !== 'object' || Array.isArray(row.executionProfile))) {
    return false;
  }
  if ('model' in row && row.model !== null && typeof row.model !== 'string') return false;
  if ('thinking' in row && row.thinking !== null && typeof row.thinking !== 'string') return false;
  if ('effort' in row && row.effort !== null && typeof row.effort !== 'string') return false;
  if ('roleProfiles' in row && !isShepherdRoleProfilesPatch(row.roleProfiles)) return false;
  return true;
}

/** Card 2686b928 round 2 (B3), E1212 item 4: through roleProfiles a Shepherd
 * may raise the implementer's model and effort only - never the Verifier's or
 * its own profile and never the Connector assignment (serviceId,
 * descriptorVersion, unitRef, options, parameters). No stored ordering of
 * models exists, so "raise" is enforced as "model/effort only", as for the
 * top-level fields. */
function isShepherdRoleProfilesPatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const roles = Object.keys(value as Record<string, unknown>);
  if (roles.length !== 1 || roles[0] !== 'implementer') return false;
  const profile = (value as Record<string, unknown>).implementer;
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return false;
  const fields = Object.keys(profile as Record<string, unknown>);
  return fields.length > 0 && fields.every((field) => field === 'model' || field === 'effort');
}

/** The guidance entry a Shepherd-only credential may append through
 * POST /tasks/{id}/stream. Card 0e8d333e, Verifier V-74 C1: EXACT, not
 * "any marker says guidance". The stream entry's type travels in four
 * type-bearing fields (`kind`, `entryType`, `eventType` and
 * `metadata.kind`); the body is guidance only when at least one is present
 * and EVERY one present is exactly `guidance`. A body that pairs a guidance
 * marker with another type (`{kind: 'guidance', eventType: 'handover.note'}`,
 * `{metadata: {kind: 'guidance'}, eventType: 'review.verdict'}`) is not
 * guidance, so without `tasks:write` it is refused whole at the route
 * stage, nothing written. relayhall_task_guide sends all four as guidance. */
const GUIDANCE_TYPE_FIELDS = ['kind', 'entryType', 'eventType'] as const;

export function isGuidanceStreamBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.getPrototypeOf(body) !== Object.prototype) return false;
  const row = body as Record<string, unknown>;
  const markers: unknown[] = GUIDANCE_TYPE_FIELDS.filter((field) => row[field] !== undefined).map((field) => row[field]);
  if (row.metadata !== undefined) {
    if (!row.metadata || typeof row.metadata !== 'object' || Array.isArray(row.metadata)) return false;
    const metadataKind = (row.metadata as Record<string, unknown>).kind;
    if (metadataKind !== undefined) markers.push(metadataKind);
  }
  return markers.length > 0 && markers.every((marker) => marker === 'guidance');
}

/** The request a route-stage role substitution is judged on. Without it no
 * role scope ever stands in for `tasks:write` (fail closed). */
export interface RouteAct {
  method: string;
  body?: unknown;
}

const TASK_PATH = /^\/tasks\/[^/]+$/;
/** Shepherd lifecycle acts with no body shape of their own. `release` is the
 * assigned Shepherd's force-release (the handler forces only for the Task's
 * own Shepherd with point `shepherd` authority; anyone else may release only
 * its own claim, which a Shepherd-only credential cannot hold). */
const SHEPHERD_POST_PATH = /^\/tasks\/[^/]+\/(?:arm|park|rearm|recover|release|guide|shepherd-recovery\/(?:ack|attempts|progress))$/;
const STREAM_PATH = /^\/tasks\/[^/]+\/stream$/;
const ROLES_PATH = /^\/tasks\/[^/]+\/roles$/;

/** TRM v1.4 Q1 B (kept by Steering, option (b) under E1169, card 0e8d333e):
 * the Shepherd may set a non-null Verifier through the roles route: a body of
 * `verifierPrincipalId` (a string) and, by AZ-A10 clause 6 ("whoever may
 * assign may date it", Steering under E1169), optionally `roleGrantExpiresAt`
 * dating THAT assignment's grant rows. The expiry is never accepted alone and
 * never beside another role's field. The handler validates the UUID, the
 * usable Verifier, the expiry value and (with S3) the profile Connector rule;
 * sharedAuthorization.shepherdRolesActRefused admits it only for the Task's
 * current Shepherd. Clearing the Verifier (null), the Shepherd field,
 * `verificationNone` and any other or additional field need `tasks:write`;
 * a mixed body is refused whole. */
const SHEPHERD_ROLES_KEYS = new Set([
  'implementerPrincipalId',
  'intendedAssigneePrincipalId',
  'implementerWarrantId',
  'verifierPrincipalId',
  'verifierWarrantId',
  'roleProfiles',
  'roleGrantExpiresAt',
]);

export function isShepherdRolesPatch(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.getPrototypeOf(body) !== Object.prototype) return false;
  const row = body as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.length === 0 || !keys.every((key) => SHEPHERD_ROLES_KEYS.has(key))) return false;
  if ('verifierPrincipalId' in row && typeof row.verifierPrincipalId !== 'string') return false;
  if ('verifierWarrantId' in row && row.verifierWarrantId !== null && typeof row.verifierWarrantId !== 'string') return false;
  if ('implementerPrincipalId' in row && row.implementerPrincipalId !== null && typeof row.implementerPrincipalId !== 'string') return false;
  if ('intendedAssigneePrincipalId' in row && row.intendedAssigneePrincipalId !== null && typeof row.intendedAssigneePrincipalId !== 'string') return false;
  if ('implementerWarrantId' in row && row.implementerWarrantId !== null && typeof row.implementerWarrantId !== 'string') return false;
  if ('roleProfiles' in row) {
    const rp = row.roleProfiles;
    if (!rp || typeof rp !== 'object' || Array.isArray(rp)) return false;
    const rpKeys = Object.keys(rp as Record<string, unknown>);
    if (rpKeys.length === 0 || !rpKeys.every((k) => k === 'implementer' || k === 'verifier')) return false;
    if ('verifier' in (rp as Record<string, unknown>)) {
      const vp = (rp as Record<string, unknown>).verifier;
      if (!vp || typeof vp !== 'object' || Array.isArray(vp)) return false;
    }
  }
  const hasRoleField = (
    'verifierPrincipalId' in row
    || 'verifierWarrantId' in row
    || 'implementerPrincipalId' in row
    || 'intendedAssigneePrincipalId' in row
    || 'implementerWarrantId' in row
    || 'roleProfiles' in row
  );
  if (!hasRoleField) return false;
  if ('roleGrantExpiresAt' in row) {
    if (typeof row.verifierPrincipalId !== 'string' && typeof row.implementerPrincipalId !== 'string') return false;
    const expiry = row.roleGrantExpiresAt;
    if (typeof expiry !== 'string' && (!expiry || typeof expiry !== 'object' || Array.isArray(expiry))) return false;
  }
  return true;
}

/** The Verifier's own acts: the reviewer run/reject/escalate, the Subtask
 * verdicts, and the Report link door (link and unlink; the handler decides
 * standing). */
const VERIFY_POST_PATH = /^\/(?:tasks\/reviewer\/[^/]+\/(?:run|reject|escalate)|tasks\/[^/]+\/subtasks\/(?:by-id\/[^/]+|\d+)\/(?:approve|reject|escalate|skip)|tasks\/[^/]+\/report-links(?:\/[^/]+\/unlink)?|tasks\/[^/]+\/verify-dispatch\/[^/]+\/(?:ack|reconcile|verdict))$/;

/** Is this request one of the Shepherd's bounded acts? */
export function isShepherdRouteAct(mountedPath: string, act: RouteAct | undefined): boolean {
  if (!act) return false;
  const path = normalizePathForScope(mountedPath);
  const method = String(act.method || '').toUpperCase();
  if (method === 'POST' && SHEPHERD_POST_PATH.test(path)) return true;
  if (method === 'POST' && STREAM_PATH.test(path)) return isGuidanceStreamBody(act.body);
  if (method === 'PATCH' && ROLES_PATH.test(path)) return isShepherdRolesPatch(act.body);
  if (method === 'PATCH' && TASK_PATH.test(path) && !isReservedTaskWord(path)) return isShepherdTaskPatch(act.body);
  return false;
}

/** Is this request one of the Verifier's verification acts? */
export function isVerifierRouteAct(mountedPath: string, act: RouteAct | undefined): boolean {
  if (!act) return false;
  const path = normalizePathForScope(mountedPath);
  const method = String(act.method || '').toUpperCase();
  if (method === 'POST' && VERIFY_POST_PATH.test(path)) return true;
  if (method === 'PATCH' && TASK_PATH.test(path) && !isReservedTaskWord(path)) return isTaskCompletionPatch(act.body) || isTaskVerifierReturnPatch(act.body);
  return false;
}

/** `/tasks/batch` and friends are collection words, not a Task. */
function isReservedTaskWord(path: string): boolean {
  return /^\/tasks\/(?:batch|reviewer|orchestration)$/.test(path);
}
