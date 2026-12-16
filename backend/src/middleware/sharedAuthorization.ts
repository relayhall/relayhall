import { pool } from '../db/connection';
import { UUID_RE } from './validate';
import { resourceAccountControl } from '../services/AccountControlService';
import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import { authorizationService, AuthorizationActor } from '../services/AuthorizationService';
import type { AuthorizationAction, AuthorizationDecision } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import type { AuthorizationListScope } from '../services/AuthorizationRepository';
import type { GrantResourceType } from '../services/GrantService';
import type { AuthorizationResource } from '../services/AuthorizationService';
import { isShepherdOnlyCredential, normalizePathForScope, requiredScopeFor, ROOT_SCOPE, scopesNamedByDenial } from '../utils/scopeMap';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { sendApiError } from '../utils/apiErrors';
import { installHumanActRefusalInterceptor } from '../utils/humanActs';
import { isBearerCredentialKind, isLoginSessionKind } from '../utils/administratorSession';
import { objectRoleService } from '../services/ObjectRoleService';
import { serviceRegistry } from '../services/ServiceRegistry';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { accessSurfaceService, type AccessLevel } from '../services/AccessSurfaceService';
import { auditService } from '../services/AuditService';
import { auditActorFromRequest } from '../utils/auditActor';
import { attachSkillRefusalAudit } from '../utils/skillRefusalAudit';
import { isTaskCompletionPatch, isTaskVerifierReturnPatch } from '../utils/taskLifecycle';
import { isGuidanceStreamBody, isShepherdRolesPatch, isShepherdTaskPatch } from '../utils/taskRoleActShapes';
import { isSupersessionLinkBody } from '../utils/reportSupersession';
import { projectOwnershipService } from '../services/ProjectOwnershipService';
import { isFullUuid, refuseMalformedPathId } from './validate';
import { charterService } from '../services/CharterService';
import { shepherdRunActAllowed, verifierTaskActAllowed } from '../services/ExplicitTaskActionCaps';
import {
  actingIsAgent, connectorHoldService, heldConnectorOf, holdMessage, holdsApplying, releaseRouteOf, type HoldRow,
} from '../services/ConnectorHoldService';
import { connectorHoldRefuses, isRunStart } from '../utils/connectorHoldClassifier';
import { gatewayClearanceRefusedBody } from '../services/gateway/GatewaySecurity';
import { isValidSubtaskId } from '../utils/taskIds';
import { toolRegistryService } from '../services/ToolRegistryService';
import type { ToolArea } from '../utils/toolAreas';

/** Audit only the named Charter approval refusal, without changing any gate
 * or resolving concealed Charter content. Request attribution is trusted. */
async function auditCharterRefusal(req: AuthRequest, mountedPath: string): Promise<void> {
  if (req.method.toUpperCase() !== 'POST') return;
  const match = /^\/projects\/([^/]+)\/charter\/approve$/.exec(normalizePathForScope(mountedPath));
  if (!match) return;
  await charterService.recordRefusedApproval(isFullUuid(match[1]) ? match[1] : null, auditActorFromRequest(req));
}

/**
 * Card 5216d735 (owner ruling E311): the `res.locals` key the point stage sets
 * when it hands `PUT /phases/:id/default-verifier` to its handler although the
 * point decision refused. The handler reads it and can only refuse: it is a
 * choice of refusal, never an admission.
 */
export const DEFAULT_VERIFIER_POINT_REFUSED = 'defaultVerifierPointRefused';

/**
 * Whether a Phase's Project lends the actor read on the Phase for the E311
 * refusal choice: read on the Project, unless the Phase is restricted (a
 * restricted Phase suppresses what its Project lends, ruling 44ee41f2). The
 * Project read is the shared predicate, never a copy.
 */
async function phaseReadableThroughProject(actor: AuthorizationActor, phaseId: string): Promise<boolean> {
  const found = await pool.query(
    'SELECT project_id::text AS project_id, restricted_access FROM phases WHERE id = $1', [phaseId]);
  const row = found.rows[0];
  if (!row || row.restricted_access) return false;
  const projectId = String(row.project_id);
  return (await authorizationRepository.authorizedIds(actor, 'project', [projectId], 'read')).has(projectId);
}

export function actorFromRequest(req: AuthRequest): AuthorizationActor {
  const isGatewayObo = req.authMethod === 'gateway_obo';
  return {
    principalId: req.principal?.id ?? null,
    handle: req.userId ?? '',
    role: isGatewayObo
      ? 'agent'
      : resolveActorRole({
          handle: req.userId ?? '',
          principalRole: req.principal?.role,
          sessionRole: req.sessionRole,
        }),
    scopes: req.scopes ?? null,
    authenticated: Boolean(req.userId),
    authMethod: req.authMethod ?? null,
    ...(isGatewayObo ? { suppressAdministratorArm: true } : {}),
    // AZ-S3: the middleware-resolved delegation chain rides into every
    // authorization decision so the SQL chain intersection is live.
    delegation: req.delegationLinks && req.delegationLinks.length > 1
      ? { links: req.delegationLinks }
      : null,
  };
}

/** Every protected route passes this shared ceiling before its handler. Row-
 * bearing handlers then call the same service with their ResourceRef. */
export const POINT_RESOURCE_ROUTE_TYPES: Record<string, GrantResourceType> = {
  tasks: 'task',
  projects: 'project',
  phases: 'phase',
  reports: 'report',
  skills: 'skill',
  personalities: 'personality',
  services: 'service',
};

const NON_OBJECT_SEGMENTS = new Set([
  'filter-options', 'board', 'current', 'next', 'notifications', 'auto-archive',
  'stats', 'batch', 'operating-contract',
  // Candidate A2 collection routes (design 986be411 §4; review d2ed1775 B1) + 5.4 bulk-unarchive:
  // collection surfaces, not point resources — without this the
  // classifier synthesizes a Task id 'ids'/'bulk-archive'/'bulk-unarchive' and 404s them.
  'ids', 'bulk-archive', 'bulk-unarchive',
  // Candidate A3 scale-read collection routes (design 986be411 §5).
  'aggregates', 'graph', 'activity',
  // Task-activity contract v2 (card 62fc7bef): a collection read beside
  // /activity; without this the classifier synthesizes a Task id 'agent-writes'.
  'agent-writes',
  // Telemetry design v3 section 4.3 (E961): the session-activity collection
  // read beside /activity and /agent-writes.
  'session-activity',
  // PAK-R1 admin-only Reports access dry-run collection endpoints.
  'access-dry-run', 'access-preview',
]);

const GATEWAY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isGatewayUuidSegment(seg: string | undefined): boolean {
  if (!seg) return false;
  return GATEWAY_UUID_RE.test(seg) && !NON_OBJECT_SEGMENTS.has(seg.toLowerCase());
}

/**
 * Exact 30 REST OBO doors (F8 §2.7.3: 24 read + 6 write).
 */
export function isGatewayOboRestPathAllowed(method: string, mountedPath: string): boolean {
  const upper = method.toUpperCase();
  const clean = normalizePathForScope(mountedPath).replace(/\/+$/, '') || '/';
  const rawParts = clean === '/' ? [] : clean.slice(1).split('/');
  const parts: string[] = [];
  for (const part of rawParts) {
    try {
      parts.push(decodeURIComponent(part));
    } catch {
      return false;
    }
  }
  const [p0, p1, p2, p3, p4, p5] = parts;
  if (upper === 'GET') {
    if (parts.length === 1) {
      return p0 === 'projects' || p0 === 'phases' || p0 === 'tasks' || p0 === 'reports'
        || p0 === 'knowledge-sources' || p0 === 'knowledge-contents' || p0 === 'knowledge-notes';
    }
    if (parts.length === 2) {
      if (p0 === 'principals' && p1 === 'me') return true;
      if (p0 === 'tasks' && p1 === 'graph') return true;
      if ((p0 === 'projects' || p0 === 'phases' || p0 === 'tasks' || p0 === 'reports') && isGatewayUuidSegment(p1)) return true;
      return false;
    }
    if (parts.length === 3) {
      if (p0 === 'principals' && p1 === 'me' && p2 === 'effective-access') return true;
      if (p0 === 'notifications' && p1 === 'actions' && p2 === 'owner') return true;
      if (p0 === 'projects' && isGatewayUuidSegment(p1) && (p2 === 'context' || p2 === 'resources')) return true;
      if (p0 === 'tasks' && isGatewayUuidSegment(p1) && (p2 === 'timeline' || p2 === 'stream' || p2 === 'reports' || p2 === 'references')) return true;
      return false;
    }
    if (parts.length === 4) {
      if (p0 === 'projects' && isGatewayUuidSegment(p1) && p2 === 'resources' && isGatewayUuidSegment(p3)) return true;
      if (p0 === 'tasks' && isGatewayUuidSegment(p1) && p2 === 'reports' && isGatewayUuidSegment(p3)) return true;
      return false;
    }
    return false;
  }
  if (upper === 'POST') {
    if (parts.length === 1 && (p0 === 'knowledge-queries' || p0 === 'reports')) return true;
    if (parts.length === 3 && p0 === 'tasks' && isGatewayUuidSegment(p1) && (p2 === 'stream' || p2 === 'reports')) return true;
    return false;
  }
  if (upper === 'PATCH') {
    if (parts.length === 2 && p0 === 'reports' && isGatewayUuidSegment(p1)) return true;
    if (parts.length === 6 && p0 === 'tasks' && isGatewayUuidSegment(p1) && p2 === 'subtasks' && p3 === 'by-id'
      && isValidSubtaskId(p4) && (p5 === 'text' || p5 === 'status')) return true;
    return false;
  }
  return false;
}

function installGatewayOboRefusalInterceptor(res: Response): void {
  const marker = '__gatewayOboRefusalInstalled';
  if ((res as any)[marker]) return;
  (res as any)[marker] = true;
  const origJson = res.json.bind(res);
  res.json = function gatewayOboJson(body: any): Response {
    const status = res.statusCode || 200;
    const isTaskReportRouteRequired = Boolean(body && typeof body === 'object' && body.code === 'TASK_REPORT_ROUTE_REQUIRED');
    if (status === 403 || status === 404 || isTaskReportRouteRequired) {
      res.status(403);
      return origJson(gatewayClearanceRefusedBody());
    }
    return origJson(body);
  };
}

export function allowGatewayOboDoor(req: AuthRequest, res: Response, next: NextFunction): void {
  if (req.authMethod !== 'gateway_obo') {
    next();
    return;
  }
  const mountedPath = `${req.baseUrl || ''}${req.path}`;
  if (!isGatewayOboRestPathAllowed(req.method, mountedPath)) {
    res.status(403).json(gatewayClearanceRefusedBody());
    return;
  }
  installGatewayOboRefusalInterceptor(res);
  next();
}

export interface PointAuthorizationTarget {
  alternativeAction?: 'shepherd';
  type: GrantResourceType;
  identifier: string;
  action: AuthorizationAction;
}

/**
 * `queryable` is where the ONE SQL adapter below runs: omitted, the pool, as
 * before. The Report collection reads pass their own executor, a read-only
 * transaction with JIT off (row 2086773, `ReportVisibility.reportRead`); the
 * statement is the same either way.
 */
export async function filterAuthorizedResources<T>(
  req: AuthRequest,
  action: AuthorizationAction,
  values: T[],
  resourceFor: (value: T) => AuthorizationResource,
  queryable?: AuthorizationQueryable,
): Promise<T[]> {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const entries = values.map((value) => ({ value, resource: resourceFor(value) }));
  const allowedKeys = new Set<string>();
  const pending = new Map<GrantResourceType, string[]>();

  for (const entry of entries) {
    // Root/administrator and genuinely materialized rows can resolve without
    // another query. Every unresolved row is grouped into the ONE SQL adapter
    // below; list size never becomes an authorization-query count.
    const materialized = authorizationService.authorizeResource(actor, action, entry.resource, []);
    const key = `${entry.resource.type}:${entry.resource.id}`;
    if (materialized.allowed) {
      allowedKeys.add(key);
      continue;
    }
    const ids = pending.get(entry.resource.type) ?? [];
    ids.push(entry.resource.id);
    pending.set(entry.resource.type, ids);
  }

  await Promise.all([...pending.entries()].map(async ([type, ids]) => {
    const authorized = queryable
      ? await authorizationRepository.authorizedIds(actor, type, ids, action, queryable)
      : await authorizationRepository.authorizedIds(actor, type, ids, action);
    for (const id of authorized) allowedKeys.add(`${type}:${id}`);
  }));

  return entries
    .filter(({ resource }) => allowedKeys.has(`${resource.type}:${resource.id}`))
    .map(({ value }) => value);
}

/**
 * The row-form narrowing bound to ONE request, as a value.
 *
 * `filterAuthorizedResources` needs the request, which is why the services
 * that count Tasks for a surface — project statistics, the task distribution —
 * had no way to narrow and simply did not (card 72258a60's census). Handing
 * them the request would put middleware inside a service; handing them THIS
 * gives them the same decision as a REQUIRED parameter, so a caller that
 * forgets it fails to compile, and the service stays ignorant of Express.
 */
export type AuthorizedTaskNarrowing = <T>(
  rows: T[],
  idOf: (row: T) => string,
) => Promise<T[]>;

export function authorizedTaskNarrowing(req: AuthRequest): AuthorizedTaskNarrowing {
  return <T>(rows: T[], idOf: (row: T) => string): Promise<T[]> =>
    filterAuthorizedResources(req, 'read', rows, (row) => ({ type: 'task', id: idOf(row) }));
}

/**
 * A query executor a decision may run on - the pool, or an OPEN TRANSACTION.
 * Same shape and same reason as `AuthorizationRepository`'s `queryable`
 * (RH-P3.AZ-S7): a write path decides on its OWN client, so the decision is
 * part of the transaction that performs the write rather than a separate
 * observation beside it.
 */
export type AuthorizationQueryable = {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
};

/**
 * The TARGET Project of a write, RESOLVED and DECIDED in one act.
 *
 * `POST /tasks` accepted a `project` and carried it straight into the INSERT
 * (card `9c177e6a`): `TaskManagerDB.resolveProjectId` turned a name or a UUID
 * into a `project_id` and nothing anywhere asked whether the caller could
 * reach that Project, so an outsider to a PRIVATE Project could put a Task
 * inside it - and `PATCH /tasks/:id` and `PATCH /tasks/batch` could move one
 * into it, through the same helper.
 *
 * Three things about the shape, each of them load-bearing:
 *
 *  1. It is a REQUIRED parameter of every path that writes `tasks.project_id`.
 *     Handing those services the request would put middleware inside a
 *     service; handing them THIS gives them the same decision every read
 *     surface makes, and a create path that forgets it fails to COMPILE. It is
 *     the `AuthorizedTaskNarrowing` shape above (card `72258a60`) at the point
 *     altitude. In particular the decision is NOT derived from the `TaskActor`
 *     the write already carries: that parameter is OPTIONAL, and its
 *     `authorization` field falls back to `SYSTEM_AUTHORIZATION_ACTOR`, which
 *     holds `root` - deriving it there would fail OPEN for exactly the callers
 *     that forgot to supply one.
 *
 *  2. It RESOLVES as well as decides, and returns ONE value for both refusals.
 *     "No such Project" and "no such Project FOR YOU" are not two outcomes a
 *     later branch has to remember to fold together - they are the same
 *     `null`, so the house rule (unreadable and absent are indistinguishable;
 *     AUTHZ `4d961e37` par.9.6, the 44d1bf89 rule) holds by construction
 *     rather than by discipline. Resolution runs the SAME query the point
 *     stage resolves a Project with (`AuthorizationRepository.resolve`:
 *     `id::text = $1 OR name = $1`, `LIMIT 2` and an exact-count test), so a
 *     Project addressable at `GET /projects/:id` is addressable here, one that
 *     is not is not, and an AMBIGUOUS identifier resolves to nothing rather
 *     than to whichever row sorted first.
 *
 *  3. The action is `read`, not `write`. The visibility arms of the shared
 *     predicate apply to `read` alone, so requiring `write` would mean only a
 *     Project's owner, an administrator or a grantee could file a Task in a
 *     SHARED Project - a policy change nobody ratified. What the card names is
 *     the outsider to a PRIVATE Project, and readability is exactly the line
 *     that separates them.
 */
export type AuthorizedProjectTarget = (
  nameOrId: string,
  queryable: AuthorizationQueryable,
) => Promise<string | null>;

export function authorizedProjectTarget(req: AuthRequest): AuthorizedProjectTarget {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  return async (nameOrId, queryable) => {
    const found = await queryable.query(
      'SELECT id::text AS id FROM projects WHERE id::text = $1 OR name = $1 ORDER BY id LIMIT 2',
      [nameOrId],
    );
    if (found.rows.length !== 1) return null;
    const projectId = String(found.rows[0].id);
    const authorized = await authorizationRepository.authorizedIds(
      actor, 'project', [projectId], 'read', queryable,
    );
    return authorized.has(projectId) ? projectId : null;
  };
}

export type AuthorizedParentTarget = (
  parentId: string,
  queryable: AuthorizationQueryable,
) => Promise<string | null>;

/**
 * Card 1aeae416 (V-92 integrity & concealment): naming a non-null `parentId`
 * on POST /tasks or PATCH /tasks/:id requires the parent row to exist AND
 * be readable to the caller on the same write transaction. Missing and
 * unreadable parents both resolve to null (404 PARENT_TASK_NOT_FOUND).
 */
export function authorizedParentTaskTarget(req: AuthRequest): AuthorizedParentTarget {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  return async (parentId, queryable) => {
    const normalized = parentId.trim().toLowerCase();
    if (!UUID_RE.test(normalized)) return null;
    const found = await queryable.query(
      'SELECT id::text AS id FROM tasks WHERE id = $1 LIMIT 1',
      [normalized],
    );
    if (found.rows.length !== 1) return null;
    const resolvedId = String(found.rows[0].id);
    const authorized = await authorizationRepository.authorizedIds(
      actor, 'task', [resolvedId], 'read', queryable,
    );
    return authorized.has(resolvedId) ? resolvedId : null;
  };
}

/**
 * PAK-R1 (Q14 ★A, §3.2): Filing a Report into a Project (POST /reports or
 * PATCH /reports/:id changing project_id) requires Project WRITE on that
 * Project, decided in the same transaction as the write. Unreadable,
 * unwritable and absent Projects all resolve to null (404 PROJECT_NOT_FOUND).
 */
export function authorizedReportProjectTarget(req: AuthRequest): AuthorizedProjectTarget {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  return async (nameOrId, queryable) => {
    const found = await queryable.query(
      'SELECT id::text AS id FROM projects WHERE id::text = $1 OR name = $1 ORDER BY id LIMIT 2',
      [nameOrId],
    );
    if (found.rows.length !== 1) return null;
    const projectId = String(found.rows[0].id);
    const authorized = await authorizationRepository.authorizedIds(
      actor, 'project', [projectId], 'write', queryable,
    );
    return authorized.has(projectId) ? projectId : null;
  };
}

/**
 * The SAME decision `filterAuthorizedResources` makes row by row, in the form
 * a PAGINATED list query must carry in its own WHERE.
 *
 * Both forms resolve the actor identically (`req.authorizationActor` first, so
 * the middleware's already-built actor is reused), so the row form and the
 * query form cannot drift on who is asking. A route reaches for this one when
 * it reports a TOTAL: see `AuthorizationRepository.listScope`.
 */
export function authorizedListScope<T extends GrantResourceType>(
  req: AuthRequest,
  type: T,
  action: AuthorizationAction,
): AuthorizationListScope<T> {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  return authorizationRepository.listScope(actor, type, action);
}

// The bounded Shepherd body shapes live in one module shared with the route
// stage (card 0e8d333e), so the two stages cannot drift.
export { isShepherdTaskPatch };
export function pointAuthorizationTarget(method: string, mountedPath: string, body?: unknown): PointAuthorizationTarget | null {
  const segments = mountedPath.split('?')[0].replace(/\/{2,}/g, '/').split('/').filter(Boolean);
  // Express routes with `caseSensitive:false` and `strict:false`, so
  // `/tasks/x/access`, `/tasks/x/ACCESS` and `/TASKS/x/access/` all reach the
  // SAME handler. `scopeMap.normalizePathForScope` folds the spelling for
  // exactly this reason (scopeMap.ts:155-167) — the ROUTE stage has been
  // immune since A12. The OBJECT stage never was, and that asymmetry was a
  // hole, not a nicety (review 66281121 finding 2): `/TASKS/x` matched no
  // family and got NO object authorization at all, and `/tasks/x/ACCESS`
  // classified as the generic `write` instead of the `admin` the canonical
  // spelling requires — so a Task-write authority reached a policy surface
  // that demands Task-admin authority.
  //
  // Only the ROUTE WORDS fold, and the identifier VALUE never does: a Project
  // or Skill is addressable by name and a name is caller data, so the string
  // handed to `resolve` keeps its original case.
  //
  // The COLLECTION-WORD test folds as well (review cf04a642 finding 1). It is
  // the same question — "is this segment a fixed route word?" — and leaving it
  // case-sensitive left `/tasks/FILTER-OPTIONS` classified as a Task id while
  // `/tasks/filter-options` was correctly recognised as a collection. The
  // residual cost is stated rather than hidden: an object whose NAME equals a
  // collection word (a Project literally called `Stats`) gets no point stage,
  // at EVERY spelling — which is exactly what it already got at the canonical
  // lowercase one. `NON_OBJECT_SEGMENTS` being one flat list across families
  // is that pre-existing namespace hazard; making it family-aware is a
  // separate card, not a spelling repair.
  const routeWords = segments.map((segment) => segment.toLowerCase());
  const type = POINT_RESOURCE_ROUTE_TYPES[routeWords[0]];
  if (!type) return null;

  let identifierIndex = 1;
  if (routeWords[0] === 'tasks' && (routeWords[1] === 'reviewer' || routeWords[1] === 'orchestration')) {
    identifierIndex = 2;
  }
  if (type === 'service' && (routeWords[1] === 'selectability' || routeWords[1] === 'execution-choices') && routeWords[2] === 'settings') return null;
  const identifier = segments[identifierIndex];
  if (!identifier || NON_OBJECT_SEGMENTS.has(routeWords[identifierIndex])) return null;

  const upperMethod = method.toUpperCase();
  const tail = routeWords.slice(2);
  let action: AuthorizationAction;
  if (upperMethod === 'GET') action = 'read';
  else if (upperMethod === 'DELETE') action = 'admin';
  else if (type === 'task' && upperMethod === 'PATCH' && segments.length === 2 && (isTaskCompletionPatch(body) || isTaskVerifierReturnPatch(body))) action = 'verify';
  // Review fix RF-2, owner ruling E762: recording a review-evidence
  // supersession link (a Task Reference carrying metadata.supersedesReportId)
  // is a VERIFY act, not a Task write: the Task's Verifier or the account
  // owner/Main only. The handler repeats the exact rule under the write.
  else if (type === 'task' && upperMethod === 'POST' && tail.length === 1 && tail[0] === 'references'
    && isSupersessionLinkBody(body)) action = 'verify';
  else if (type === 'task' && tail[0] === 'native-reviews') action = 'read'; // Handler applies current Verifier/Shepherd and Service authority.
  else if (type === 'task' && tail[0] === 'native-executions') action = 'read'; // Handler checks current implementation owner/assignment or bounded Shepherd recovery.
  // Card f3322b25 (E767, design section 2.7): the Report link door. One
  // action cannot say "write or shepherd or verify", so the point stage asks
  // `read` (an unreadable Task is concealed as not-found) and the handler
  // decides link and unlink standing, as native-reviews does.
  else if (type === 'task' && (tail[0] === 'report-links' || tail[0] === 'content-confirm')) action = 'read';
  else if (type === 'task' && (tail[0] === 'review-controls' || tail[0] === 'stuck-escalations' || tail[0] === 'review-limit' || tail[0] === 'resume')) action = 'read';
  else if (type === 'task' && upperMethod === 'GET' && tail.length === 1 && tail[0] === 'shepherd-recovery') action = 'read';
  else if (type === 'task' && upperMethod === 'POST' && tail.length === 2 && tail[0] === 'shepherd-recovery' && (tail[1] === 'ack' || tail[1] === 'attempts')) action = 'shepherd';
  else if (type === 'task' && upperMethod === 'POST' && tail.length === 2 && tail[0] === 'shepherd-recovery' && tail[1] === 'progress') action = 'verify';
  else if (type === 'task' && tail[0] === 'verify-dispatch' && upperMethod === 'GET' && tail.length === 1) action = 'read';
  else if (type === 'task' && tail[0] === 'verify-dispatch' && upperMethod === 'POST' && tail.length === 3 && (tail[2] === 'ack' || tail[2] === 'verdict' || tail[2] === 'reconcile')) action = 'verify';
  else if (type === 'task' && tail[0] === 'verify-dispatch') action = 'write';
  else if (type === 'service' && (tail[0] === 'selectability' || tail[0] === 'automation-mark')) action = 'read';
  // Runner identity A-7: the handler decides the Connector, its owner or an administrator.
  else if (type === 'service' && tail.length === 1 && tail[0] === 'invoker-disclosure') action = 'read';
  // Card e8abb985 OL-4: the bulk remap reads the Connector (an unreadable one is
  // concealed as not-found); every item is decided by its own writer in the handler.
  else if (type === 'service' && upperMethod === 'POST' && tail.length === 2 && tail[0] === 'drift' && tail[1] === 'remap') action = 'read';
  else if (tail.includes('prompt') || tail.includes('brief')) action = 'read';
  else if (type === 'task' && upperMethod === 'PUT' && tail.length === 1 && tail[0] === 'account-owner') action = 'admin';
  else if (type === 'project' && upperMethod === 'PUT'
    && tail.length === 1 && tail[0] === 'owner') action = 'admin';
  // Card d67e6990: the Skill owner assignment is the admin action on the Skill.
  else if (type === 'skill' && upperMethod === 'PUT'
    && tail.length === 1 && tail[0] === 'owner') action = 'admin';
  // Card 41e24358 (check F2): the default Verifier is NOT the admin-action
  // class, which would refuse the person owner at the role ceiling. The point
  // stage asks `write` (the owner arm admits the person owner; a Phase
  // resolves to its Project's owner) and the handler applies the real gate.
  else if ((type === 'project' || type === 'phase') && upperMethod === 'PUT'
    && ((tail.length === 1 && (tail[0] === 'default-verifier' || tail[0] === 'default-shepherd'))
      || (tail.length === 2 && tail[0] === 'default-role-profiles'))) action = 'write';
  else if ((type === 'project' || type === 'phase') && upperMethod === 'PUT'
    && tail.length === 1 && tail[0] === 'default-worker') action = 'write';
  else if (type === 'project' && upperMethod === 'POST'
    && tail.length === 2 && tail[0] === 'charter' && tail[1] === 'approve') action = 'write';
  // Card c3853d59 (E832): the Phase reorder proves Project READ here, so an
  // unreadable Project is concealed; the act's authority is the Phase write
  // the handler checks on every Phase it moves (PhaseService.reorder), the
  // same authority PATCH /phases/{id} asks of one Phase.
  else if (type === 'project' && upperMethod === 'POST'
    && tail.length === 2 && tail[0] === 'phases' && tail[1] === 'reorder') action = 'read';
  else if (routeWords.includes('reviewer') || tail.includes('approve') || tail.includes('reject') || tail.includes('escalate')
    || (type === 'task' && tail.includes('subtasks') && tail.includes('skip'))
    || (type === 'task' && tail.length === 1 && tail[0] === 'success-criteria')
    || (type === 'task' && body && typeof body === 'object' && !Array.isArray(body) && (
      (upperMethod === 'PATCH' && tail[0] === 'subtasks' && tail[tail.length - 1] === 'status'
        && (body as any).status === 'completed' && (body as any).completionMode !== 'owner')
      || (upperMethod === 'PUT' && tail[0] === 'subtasks' && (tail.length === 2 || (tail.length === 3 && tail[1] === 'by-id'))
        && ((body as any).status === 'completed' || (body as any).completed === true))
    ))) action = 'verify';
  else if (tail.includes('roles') || (type === 'task' && upperMethod === 'POST' && tail.length === 1 && (tail[0] === 'rearm' || tail[0] === 'guide'))) action = 'shepherd';
  else if (tail.includes('access')) action = 'admin';
  else if (tail.includes('claim')) action = 'claim';
  // RH-P3.C3: `finish` was declared in AuthorizationService — claimant arm,
  // `write`-verb grant mapping, the lot — and no branch here ever produced
  // it, so POST /tasks/{id}/finish classified as generic `write` and the
  // shared predicate never evaluated the act it has a name for. The gap
  // mattered: `write` is refused for the Verifier arm too, so the route
  // ceiling happened to hold, but only by accident of the fallthrough, and
  // any future widening of `write` would have silently widened finishing.
  // Strategy 4e40f06f §2.6.4 (lifecycle moves belong to the claimant) via
  // Phase 2's no-route-bypasses-the-predicate rule.
  else if (tail.includes('finish')) action = 'finish';
  // RH-P3.C3: one-click meltdown recovery is the shepherd's single
  // operation (§2.6.4, RATIFIED 2026-08-02 — C4): force-release + reassign,
  // seeded from the last good report. It is shepherd authority, not the
  // claimant's `release`, so it classifies as `shepherd` — the same action
  // the role-assignment surface uses.
  else if (type === 'report' && upperMethod === 'POST' && tail.length === 1 && tail[0] === 'restore') action = 'read';
  else if (tail.includes('recover')) action = 'shepherd';
  else if (tail.includes('release')) action = 'release';
  else action = 'write';
  const hasShepherdAlternative = type === 'task' && (
    (upperMethod === 'PATCH' && segments.length === 2 && isShepherdTaskPatch(body))
    || (upperMethod === 'POST' && tail.length === 1 && (tail[0] === 'arm' || tail[0] === 'park'))
    || (upperMethod === 'POST' && tail.length === 1 && tail[0] === 'stream' && isGuidanceStreamBody(body))
    || (upperMethod === 'POST' && tail.length === 2 && tail[0] === 'shepherd-recovery' && tail[1] === 'progress')
  );
  return { type, identifier: decodeURIComponent(identifier), action,
    ...(hasShepherdAlternative ? { alternativeAction: 'shepherd' as const } : {}) };
}


/**
 * ── THE THIRD STAGE: the Access-surface arm (SETGOV) ────────────────────────
 *
 * Design `7a9317b2` v3.3 §3.3; AUTHZ amendment **AZ-A5** (`4d961e37`) clauses
 * 2-5; acceptance annex `85a2218d` D6, D10, D15, D16, D17, D21.
 *
 * It runs INSIDE the route-ceiling stage, strictly AFTER that stage has
 * refused, and in this order and no other:
 *
 *   1. the existing route decision                       (already run, refused)
 *   2. `required !== 'root'`               -> refuse, unchanged  (D16, T5)
 *   3. resolve at most ONE Access surface                        (D15)
 *   4. non-`governable`                    -> refuse, unchanged  (I2, I3, D10)
 *   5. `origin === 'core'` + not a login session -> refuse       (I6, D17)
 *   6. the arm yields none | use | configure
 *   7. the family test, and the refusal shape
 *
 * Step 2 is why an Access bundle can never buy a scope: control returns before
 * resolution is even attempted for any scope-gated family, so the class of
 * defect where an access level silently confers `tasks:admin` is
 * UNREPRESENTABLE rather than refused (annex D16 is the runtime control).
 */

/** The invocation record now belongs to the ARM, which emits it at the position
 * the clauses put it (round-1 review P4). Re-exported here so every existing
 * consumer of the prefix keeps its import and D16 keeps one spelling. */
export { SURFACE_ARM_TRACE_PREFIX } from '../services/AccessSurfaceService';

async function recordSurfaceRefusal(
  req: AuthRequest,
  surfaceKey: string,
  level: AccessLevel,
  refusal: string,
  family: 'read' | 'write' | null,
): Promise<void> {
  // Design §3.6: every refusal on a governable family is auditable with the
  // surface key and the COMPUTED LEVEL. `<object>.refused` is the ledger's
  // established denial spelling (`legacy.refused` in GrantService,
  // `${surface}.refused` in routes/warrants.ts) under 087's free-form CHECK, so
  // no schema change and no new convention.
  await auditService.record({
    action: 'surface.refused',
    actor: auditActorFromRequest(req),
    outcome: 'denied',
    resourceType: 'route',
    resourceId: null,
    metadata: {
      surfaceKey,
      accessLevel: level,
      family,
      refusal,
      method: req.method,
      path: normalizePathForScope(`${req.baseUrl || ''}${req.path}`),
    },
    // A ledger that is down must not turn a REFUSAL into a 500 — the caller is
    // refused either way, which is the safe direction. But it must not be
    // SILENT: round 1 of this candidate's review showed that a swallowed write
    // leaves §3.6's audit assertion measuring rows that happen to exist rather
    // than the refusals that happened (regression `e776b244`), and the same
    // swallow had already hidden a CHECK violation on the sibling act.
  }).catch((error) => logCaughtFailure('[SurfaceArm] refusal audit not written:', error));
}

/**
 * Returns true when the request may continue to the point stage. When it
 * returns false the response has already been sent.
 *
 * `routeDenial` is the route ceiling's own reason (`authorizeRoute().denial`).
 * It is optional so every caller that does not pass it keeps the bare refusal.
 */
export async function evaluateSurfaceStage(
  req: AuthRequest,
  res: Response,
  mountedPath: string,
  required: ReturnType<typeof requiredScopeFor>,
  routeDenial?: AuthorizationDecision['denial'],
): Promise<boolean> {
  const refuseUnchanged = (): boolean => {
    // Same status, code and text as ever. When the ceiling refused because the
    // credential lacks the route's scope, the scope it checked rides along as
    // structured data (`details.requiredScopes`) so a caller - the MCP layer in
    // particular - can name the REAL scope instead of guessing one. It is the
    // route's own requirement, never what the credential holds, and it is
    // absent for every other cause.
    const requiredScopes = scopesNamedByDenial(required, routeDenial);
    sendApiError(
      res, 403, 'FORBIDDEN', 'This identity is not authorized for the requested operation',
      undefined, requiredScopes ? { requiredScopes } : undefined,
    );
    return false;
  };

  // 2. The arm is NEVER consulted for a scope-gated route.
  if (required !== ROOT_SCOPE) return refuseUnchanged();

  const surfaces = await accessSurfaceService.listSurfaces();
  const surface = accessSurfaceService.resolveSurface(surfaces, mountedPath);

  // 3/4. No surface, or a `locked` / `always-self` surface: the arm is not
  //      consulted and the ratified gate decides, exactly as it does today.
  if (!surface || surface.governance !== 'governable') return refuseUnchanged();

  // 4b/5/6/7 are `accessSurfaceService.armDecision` (card `d0f030a9`): the
  // Settings shell asks the SAME function whether to render a navigation
  // entry, so the gate and the menu cannot come to disagree about what a
  // session may reach. The clause ORDER is unchanged and lives there; this
  // stage keeps what is its own — the audit write and the response shape.
  const family = accessSurfaceService.familyClassFor(surface, req.method, mountedPath);
  const decision = await accessSurfaceService.armDecision(
    { principalId: req.principal?.id ?? null, authMethod: req.authMethod },
    surface,
    family,
    undefined,
    // The mounted path is what the invocation record names, and passing it is
    // what marks this call a REQUEST rather than a menu question (P4).
    mountedPath,
  );

  if (decision.admitted) return true;

  switch (decision.refusal) {
    // 4b. The audited denial that names the surface and the arm. Written
    //     BEFORE the level is computed, so a row naming an authority-mutation
    //     surface confers nothing however it got into the store.
    case 'AUTHORITY_MUTATION_SURFACE':
    // 5. The authentication-kind refusal (I6), audited on the same shape.
    case 'AUTHENTICATION_KIND':
      await recordSurfaceRefusal(req, surface.key, decision.level, decision.refusal, null);
      return refuseUnchanged();

    // 3/4 and 6: the arm was not consulted, or the path is on no declared
    //     family. The ratified gate's own refusal, unaudited by this stage
    //     exactly as before — nothing about the surface was decided.
    case 'NOT_GOVERNABLE':
    case 'FAMILY_UNDECLARED':
      return refuseUnchanged();

    // 7. 404 on a read family — the 44d1bf89 concealment pattern (§9.6), so a
    //    Group at `none` cannot map a deployment by probing.
    case 'SURFACE_CONCEALED':
      await recordSurfaceRefusal(req, surface.key, decision.level, 'SURFACE_CONCEALED', family);
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return false;

    // 7. 403 NAMING THE SURFACE on a write family of a surface the caller may
    //    read, because concealment there presents as a broken save.
    case 'SURFACE_LEVEL_INSUFFICIENT':
      await recordSurfaceRefusal(req, surface.key, decision.level, 'SURFACE_LEVEL_INSUFFICIENT', family);
      sendApiError(
        res,
        403,
        'SURFACE_LEVEL_INSUFFICIENT',
        `Changing '${surface.label}' requires the access level configure on that Access surface; this identity holds ${decision.level}`,
      );
      return false;
  }

  // `refusal` is exhausted above and `admitted` returned before it. A verdict
  // this stage cannot read is a refusal, never a fallthrough into the handler.
  return refuseUnchanged();
}

/**
 * Card bc847bd0, owner ruling E159 ("refuse names"): a Project is addressed by
 * its id.
 *
 * The point stage resolves a Project by NAME as well as by id
 * (`AuthorizationRepository.resolve`), so a Project's name in the path passed
 * it and reached about twenty handlers that read `projects.id` as a uuid
 * (500), and the owner paths read it before the route ceiling (503). A path
 * Project id that is not a full UUID is refused here, BEFORE ANYTHING READS
 * IT, with 400 INVALID_PROJECT_ID. No name is resolved to an id.
 *
 * Where it answers. The route ceiling and the Access-surface arm read no
 * Project, so a caller they refuse outright keeps their refusal (403), exactly
 * as it gets for any id. Two arms admit a caller only by READING the Project -
 * the owner-change path and the account-owner arm - so for a caller one of
 * them could admit, the only answer that reads nothing is the shape refusal.
 *
 * Returns true when the response has been sent.
 */
async function refuseMalformedProjectId(
  req: AuthRequest,
  res: Response,
  actor: AuthorizationActor,
  mountedPath: string,
  required: ReturnType<typeof requiredScopeFor>,
  ownerChange: boolean,
): Promise<boolean> {
  const target = pointAuthorizationTarget(req.method, mountedPath, req.body);
  if (!target || target.type !== 'project' || isFullUuid(target.identifier)) return false;
  const ceiling = authorizationService.authorizeRoute(actor, required);
  const readingArm = ownerChange || (target.action === 'admin' && Boolean(req.principal?.id)
    && authorizationService.authorizeRoute(actor, 'projects:write').allowed);
  if (!ceiling.allowed && !readingArm) {
    try {
      await auditCharterRefusal(req, mountedPath);
      if (!await evaluateSurfaceStage(req, res, mountedPath, required, ceiling.denial)) return true;
    } catch {
      sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Authorization could not be evaluated');
      return true;
    }
  }
  await auditCharterRefusal(req, mountedPath);
  refuseMalformedPathId(res, 'INVALID_PROJECT_ID', 'project',
    'Address a Project by its id; GET /projects lists the Projects you can read, with their ids');
  return true;
}

/**
 * THE CONNECTOR HOLD GATE (the Budgets design, owner ruling E492, section
 * 3.1). A request is held when its chain carries a Connector link (`kind =
 * 'service'` with a parent) and that Connector has a hold IN FORCE that
 * applies to the acting link (every hold for an Agent; a hold that is not
 * agents-only for the Connector's own token). Login sessions, an Account's own
 * bearer, API keys and legacy identities carry no such link and are never
 * held. What a held caller may still do is `connectorHoldRefuses`, the one
 * classifier. The gate only ever REFUSES: it never grants or widens anything,
 * and its answer names no object, so a concealed not-found stays concealed.
 *
 * The hold read is MEMOISED on the request (the four `/tasks` mounts run this
 * middleware up to four times for one request and read it once). A failed read
 * lets the request pass (C3, fail open) and is logged.
 */
const CONNECTOR_HOLD_MEMO = Symbol('connectorHoldMemo');
type ConnectorHoldMemo = Promise<HoldRow[] | null>;

/** The Connector this request could be held as: ONLY its delegation chain's Connector link, never the principal itself. */
function connectorHoldSubjectOf(req: AuthRequest): string | null {
  return heldConnectorOf(req.delegationLinks);
}

export function connectorHoldsFor(req: AuthRequest): ConnectorHoldMemo {
  const holder = req as AuthRequest & { [CONNECTOR_HOLD_MEMO]?: ConnectorHoldMemo };
  const memo = holder[CONNECTOR_HOLD_MEMO];
  if (memo) return memo;
  const connectorId = connectorHoldSubjectOf(req);
  const read: ConnectorHoldMemo = connectorId
    ? connectorHoldService.holdsInForceForConnector(connectorId).catch((err: unknown) => {
      // A warning, not a refusal: the request passes, so no envelope carries an id.
      logCaughtWarning('[Connector hold] hold read failed; the request passes (fail open)', err);
      return null;
    })
    : Promise.resolve(null);
  holder[CONNECTOR_HOLD_MEMO] = read;
  return read;
}

async function refuseConnectorHold(req: AuthRequest, res: Response, mountedPath: string): Promise<boolean> {
  const connectorId = connectorHoldSubjectOf(req);
  if (!connectorId) return false;
  if (!connectorHoldRefuses(req.method, normalizePathForScope(mountedPath), req.body)) return false;
  const holds = await connectorHoldsFor(req);
  if (!holds) return false;
  // An agents-only hold applies to the Agents, and to the Connector's own mint
  // or collect: the act that starts an unattended run (design 3.1, C12).
  const path = normalizePathForScope(mountedPath);
  const applying = holdsApplying(holds, actingIsAgent(req.delegationLinks) || isRunStart(req.method, path));
  if (applying.length === 0) return false;
  sendApiError(res, 423, 'USAGE_HOLD', holdMessage(applying), undefined, {
    connectorId,
    holds: applying.map((hold) => ({
      id: hold.id, reasonCode: hold.reasonCode, reasonText: hold.reasonText, agentsOnly: hold.agentsOnly,
      expiresAt: hold.expiresAt, releaseVia: releaseRouteOf(hold.id),
    })),
    releaseVia: releaseRouteOf(applying[0].id),
  });
  return true;
}

/** The Task success-criteria write: a verify act the account-control arm also admits. */
function isCriteriaOwnerPath(target: PointAuthorizationTarget | null, mountedPath: string): boolean {
  return target?.type === 'task' && target.action === 'verify'
    && /^\/tasks\/[^/]+\/success-criteria\/?$/i.test(mountedPath);
}

/**
 * The exact-resource account-control arm: an Account (or its Main) that
 * controls the addressed Task, Project, Phase or Report holds its admin act
 * (and the success-criteria verify act) although its scopes and role would not.
 * It never adds estate-wide admin scopes. It reads only for a full-UUID
 * identifier (card bc847bd0) and only for a caller whose credential carries
 * the family's write scope. Throws when ownership cannot be read; each caller
 * decides what that means (the middleware answers 503, a display hint denies).
 */
async function accountOwnedAdminArm(
  req: AuthRequest, actor: AuthorizationActor, method: string, mountedPath: string, body: unknown,
): Promise<boolean> {
  const ownerTarget = pointAuthorizationTarget(method, mountedPath, body);
  if (!ownerTarget || !(ownerTarget.action === 'admin' || isCriteriaOwnerPath(ownerTarget, mountedPath))) return false;
  if (isShepherdOnlyCredential(actor)) return false;
  if (!req.principal?.id || !isFullUuid(ownerTarget.identifier)) return false;
  if (!['task', 'project', 'phase', 'report'].includes(ownerTarget.type)) return false;
  const family = ownerTarget.type as 'task' | 'project' | 'phase' | 'report';
  const writeScope = ({ task: 'tasks:write', project: 'projects:write', phase: 'phases:write', report: 'reports:write' } as const)[family];
  if (!authorizationService.authorizeRoute(actor, writeScope).allowed) return false;
  const client = await pool.connect();
  try {
    return Boolean(await resourceAccountControl(client, family, ownerTarget.identifier, {
      principalId: req.principal.id, handle: req.userId ?? '', authorization: actor,
      authMethod: req.authMethod, credentialId: req.credentialId, sessionId: req.sessionId,
    }));
  } finally { client.release(); }
}

/**
 * Card fce79f19 (B1.3, B1.4, V6): a direct Task/Phase Admin on a stored human
 * login session may toggle restricted_access without global tasks:admin/phases:admin.
 * Inherited Project/Phase roles and all non-session bearers stay excluded.
 */
async function objectRoleAccessToggleAdminArm(
  req: AuthRequest, actor: AuthorizationActor, method: string, mountedPath: string, body: unknown,
): Promise<boolean> {
  const target = pointAuthorizationTarget(method, mountedPath, body);
  if (!target || target.action !== 'admin' || (target.type !== 'task' && target.type !== 'phase')) return false;
  if (!/^\/(?:tasks|phases)\/[^/]+\/access$/i.test(normalizePathForScope(mountedPath))) return false;
  if (isShepherdOnlyCredential(actor)) return false;
  if (!isFullUuid(target.identifier) || !isLoginSessionKind(req.authMethod)) return false;
  const writeScope = target.type === 'task' ? 'tasks:write' : 'phases:write';
  if (!authorizationService.authorizeRoute(actor, writeScope).allowed) return false;
  return objectRoleService.hasTierForPoint(req, target.type, target.identifier, 'admin', { suppressInheritedRoles: true });
}

/**
 * Card 0e8d333e (Steering option (b) under E1169, V-62 follow-up): setting the
 * Verifier through /roles is a Shepherd act for the Task's CURRENT Shepherd.
 * A caller without a real `tasks:write` reached the handler only through the
 * `tasks:shepherd` set-Verifier shape at the route stage; the point stage's
 * `shepherd` action also admits Account-owner standing, so on its own it let
 * any Shepherd-scoped Connector of the owning Account change the Verifier (the
 * original hole's shape). True means: refuse. Without the shape the route stage
 * has already refused, and a caller holding `tasks:write` is unaffected.
 */
async function shepherdRolesActRefused(
  actor: AuthorizationActor, method: string, mountedPath: string, body: unknown,
  target: PointAuthorizationTarget | null,
): Promise<boolean> {
  if (method.toUpperCase() !== 'PATCH' || !target || target.type !== 'task') return false;
  if (!/^\/tasks\/[^/]+\/roles$/.test(normalizePathForScope(mountedPath))) return false;
  if (authorizationService.authorizeRoute(actor, 'tasks:write').allowed) return false;
  if (!isShepherdRolesPatch(body)) return false;
  if (!actor.principalId || !isFullUuid(target.identifier)) return true;
  const row = await pool.query('SELECT shepherd_principal_id::text AS shepherd FROM tasks WHERE id = $1', [target.identifier]);
  const shepherd = row.rows[0]?.shepherd;
  return !shepherd || String(shepherd).toLowerCase() !== actor.principalId.toLowerCase();
}

export interface DisplayActDecision { allowed: boolean; reason: string | null }

/**
 * Card a5ff4546 (owner ruling E766): may THIS caller do ONE act on ONE route?
 * A display hint for the dashboard, which shows a control only when the server
 * says so. It asks the stages of `sharedAuthorizationMiddleware` below, in its
 * order and through the same functions: the verifier-Agent cap, the
 * account-control admin arm, the route ceiling and the point stage (with its
 * concealment). It is NOT a gate and admits nothing: the act itself still goes
 * through the middleware and its handler, which repeat every check and add the
 * handler's own (a readable dependency target, cycle, self and duplicate
 * rules). Two stages are not consulted and both can only HIDE a control the
 * door would allow, never show one it refuses: the Access-surface arm (it
 * substitutes only for the `root` sentinel on governable families) and the
 * malformed-Project-id refusal (a Task route never reaches it). Any stage that
 * cannot be evaluated denies.
 *
 * The Connector hold is deliberately NOT consulted. The hint is computed on a
 * READ (GET /tasks/{id}), which the hold never refuses and so never reads the
 * holds for (the hold's own contract: no hold read on an allowed route,
 * connectorHoldsLive). Asking the hold here added one hold read to every Task
 * read by a Connector chain. So a held Connector may be shown a control while
 * it is held; the act itself still meets the gate and is answered 423
 * USAGE_HOLD, which the dashboard shows in plain words. This is the one stage
 * whose omission can SHOW a control the door refuses, and only while a hold
 * stands (taskDependencyAccessParity pins both halves).
 */
export async function displayActDecision(
  req: AuthRequest, method: string, mountedPath: string, body?: unknown,
): Promise<DisplayActDecision> {
  const deny = (reason: string): DisplayActDecision => ({ allowed: false, reason });
  try {
    const actor = actorFromRequest(req);
    const required = requiredScopeFor(method, mountedPath);
    const target = pointAuthorizationTarget(method, mountedPath, body);
    // The Shepherd run cap (delta v2 section 3.4) first, as the middleware asks it.
    if (!shepherdRunActAllowed(req.delegationLinks?.[0], { method, path: mountedPath, body })) return deny('SHEPHERD_RUN_ACT_REFUSED');
    // verifierTaskActAllowed admits every link that is not a verifier Agent,
    // so this is the middleware's AZ-A10 11c cap without a second kind reader.
    if ((required === 'tasks:write' || required === 'tasks:verify') && !verifierTaskActAllowed(req.delegationLinks?.[0], target, { method, path: mountedPath })) return deny('VERIFIER_ACT_CAP');
    const accountOwnedAdmin = await accountOwnedAdminArm(req, actor, method, mountedPath, body);
    const objectRoleAdmin = !accountOwnedAdmin
      ? await objectRoleAccessToggleAdminArm(req, actor, method, mountedPath, body)
      : false;
    if (!authorizationService.authorizeRoute(actor, required, mountedPath, { method, body }).allowed && !accountOwnedAdmin && !objectRoleAdmin) return deny('SCOPE_REQUIRED');
    if (!target) return { allowed: true, reason: null };
    const shepherdOnlyAlternative = target.type === 'task' && target.alternativeAction === 'shepherd' && isShepherdOnlyCredential(actor);
    let point = await authorizationRepository.authorizePoint(
      actor, target.type, target.identifier, shepherdOnlyAlternative ? target.alternativeAction! : target.action,
    );
    if (!isShepherdOnlyCredential(actor) && (accountOwnedAdmin || objectRoleAdmin) && (target.action === 'admin' || isCriteriaOwnerPath(target, mountedPath))) {
      point = { ...point, allowed: true, concealed: false };
    }
    if (!shepherdOnlyAlternative && !point.allowed && target.alternativeAction) {
      point = await authorizationRepository.authorizePoint(actor, target.type, target.identifier, target.alternativeAction);
    }
    if (!point.exists || point.concealed) return deny('RESOURCE_NOT_FOUND');
    if (!point.allowed) return deny(`${target.type.toUpperCase()}_${target.action.toUpperCase()}_REQUIRED`);
    if (await shepherdRolesActRefused(actor, method, mountedPath, body, target)) return deny('TASK_SHEPHERD_REQUIRED');
    return { allowed: true, reason: null };
  } catch {
    return deny('AUTHORIZATION_UNAVAILABLE');
  }
}

/**
 * Map a protected route to its canonical Tool Area (`E1131`), or `null` for
 * governance/auth/tools/shell-identity routes that stay reachable so admins
 * and users never lock themselves out of signing in or restoring an area.
 */
export function toolAreaForRestRoute(method: string, mountedPath: string, _hostHeader?: string): ToolArea | null {
  const norm = normalizePathForScope(mountedPath).replace(/\/+$/, '') || '/';
  const first = norm.split('/')[1] ?? '';
  if (!first) return null;
  const upper = method.toUpperCase();

  if (first === 'tasks') return 'tasks';
  if (first.startsWith('knowledge-') || first === 'code-map') return 'knowledge';
  if (first === 'blueprints' || first === 'instantiations') return 'blueprints';
  // Project-mounted Phase endpoints (e.g. GET /projects/:id/phases, POST /projects/:id/phases/reorder) belong to 'phases'.
  if (first === 'phases' || /^\/projects\/[^/]+\/phases(?:\/|$)/i.test(norm)) return 'phases';
  if (first === 'projects') return 'projects';
  // Stats & Analytics v2 (card 529a9c61): /stats reads the same telemetry aggregates, so it shares the area.
  if (first === 'telemetry' || first === 'connector-holds' || first === 'stats') return 'telemetry';
  if (
    first === 'reports'
    || first === 'skills'
    || first === 'personalities'
    || first === 'services'
    || first === 'gateway'
    || first === 'notifications'
    || first === 'drift'
    || (first === 'connectors' && (
      norm === '/connectors/client/status'
      || norm === '/connectors/setup'
      || norm === '/connectors/client-state'
      || /^\/connectors\/[^/]+\/client-state$/.test(norm)
    ))
  ) {
    return 'rest';
  }
  if (first === 'tools') {
    // Only the manual browse/detail reads (`relayhall_tool_list` / `relayhall_tool_get`) belong to 'rest'.
    // Governance & anti-lockout routes (/tools/areas*, /tools/settings/*, /tools/connectors*, /tools/builtins*)
    // stay open to their own role/session gates so admins and Tool Managers are never locked out.
    if (
      upper === 'GET'
      && norm !== '/tools/areas'
      && !norm.startsWith('/tools/areas/')
      && !norm.startsWith('/tools/settings/')
      && norm !== '/tools/connectors'
      && !norm.startsWith('/tools/connectors/')
      && !norm.startsWith('/tools/builtins/')
    ) {
      return 'rest';
    }
    return null;
  }
  if (
    first === 'warrants'
    || first === 'delegation'
    || first === 'access-map'
    || first === 'access-explorer'
    || first === 'identity-links'
    || first === 'credentials'
  ) {
    return 'access';
  }
  if (first === 'object-access') {
    // Sharing target picker stays reachable for Connector owners/Tool Managers; point access reads/writes enforce 'access'.
    if (upper === 'GET' && norm === '/object-access/shareable-targets') {
      return null;
    }
    return 'access';
  }
  if (first === 'principals') {
    // E1149: who-am-I (`GET /principals/me`) and session start-up/bootstrap (`POST /principals/me/brief`,
    // plus dashboard shell `GET /principals/me/lenses`) are NEVER blocked by any area restriction on REST, CLI, or MCP.
    if (
      (upper === 'GET' && (norm === '/principals/me' || norm === '/principals/me/lenses'))
      || (upper === 'POST' && norm === '/principals/me/brief')
    ) {
      return null;
    }
    return 'access';
  }
  return null;
}

export async function sharedAuthorizationMiddleware(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  installHumanActRefusalInterceptor(req, res);
  const mountedPath = `${req.baseUrl || ''}${req.path}`;
  if (req.authMethod === 'gateway_obo') {
    installGatewayOboRefusalInterceptor(res);
    const normControl = normalizePathForScope(mountedPath).replace(/\/+$/, '') || '/';
    const isSelfAccessCheck = req.method.toUpperCase() === 'POST' && normControl === '/gateway/access-check';
    if (!isSelfAccessCheck && !isGatewayOboRestPathAllowed(req.method, mountedPath)) {
      res.status(403).json(gatewayClearanceRefusedBody());
      return;
    }
  }
  attachSkillRefusalAudit(req, res, normalizePathForScope(mountedPath));
  const required = requiredScopeFor(req.method, mountedPath);
  // AZ-A10 11c: a verifier Agent's tasks:write scope buys only its own
  // verify act, and (E767) the Report link door's link and unlink on its
  // bound Task. Apply before the route ceiling and before any handler runs.
  const actingLink = req.delegationLinks?.[0];
  // TRM Shepherd execution delta v2 section 3.4: a Shepherd run (a
  // shepherd-bound Agent) is capped to an exact allowlist of eight acts on its
  // bound Task, on every protected router and over REST and in-process MCP
  // alike, before the route ceiling, the point stage and any handler. It reads
  // only the Agent's own link, the method, the path and the body, so the
  // refusal reveals nothing about the target (section 3.4.4).
  if (!shepherdRunActAllowed(actingLink, { method: req.method, path: mountedPath, body: req.body })) {
    sendApiError(res, 403, 'SHEPHERD_RUN_ACT_REFUSED',
      'A Shepherd run may only arm, park, re-arm, set model or thinking, post guidance on its bound Task, compile its Briefs and send its telemetry');
    return;
  }
  if ((required === 'tasks:write' || required === 'tasks:verify') && actingLink?.kind === 'agent'
    && actingLink.boundTaskRole === 'verifier') {
    const verdict = pointAuthorizationTarget(req.method, mountedPath, req.body);
    if (!verifierTaskActAllowed(actingLink, verdict, { method: req.method, path: mountedPath })) {
      sendApiError(res, 403, 'VERIFIER_ACT_CAP',
        'AZ-A10 clause 11c permits tasks:write only for the verify act on the bound task');
      return;
    }
  }
  // Connector holds (owner ruling E492, Budgets design 3.1): a held Connector
  // and its Agents stop starting or advancing work, over REST and MCP alike,
  // before any handler.
  if (await refuseConnectorHold(req, res, mountedPath)) return;
  const ownerChange = req.method.toUpperCase() === 'PUT'
    && /^\/projects\/[^/]+\/owner$/.test(normalizePathForScope(mountedPath));
  const actor = actorFromRequest(req);
  if (await refuseMalformedProjectId(req, res, actor, mountedPath, required, ownerChange)) return;
  const toolArea = toolAreaForRestRoute(req.method, mountedPath, typeof req.headers?.host === 'string' ? req.headers.host : undefined);
  if (toolArea && actor.authenticated) {
    try {
      const areaAllowed = await toolRegistryService.isAreaAllowedForActor(pool, actor, toolArea);
      if (!areaAllowed) {
        sendApiError(
          res,
          403,
          'TOOL_AREA_RESTRICTED',
          `Access to the '${toolArea}' tool area is restricted to its configured audience`,
          undefined,
          { area: toolArea },
        );
        return;
      }
    } catch {
      sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Tool area audience could not be evaluated');
      return;
    }
  }
  // Owner writes are admin-scoped, but the early route ceiling must not
  // turn an unreadable Project's 404 into a role-dependent 403.
  const taskOwnerChange = req.method.toUpperCase() === 'PUT'
    && /^\/tasks\/[^/]+\/account-owner$/.test(normalizePathForScope(mountedPath));
  if (ownerChange || taskOwnerChange) {
    try {
      const target = pointAuthorizationTarget(req.method, mountedPath, req.body);
      const readable = target && await authorizationRepository.authorizePoint(
        actor, target.type, target.identifier, 'read',
      );
      if (!readable || !readable.exists || readable.concealed || !readable.allowed) {
        sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
        return;
      }
    } catch {
      sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Authorization could not be evaluated');
      return;
    }
  }
  // Exact-resource account control never adds estate-wide admin scopes.
  // Card bc847bd0: the arm compares uuid columns, so an identifier that is not
  // a full UUID cannot name an object it would admit for. It does not read
  // then (it threw 22P02 and answered 503 on every admin-action Task, Phase,
  // Report and Project route), and the request goes on to the route ceiling
  // and the point stage like any other.
  const criteriaOwnerPath = isCriteriaOwnerPath(pointAuthorizationTarget(req.method, mountedPath, req.body), mountedPath);
  let accountOwnedAdmin = false;
  let objectRoleAdmin = false;
  try {
    accountOwnedAdmin = await accountOwnedAdminArm(req, actor, req.method, mountedPath, req.body);
    if (!accountOwnedAdmin) {
      objectRoleAdmin = await objectRoleAccessToggleAdminArm(req, actor, req.method, mountedPath, req.body);
    }
  }
  catch { sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Ownership could not be evaluated'); return; }
  const decision = authorizationService.authorizeRoute(actor, required, mountedPath, { method: req.method, body: req.body });
  if (!decision.allowed && !accountOwnedAdmin && !objectRoleAdmin) {
    if (ownerChange) {
      try {
        const target = pointAuthorizationTarget(req.method, mountedPath, req.body)!;
        const access = await projectOwnershipService.access(target.identifier, {
          authorization: actor, authMethod: req.authMethod, sessionId: req.sessionId, credentialId: req.credentialId, audit: auditActorFromRequest(req),
        });
        sendApiError(res, 403, access.reason ?? 'NO_PROJECT_ADMIN', 'A current human Project administrator is required');
      } catch {
        sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Authorization could not be evaluated');
      }
      return;
    }
    // The route stage has refused. The Access-surface arm is the ONLY thing
    // that may still admit the request, and only by substituting for the
    // `root` sentinel on a governable surface's declared families.
    try {
      await auditCharterRefusal(req, mountedPath);
      if (required === 'services:admin' && isBearerCredentialKind(req.authMethod)) {
        const svcMatch = /^\/services\/([^/]+)(?:(\/retire)|\/descriptor\/versions\/(\d+)\/retire)?\/?$/i.exec(mountedPath);
        if (svcMatch && (!svcMatch[3] || (Number(svcMatch[3]) >= 1 && Number(svcMatch[3]) <= 2147483647))) {
          try {
            const svc = await serviceRegistry.getByIdOrSlug(decodeURIComponent(svcMatch[1]));
            if (svc) {
              const isKs = await serviceRegistry.isKnowledgeSource(svc);
              const op = req.method.toUpperCase() === 'DELETE'
                ? 'delete'
                : svcMatch[3]
                  ? 'descriptor_retire'
                  : 'retire';
              (req as any).__humanActTargetId = svc.id;
              (req as any).__humanActTargetType = isKs ? 'knowledge.source_retire' : 'service.lifecycle';
              (req as any).__humanActChange = {
                operation: op,
                expectedRevision: svc.revision,
                ...(svcMatch[3] ? { version: Number(svcMatch[3]) } : {}),
              };
            }
          } catch {
            // Fall back to default enrichment if DB is unavailable
          }
        }
      }
      if (!await evaluateSurfaceStage(req, res, mountedPath, required, decision.denial)) return;
    } catch {
      sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Authorization could not be evaluated');
      return;
    }
  }
  req.authorizationActor = actor;

  // E159: reject an invalid descriptor Version before point authorization
  // reads the addressed Service. The route's scope ceiling has already run.
  // Match Express's case-insensitive fixed words and non-strict trailing slash.
  // Capture, then decode, the value without folding or trimming its bytes.
  const descriptorVersionRoute = req.method.toUpperCase() === 'GET'
    ? /^\/services\/[^/]+\/descriptor\/versions\/([^/]+)\/?$/i.exec(mountedPath)
    : req.method.toUpperCase() === 'POST'
      ? /^\/services\/[^/]+\/descriptor\/versions\/([^/]+)\/retire\/?$/i.exec(mountedPath)
      : null;
  if (descriptorVersionRoute) {
    const descriptorVersion = decodeURIComponent(descriptorVersionRoute[1]);
    if (!/^\d+$/.test(descriptorVersion) || Number(descriptorVersion) < 1 || Number(descriptorVersion) > 2147483647) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'version must be a positive integer up to 2147483647', 'version');
      return;
    }
  }

  // Personality writes address UUIDs, while GET deliberately accepts a slug.
  // Refuse malformed write ids before point resolution can turn an arbitrary
  // name into 404. Keep the handler's root ceiling ahead of that refusal.
  const personalityWritePath = /^\/personalities\/([^/]+)\/?$/i.exec(mountedPath);
  if (['PATCH', 'DELETE'].includes(req.method.toUpperCase()) && personalityWritePath) {
    const personalityId = decodeURIComponent(personalityWritePath[1]);
    if (!isFullUuid(personalityId)) {
      if (!req.scopes?.includes('root')) {
        res.status(403).json({ success: false, error: 'Forbidden', message: 'Credential management requires the root scope' });
        return;
      }
      refuseMalformedPathId(res, 'INVALID_PERSONALITY_ID', 'personality',
        'Address a Personality by its id; GET /personalities/{slug} returns it');
      return;
    }
  }

  const normalizedAckPath = normalizePathForScope(mountedPath);
  const upperAckMethod = req.method.toUpperCase();
  if (
    upperAckMethod !== 'GET'
    && upperAckMethod !== 'HEAD'
    && (normalizedAckPath === '/tasks'
      || normalizedAckPath.startsWith('/tasks/')
      || /^\/(?:blueprints\/)?instantiations\/[^/]+\/setup$/.test(normalizedAckPath))
    && req.body
    && typeof req.body === 'object'
    && !Array.isArray(req.body)
    && Object.prototype.hasOwnProperty.call(req.body, 'acknowledgeShepherd')
  ) {
    if (typeof req.body.acknowledgeShepherd !== 'boolean') {
      sendApiError(res, 400, 'INVALID_ACKNOWLEDGE_SHEPHERD', 'acknowledgeShepherd must be a boolean', undefined, { field: 'acknowledgeShepherd' });
      return;
    }
    req.acknowledgeShepherd = req.body.acknowledgeShepherd;
    delete req.body.acknowledgeShepherd;
  }

  const target = pointAuthorizationTarget(req.method, mountedPath, req.body);
  if (!target) {
    next();
    return;
  }
  try {
    const shepherdOnlyAlternative = target.type === 'task'
      && target.alternativeAction === 'shepherd'
      && isShepherdOnlyCredential(actor);
    let point = await authorizationRepository.authorizePoint(
      actor,
      target.type,
      target.identifier,
      shepherdOnlyAlternative ? target.alternativeAction! : target.action,
    );
    if (!isShepherdOnlyCredential(actor) && (accountOwnedAdmin || objectRoleAdmin) && (target.action === 'admin' || criteriaOwnerPath)) point = { ...point, allowed: true, concealed: false };
    if (!shepherdOnlyAlternative && !point.allowed && target.alternativeAction) {
      point = await authorizationRepository.authorizePoint(actor, target.type, target.identifier, target.alternativeAction);
    }
    // Card 5216d735 (owner ruling E311): on the Phase default-Verifier write a
    // caller who can READ the Phase - read on it, or read on its Project - is
    // answered by the handler's gate, as on the Project route (403
    // DEFAULT_VERIFIER_REQUIRES_OWNER, audited), not concealed. The request is
    // marked refused, so the handler can only refuse it: no caller gains an
    // act. A caller who cannot read the Phase keeps the concealed 404 below.
    if (!point.allowed && point.exists && req.method.toUpperCase() === 'PUT'
      && /^\/phases\/[^/]+\/default-verifier$/.test(normalizePathForScope(mountedPath))
      && (!point.concealed || await phaseReadableThroughProject(actor, String(point.resourceId)))) {
      res.locals[DEFAULT_VERIFIER_POINT_REFUSED] = true;
      next();
      return;
    }
    // Card f9b7febe. ABSENT and UNREADABLE are ONE answer, on every verb.
    // This branch used to read `target.action === 'read'` instead of the
    // repository's `concealed`, which made the concealment a property of the
    // VERB rather than of what the caller can see: `GET /tasks/:id` answered
    // 404 for a Task the caller may not read, `PATCH /tasks/:id` answered 403
    // for the same Task, and the difference confirmed the id. The 403 below
    // survives for the case it is actually for - a caller who CAN read the
    // resource and lacks authority for THIS act - because concealing that one
    // presents as a broken save and discloses nothing.
    if (!point.exists || point.concealed) {
      await auditCharterRefusal(req, mountedPath);
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    if (!point.allowed) {
      await auditCharterRefusal(req, mountedPath);
      if (ownerChange) {
        const access = await projectOwnershipService.access(target.identifier, {
          authorization: actor, authMethod: req.authMethod, sessionId: req.sessionId, credentialId: req.credentialId, audit: auditActorFromRequest(req),
        });
        sendApiError(res, 403, access.reason ?? 'NO_PROJECT_ADMIN', 'A current human Project administrator is required');
      } else {
        sendApiError(res, 403, 'FORBIDDEN', 'This identity is not authorized for the requested resource');
      }
      return;
    }
    if (await shepherdRolesActRefused(actor, req.method, mountedPath, req.body, target)) {
      await auditCharterRefusal(req, mountedPath);
      sendApiError(res, 403, 'TASK_SHEPHERD_REQUIRED',
        'Without tasks:write, only the current Shepherd of the Task may set its Verifier');
      return;
    }
    next();
  } catch {
    sendApiError(res, 503, 'AUTHORIZATION_UNAVAILABLE', 'Authorization could not be evaluated');
  }
}
