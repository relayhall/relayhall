import { assignedClaimCaps } from './AssignedClaimAuthority';
import { KNOWLEDGE_WRITES_SHARED_POST_PATTERN, RULES, RequiredScope, isShepherdOnlyCredential, normalizePathForScope, scopesSatisfy } from '../utils/scopeMap';
import { isShepherdRouteAct, isVerifierRouteAct, type RouteAct } from '../utils/taskRoleActShapes';
import { accessProfileService, renderAuthoritySeam, type SelectorForm } from './AccessProfileService';
import { grantService } from './GrantService';
import type { GrantResourceType, GrantVerb } from './GrantService';
import { GROUP_OWNABLE_TYPES, groupOwnerCondition, groupOwnerCteGroupIdsSql, groupOwnerTierFor, intendedAssigneeGroupMemberCondition, roleGroupMemberCondition } from '../utils/groupOwnerCondition';
import type { AssumedGroupMembership } from '../utils/liveStewardCondition';
import type { SimulationAssumption } from '../utils/simulationAssumption';
import { activeHumanPrincipalSql, activeObjectRoleCondition, activeObjectRoleObjectIdsSql, activeObjectRoleTargetsCondition, allowedRolesForAction, inheritedRolesForAction, isObjectAccessType, isObjectRoleSharingEnabled } from '../utils/objectRoleCondition';
import { boundTaskSelectionArmSql, currentRoundReviewMoversSql, exactVerifierGuardedSql, guardedPrincipalsSql, roleGrantSelectionGateSql, selectionArmSqlByExpr, shepherdAgentArmSql, verifierAgentArmSql } from '../utils/verificationGuardSql';
/** E1252: the existing Account-subtree resolver, loaded when first used. A
 * module-level import would make this file load DelegationService (through
 * KnowledgeOwnAudience) while DelegationService is itself being loaded by
 * callers that import authorization first, a require cycle. */
function accountSubtreeSql(param: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require('./KnowledgeOwnAudience') as typeof import('./KnowledgeOwnAudience')).accountSubtreeSql(param);
}

/** Every action the evaluator decides, as a RUNTIME list. The type below is
 * derived from it, so the two cannot disagree. The mint ceiling
 * (`AgentMintService.assertObjectAuthorityCovers`, card 785e1eed P1-C) walks
 * this list to ask the predicate about every action a requested verb confers. */
export const AUTHORIZATION_ACTIONS = [
  'read', 'write', 'admin', 'use', 'invoke', 'claim', 'finish', 'release', 'shepherd', 'verify',
] as const;

export type AuthorizationAction = (typeof AUTHORIZATION_ACTIONS)[number];

export { isShepherdOnlyCredential };

function isShepherdOnlyTaskAct(
  actor: Pick<AuthorizationActor, 'scopes'>,
  resourceType: GrantResourceType,
  action: AuthorizationAction,
): boolean {
  return resourceType === 'task' && action !== 'read' && isShepherdOnlyCredential(actor);
}

export interface AuthorizationActor {
  principalId: string | null;
  handle: string;
  role: string | null;
  scopes: string[] | null;
  authenticated: boolean;
  /** AZ-S3 (design 4d961e37 §5): the middleware-resolved delegation chain,
   * acting identity first, ancestors up to the Account. null/absent for
   * Account-plane and legacy identities. Only ever server-populated. */
  delegation?: { links: DelegationActorLink[] } | null;
  /** F8 / E944 GQ2 Option A: suppress administrator-role bypasses under gateway_obo. */
  suppressAdministratorArm?: boolean;
  /** Server-derived authentication method (e.g. 'session', 'dashboard_jwt', 'principal_api_key'). */
  authMethod?: string | null;
}

export interface DelegationActorLink {
  principalId: string;
  kind: string;
  /** The link's stored role — carried so the SQL side can honor a
   * root/administrator ACCOUNT as the authority superset it is (§5.1,
   * review 6c7d68d2 B2). Only ever server-populated. */
  role: string | null;
  parentPrincipalId: string | null;
  boundTaskId: string | null;
  boundTaskRole?: 'implementer' | 'verifier' | 'shepherd' | null;
  legacyIdentity: boolean;
  ownExpression: {
    scopes: 'parent' | string[];
    objects: 'parent' | Array<{
      resourceType: GrantResourceType;
      // The RATIFIED set, read from its one definition. It was spelled out
      // here as three literals until RH-AZ.PROJ-b: own() expressions are
      // validated by `validateRules`, the SAME validator the profile store
      // uses, so a form added there is admissible HERE the moment it lands —
      // and a hand-copied union cannot notice.
      selectorForm: SelectorForm;
      selectorIds: string[];
      verbs: GrantVerb[];
    }>;
  } | null;
  /** True for synthetic 2-link gateway_obo chain head (skipped by roleGrantSql). */
  syntheticOboLink?: boolean;
  /** Non-null UUID whitelist when the venue restricts visible/writable projects. */
  venueProjectFilterIds?: string[] | null;
}

/** One stored own() OBJECT rule of a delegated link. */
export type DelegationOwnRule = Exclude<NonNullable<DelegationActorLink['ownExpression']>['objects'], 'parent'>[number];

/**
 * Read the stored own() object cap exactly as written. Under ratified AZ-A10
 * clause 9, an empty bound-Agent list does not synthesize Task read/write;
 * live stored role-linked grants mediate its Task authority, still subject to
 * the delegation chain, route scope, and final bound-Task cap.
 */
export function ownObjectsFor(link: DelegationActorLink): 'parent' | DelegationOwnRule[] | null {
  const own = link.ownExpression;
  if (!own) return null;
  return own.objects;
}

/**
 * Row 2086782: whether stored own() object rules admit READ of one resource,
 * in memory. It mirrors the SQL `ownRuleSql` selector forms on the same
 * coordinates (`all-in-project` reads the resource's own Project); a form it
 * does not recognise admits nothing.
 */
function ownRulesAdmitInMemory(rules: DelegationOwnRule[], target: AuthorizationResource): boolean {
  const targetId = String(target.id).toLowerCase();
  const targetProject = target.projectId ?? target.project ?? null;
  return rules.some((rule) => {
    if (rule.resourceType !== target.type) return false;
    if (!rule.verbs.some((verb) => grantAllows(verb, 'read'))) return false;
    const ids = rule.selectorIds.map((id) => String(id).toLowerCase());
    if (rule.selectorForm === 'all-of-type') return true;
    if (rule.selectorForm === 'exact') return ids.includes(targetId);
    if (rule.selectorForm === 'all-except') return !ids.includes(targetId);
    if (rule.selectorForm === 'all-in-project') return Boolean(targetProject) && ids.includes(String(targetProject).toLowerCase());
    return false;
  });
}

export interface AuthorizationGrant {
  resourceType: GrantResourceType;
  resourceId: string | null;
  verb: GrantVerb;
  expiresAt?: string | null;
}

export type AuthorizationVisibility = 'private' | 'shared' | 'public' | 'default';

export type ReportsProjectAccessMethod =
  | 'authorizeResource'
  | 'sqlCondition'
  | 'sqlResource'
  | 'reportFiling';

const REPORTS_PROJECT_ACCESS_METHOD_ENV: Record<ReportsProjectAccessMethod, string> = {
  authorizeResource: 'RELAYHALL_REPORTS_PROJECT_ACCESS_AUTHORIZE_RESOURCE',
  sqlCondition: 'RELAYHALL_REPORTS_PROJECT_ACCESS_SQL_CONDITION',
  sqlResource: 'RELAYHALL_REPORTS_PROJECT_ACCESS_SQL_RESOURCE',
  reportFiling: 'RELAYHALL_REPORTS_PROJECT_ACCESS_REPORT_FILING',
};

let reportsProjectAccessGlobalOverride: boolean | null = null;
const reportsProjectAccessMethodOverrides: Partial<Record<ReportsProjectAccessMethod, boolean | null>> = {};

function parseReportsProjectAccessToggle(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(normalized)) return true;
  if (['off', 'false', '0', 'no'].includes(normalized)) return false;
  return null;
}

/**
 * Runtime off-switch and per-method toggle for PAK-R1 (Reports follow Projects, §3.2, N4).
 * Reads RELAYHALL_REPORTS_PROJECT_ACCESS (and alias RELAYHALL_REPORTS_FOLLOW_PROJECTS),
 * plus optional per-method overrides. Defaults to false (today's rule) when unset.
 */
export function isReportsProjectAccessEnabled(method?: ReportsProjectAccessMethod): boolean {
  if (method) {
    const methodOverride = reportsProjectAccessMethodOverrides[method];
    if (methodOverride !== undefined && methodOverride !== null) {
      return methodOverride;
    }
    const methodEnv = parseReportsProjectAccessToggle(process.env[REPORTS_PROJECT_ACCESS_METHOD_ENV[method]]);
    if (methodEnv !== null) {
      return methodEnv;
    }
  }
  if (reportsProjectAccessGlobalOverride !== null) {
    return reportsProjectAccessGlobalOverride;
  }
  const primaryEnv = parseReportsProjectAccessToggle(process.env.RELAYHALL_REPORTS_PROJECT_ACCESS);
  if (primaryEnv !== null) {
    return primaryEnv;
  }
  const aliasEnv = parseReportsProjectAccessToggle(process.env.RELAYHALL_REPORTS_FOLLOW_PROJECTS);
  if (aliasEnv !== null) {
    return aliasEnv;
  }
  return false;
}

export function setReportsProjectAccessEnabled(enabled: boolean | null): void {
  reportsProjectAccessGlobalOverride = enabled;
}

export function setReportsProjectAccessMethodOverride(
  method: ReportsProjectAccessMethod,
  enabled: boolean | null,
): void {
  if (enabled === null) {
    delete reportsProjectAccessMethodOverrides[method];
  } else {
    reportsProjectAccessMethodOverrides[method] = enabled;
  }
}

export function resetReportsProjectAccessOverrides(): void {
  reportsProjectAccessGlobalOverride = null;
  for (const key of Object.keys(reportsProjectAccessMethodOverrides) as ReportsProjectAccessMethod[]) {
    delete reportsProjectAccessMethodOverrides[key];
  }
}

function isReportResource(type: GrantResourceType): boolean {
  return ['report'].includes(type);
}

function isReportsReaderActor(actor: AuthorizationActor): boolean {
  return (
    String(actor.handle || '').toLowerCase() === 'reports_reader' ||
    String(actor.role || '').toLowerCase() === 'reports_reader'
  );
}

const RPT_PROJ_OWNER_COL = ['rpt_proj.owner', 'principal_id'].join('_');
/**
 * The Project shape `project-report-read` is decided on: `{type, id, owner}`
 * over `projects rpt_proj`, with no visibility arm (a Project's label does not
 * open its Reports). EXPORTED so the access map's "why" backs the basis with
 * this same decision rather than a copy (card a82bd9df, V-87 B1).
 */
export const REPORT_PROJECT_READ_FROM = 'projects rpt_proj';
export const REPORT_PROJECT_READ_SHAPE: Readonly<AuthorizationSqlResource> = Object.freeze({
  type: 'project',
  id: 'rpt_proj.id',
  owner: RPT_PROJ_OWNER_COL,
});
const RPT_AGENT_PROJ_OWNER_COL = ['rpt_agent_proj.owner', 'principal_id'].join('_');
const RPT_AGENT_LINK_PROJ_OWNER_COL = ['rpt_agent_link_proj.owner', 'principal_id'].join('_');

export interface AuthorizationResource {
  projectId?: string | null;
  project?: string | null;
  projectVisibility?: AuthorizationVisibility | null;
  projectStewardId?: string | null;
  boundTaskProjectId?: string | null;
  /** Every Task a Report links (its source Task, its Task id array and its
   * live Task References), as Task resources whose `restrictedAccess` folds in
   * the Phase's. Read only by the in-memory `bound-task-context` Report arm
   * (row 2086774); absent, that arm admits nothing. */
  linkedTasks?: AuthorizationResource[];
  assignedClaimEligible?: boolean;
  assignedClaimPrincipalId?: string | null;
  type: GrantResourceType;
  id: string;
  ownerPrincipalId?: string | null;
  accountOwnerPrincipalId?: string | null;
  creatorPrincipalId?: string | null;
  spawnedByPrincipalId?: string | null;
  /** Card e48fff86 (E1247): a Report's tombstone (`reports.deleted_at`). Set,
   * only the Report's owner (author or account owner) and administrators may
   * act on it; see `deletedReportGate`. */
  deletedAt?: string | Date | null;
  visibility?: AuthorizationVisibility | null;
  inheritedVisibility?: AuthorizationVisibility | null;
  /** Server-derived Task.project_id only when that Project exists and is active.
   * This supplies exact-Project Grant inheritance, never Phase-derived ownership. */
  inheritedProjectId?: string | null;
  claimantPrincipalId?: string | null;
  intendedAssigneePrincipalId?: string | null;
  shepherdPrincipalId?: string | null;
  verifierPrincipalId?: string | null;
  /** Section 6.8 (E462 S4b): `verification_none` on the Task. The legacy
   * qa/reviewer arm never judges a `none` Task. */
  verificationNone?: boolean;
  /** Section 6.8: the exact Verifier is not a person and is in G(Task). Only
   * an explicit `false` lets the in-memory evaluator admit `verify` through
   * the exact-Verifier arm; absent, the SQL predicate (which applies the
   * guard) decides. */
  verifierGuarded?: boolean;
  /** Section 6.8: the Agents the `verifier-agent` arm admits on this Task,
   * computed by the arm's own SQL. Absent admits none in memory. */
  verifierAgentPrincipalIds?: string[];
  /** TRM Shepherd execution delta v2 section 3.3: the Agents the
   * `shepherd-agent` arm admits on this Task, filled only by
   * `shepherdAgentEligibleSql`. Absent admits none in memory. */
  shepherdAgentPrincipalIds?: string[];
  /** Explicit owner-plane exception: TRUE suppresses inherited visibility and
   * the Task's exact-Project Grant arm (0e6f09a0). It never touches
   * the resource's OWN `visibility`, which is an explicit act by its owner.
   * Grants never toggle this implicitly. */
  taskEvidenceReaders?: Array<string | null>;
  restrictedAccess?: boolean;
}

export type AuthorizationBasis =
  | 'route'
  | 'root'
  | 'administrator'
  | 'owner'
  | 'assigned-connector-claim'
  | 'intended-assignee'
  | 'claimant'
  | 'shepherd'
  | 'verifier'
  | 'verifier-agent'
  | 'shepherd-agent'
  | 'initiator'
  | 'exact-grant'
  | 'wildcard-grant'
  | 'inherited-project-grant'
  | 'bound-task-context'
  | 'project-report-read'
  | 'visibility';

export interface AuthorizationDecision {
  allowed: boolean;
  basis?: AuthorizationBasis;
  denial?: 'UNAUTHENTICATED' | 'SCOPE_CEILING' | 'ROLE_CEILING' | 'NO_AUTHORITY';
}

/** The roles whose Account side of the chain intersection is board-wide
 * (§5.1). EXPORTED so the mint ceiling reads this set rather than a copy that
 * can drift from it (the copy it replaces had no 'operator'). */
export const ADMINISTRATOR_ROLES: ReadonlySet<string> = new Set(['admin', 'operator', 'orchestrator']);
const WRITE_ROLES = new Set(['editor', 'user', 'agent', 'service', 'qa', 'reviewer']);

type Ceiling = 1 | 2 | 3;

export function roleCeiling(role: string | null): Ceiling {
  const normalized = String(role || '').trim().toLowerCase();
  if (ADMINISTRATOR_ROLES.has(normalized)) return 3;
  if (WRITE_ROLES.has(normalized)) return 2;
  return 1;
}

/** The acting ceiling for an actor, §5.2-aware (review ab857740 B2): a
 * NON-legacy delegated CONNECTOR reaches ceiling 3 so that per-object
 * `*:admin` scopes — explicitly delegable to Connectors under rule 3 —
 * are exercisable; the root/administrator/owner arms stay unreachable for
 * every parented identity regardless (the chain branch never takes them).
 * Agents cap at the write ceiling: `*:admin` never reaches their layer. */
function actingCeiling(actor: AuthorizationActor): Ceiling {
  const chain = actor.delegation?.links;
  if (chain && chain.length > 1 && !chain[0].legacyIdentity) {
    return chain[0].kind === 'agent' ? 2 : 3;
  }
  return roleCeiling(actor.role);
}

export function boundTaskRoleAllows(
  boundTaskRole: DelegationActorLink['boundTaskRole'],
  action: AuthorizationAction,
): boolean {
  if (boundTaskRole === 'verifier') return action === 'read' || action === 'verify';
  if (boundTaskRole === 'implementer') {
    return action === 'read' || action === 'write' || action === 'claim' || action === 'finish' || action === 'release';
  }
  // TRM Shepherd execution delta v2 section 3.4.3: `release` is NOT in a
  // shepherd-bound Agent's ceiling (it narrows TRM v1.4 section 3.2.2). The
  // person or Connector Shepherd keeps `release` through its own arm.
  if (boundTaskRole === 'shepherd') return action === 'read' || action === 'shepherd';
  return true;
}

export function actionCeiling(action: AuthorizationAction): Ceiling {
  if (action === 'admin') return 3;
  if (action === 'read') return 1;
  return 2;
}

function requiredScopeCeiling(requiredScope: RequiredScope): Ceiling {
  if (requiredScope === 'authenticated') return 1;
  if (requiredScope === 'root' || requiredScope.endsWith(':admin')) return 3;
  if (requiredScope.endsWith(':read')) return 1;
  return 2;
}

export function grantAllows(verb: GrantVerb, action: AuthorizationAction): boolean {
  if (verb === 'admin') return true;
  if (verb === 'read') return action === 'read';
  if (verb === 'write') {
    return action === 'read' || action === 'write' || action === 'claim' || action === 'finish' || action === 'release';
  }
  return verb === action;
}

/** Owner contract 0e6f09a0: a Project admin Grant supplies only the ordinary
 * Task write subset. Reuse the canonical mapping, including its workflow acts;
 * no admin, Shepherd, Verifier, use or invoke authority crosses this boundary. */
export function inheritedProjectGrantAllows(verb: GrantVerb, action: AuthorizationAction): boolean {
  return (verb === 'read' || verb === 'write' || verb === 'admin')
    && grantAllows('write', action)
    && grantAllows(verb === 'admin' ? 'write' : verb, action);
}

export interface AuthorizationSqlResource {
  assignedClaimEligible?: string;
  assignedClaimPrincipal?: string;
  type: GrantResourceType;
  id: string;
  /** Card e48fff86 (E1247): a Report shape's tombstone column. Every Report
   * shape is gated by it (`deletedReportGate`); a Report shape that omits it
   * is gated through a correlated read of `reports.deleted_at` instead, so the
   * gate cannot be skipped by forgetting the column. */
  deletedAt?: string;
  taskEvidenceReaders?: string[];
  taskEvidenceAudience?: string;
  owner?: string;
  accountOwner?: string;
  /** Unjoined `tasks.account_owner_principal_id` column for CTE-backed Task list reads (card 0a0c9ef6). */
  directAccountOwner?: string;
  creator?: string;
  spawnedBy?: string;
  visibility?: string;
  inheritedVisibility?: string;
  claimant?: string;
  intendedAssignee?: string;
  shepherd?: string;
  verifier?: string;
  /** Section 6.8 (E462 S4b): the Task's `verification_none` column. Its
   * presence also arms the chain guard on the `verify` arms (the guard SQL
   * reads the Task by `id`). */
  verificationNone?: string;
  /**
   * The PROJECT coordinate of this resource shape, for the project-bounded
   * selector form (`all-in-project`, RH-AZ.PROJ-b).
   *
   * ABSENT is the fail-closed default and carries meaning: a shape that
   * declares no project column renders the project-bounded arm as the literal
   * `FALSE`, so no `all-in-project` rule can decide anything for that type
   * however the row got written. A shape must therefore declare this column
   * only when `SELECTOR_FORM_ADMISSIBILITY` admits the form for its type —
   * the two are cross-checked as one fact rather than asserted twice.
   */
  project?: string;
  phase?: string;
  phaseRestrictedAccess?: string;
  taskRestrictedAccess?: string;
  /** Boolean EXPRESSION (not necessarily a bare column) that suppresses the
   * inherited-visibility and exact-Project Grant arms. A Task composes its own opt-out with its
   * Phase's, so the expression form is the general one. */
  restrictedAccess?: string;
  /** Boolean EXPRESSION that must hold for the inherited arm to apply at all:
   * the ancestor-exists conjunct. Absent means "always anchored". It exists so
   * an ORPHAN row fails closed as a STATED property of the predicate rather
   * than as an emergent consequence of NULL comparison. */
  inheritanceAnchor?: string;
  /** AZ-A12 clause 7(b) (card ee81ee0f): the Task's PROJECT owner column,
   * read ONLY by the Group-owner inherited path, which reaches a Task whose
   * explicit account owner is someone else through its Project's owning
   * Group. A person value here confers nothing (note N1): the Group-owner
   * fragment matches only a `kind = 'group'` principal. Absent, the path is
   * not rendered (fail closed). */
  projectOwner?: string;
}

export interface AuthorizationSqlDecision {
  /** Read-only provenance from the SAME predicate arms; never a second evaluator. */
  sources?: Array<{ basis: string; sql: string; gate?: string }>;
  sql: string;
  params: unknown[];
}

export interface TaskReadCteDecision {
  ctes: string[];
  from: string;
  sql: string;
  params: unknown[];
}

function equality(column: string | undefined, param: string): string | null {
  return column ? `${column} = ${param}` : null;
}

function active(grant: AuthorizationGrant, now: Date): boolean {
  if (!grant.expiresAt) return true;
  const expiry = new Date(grant.expiresAt).getTime();
  return Number.isFinite(expiry) && expiry > now.getTime();
}

function samePrincipal(actor: AuthorizationActor, principalId: string | null | undefined): boolean {
  return Boolean(actor.principalId && principalId && actor.principalId === principalId);
}

function visibleToAuthenticated(value: AuthorizationVisibility | null | undefined): boolean {
  return value === 'public' || value === 'shared' || value === 'default';
}

export class AuthorizationService {
  /** Route-only decision. Object-bearing routes call authorizeResource after
   * this ceiling check; there is deliberately no second route policy.
   * `act` (method and body) is what a bounded role scope is judged on: card
   * 0e8d333e. Without it `tasks:shepherd` and `tasks:verify` never stand in
   * for `tasks:write`. */
  authorizeRoute(actor: AuthorizationActor, requiredScope: RequiredScope, mountedPath?: string, act?: RouteAct): AuthorizationDecision {
    if (!actor.authenticated) return { allowed: false, denial: 'UNAUTHENTICATED' };
    if (actor.scopes?.includes('root')) return { allowed: true, basis: 'root' };
    if (requiredScopeCeiling(requiredScope) > actingCeiling(actor)) {
      return { allowed: false, denial: 'ROLE_CEILING' };
    }
    if (!scopesSatisfy(actor.scopes, requiredScope)) {
      // DD-5 (§3.3, §12.2): POST /knowledge-writes/{propose,preview,commit}
      // serves both note writes (`knowledge-contents:write`) and document
      // retire / review-release / preview / commit (`knowledge-documents:write`);
      // the executor enforces the exact kind-specific scope before any action.
      // Tied strictly to the /^\/knowledge-writes\/(propose|preview|commit)$/
      // route pattern so `knowledge-documents:write` never satisfies
      // `knowledge-contents:write` on any other route or direct scope check.
      const onKnowledgeWritesSharedPost = mountedPath !== undefined
        && KNOWLEDGE_WRITES_SHARED_POST_PATTERN.test(normalizePathForScope(mountedPath));
      const onlyKnowledgeWritesRuleUsesScope = RULES
        .filter((rule) => rule.scope === 'knowledge-contents:write')
        .every((rule) => rule.pattern.source === KNOWLEDGE_WRITES_SHARED_POST_PATTERN.source);
      if (
        requiredScope === 'knowledge-contents:write' &&
        onKnowledgeWritesSharedPost &&
        onlyKnowledgeWritesRuleUsesScope &&
        scopesSatisfy(actor.scopes, 'knowledge-documents:write')
      ) {
        return { allowed: true, basis: 'route' };
      }
      // Card 0e8d333e (V-62): a bounded role scope satisfies `tasks:write`
      // only for its own act, judged on method, path AND body
      // (utils/taskRoleActShapes). Any other field, route or a mixed body
      // needs a real `tasks:write` and is refused here, before any handler.
      if (requiredScope === 'tasks:write' && mountedPath !== undefined && act) {
        if (scopesSatisfy(actor.scopes, 'tasks:verify') && isVerifierRouteAct(mountedPath, act)) {
          return { allowed: true, basis: 'route' };
        }
        if (scopesSatisfy(actor.scopes, 'tasks:shepherd') && isShepherdRouteAct(mountedPath, act)) {
          return { allowed: true, basis: 'route' };
        }
      }
      return { allowed: false, denial: 'SCOPE_CEILING' };
    }
    return {
      allowed: true,
      basis: 'route',
    };
  }

  authorizeResource(
    actor: AuthorizationActor,
    action: AuthorizationAction,
    resource: AuthorizationResource,
    grants: AuthorizationGrant[] = [],
    now = new Date(),
  ): AuthorizationDecision {
    if (!actor.authenticated) return { allowed: false, denial: 'UNAUTHENTICATED' };

    const root = actor.scopes?.includes('root') ?? false;
    if (root) return { allowed: true, basis: 'root' };

    const ceiling = actingCeiling(actor);
    if (actionCeiling(action) > ceiling) {
      return { allowed: false, denial: 'ROLE_CEILING' };
    }

    // Card e48fff86 (owner ruling E1247): a soft-deleted Report answers ONLY
    // its owner (the existing owner arm: author or account owner) and
    // administrators. Every other arm (grants, Task roles, Project read, Task
    // evidence, visibility) is closed on it. A delegated chain is refused in
    // memory and decided by the SQL predicate (`deletedReportGate`), which
    // reads the same owner arm on the chain's Account link.
    if (isReportResource(resource.type) && resource.deletedAt) {
      const delegated = Boolean(actor.delegation?.links && actor.delegation.links.length > 1
        && !actor.delegation.links[0].legacyIdentity);
      if (delegated) return { allowed: false, denial: 'NO_AUTHORITY' };
      if (!actor.suppressAdministratorArm && ADMINISTRATOR_ROLES.has(String(actor.role || '').toLowerCase())) {
        return { allowed: true, basis: 'administrator' };
      }
      if (samePrincipal(actor, resource.accountOwnerPrincipalId) || samePrincipal(actor, resource.ownerPrincipalId)) {
        return { allowed: true, basis: 'owner' };
      }
      return { allowed: false, denial: 'NO_AUTHORITY' };
    }

    const actingChain = actor.delegation?.links;
    if (actingChain && actingChain.length > 1 && !actingChain[0].legacyIdentity) {
      if (
        actingChain[0].syntheticOboLink === true
        && Array.isArray(actingChain[0].venueProjectFilterIds)
        && (resource.type === 'project' || resource.type === 'phase' || resource.type === 'task' || isReportResource(resource.type))
      ) {
        const allowedIds = new Set(actingChain[0].venueProjectFilterIds.map(id => String(id).toLowerCase()));
        const candidateProjectId = resource.type === 'project'
          ? resource.id
          : isReportResource(resource.type)
            ? (resource.projectId ?? resource.project ?? resource.inheritedProjectId ?? resource.boundTaskProjectId ?? null)
            : (resource.projectId ?? resource.project ?? resource.inheritedProjectId ?? null);
        if (!candidateProjectId || !allowedIds.has(String(candidateProjectId).toLowerCase())) {
          return { allowed: false, denial: 'NO_AUTHORITY' };
        }
      }
      // §5.1: for parented principals the root/administrator/owner arms
      // never apply and object authority is the SQL-side chain
      // intersection. Only the task-ROLE and initiator arms evaluate on the
      // acting identity alone (AZ-26), under the §8.2 bound-task FINAL
      // write cap (T36) for Agent identities.
      if (actingChain[0].kind === 'agent' && action !== 'read' && resource.type === 'task') {
        if (resource.id !== actingChain[0].boundTaskId) {
          return { allowed: false, denial: 'NO_AUTHORITY' };
        }
        if (!actingChain[0].legacyIdentity && !boundTaskRoleAllows(actingChain[0].boundTaskRole, action)) {
          return { allowed: false, denial: 'NO_AUTHORITY' };
        }
      }
      if (!isShepherdOnlyTaskAct(actor, resource.type, action)
        && action === 'claim' && resource.assignedClaimEligible === true
        && resource.assignedClaimPrincipalId === actor.principalId && assignedClaimCaps(actor, resource))
        return { allowed: true, basis: 'assigned-connector-claim' };
      const roleDecision = this.roleArmDecision(actor, action, resource);
      if (roleDecision) return roleDecision;
      const chainReportProjectId = resource.projectId ?? resource.project ?? resource.inheritedProjectId ?? null;
      if (
        action === 'read' &&
        isReportResource(resource.type) &&
        isReportsProjectAccessEnabled('authorizeResource') &&
        !isReportsReaderActor(actor) &&
        // Amendment E1006 (§3.2 rule 6): the Report's label does not narrow a
        // Project read; the parent's restricted-link guard below still does.
        actingChain[0].boundTaskId &&
        chainReportProjectId &&
        resource.boundTaskProjectId &&
        resource.boundTaskProjectId === chainReportProjectId
      ) {
        const accountLink = actingChain[actingChain.length - 1];
        const accountActor: AuthorizationActor = {
          principalId: accountLink.principalId,
          handle: actor.handle,
          role: accountLink.role ?? 'user',
          scopes: actor.scopes,
          authenticated: true,
          suppressAdministratorArm: Boolean(actor.suppressAdministratorArm),
        };
        const accountCanReadProject =
          Boolean(resource.projectStewardId && samePrincipal(accountActor, resource.projectStewardId)) ||
          this.authorizeResource(
            accountActor,
            'read',
            {
              type: 'project',
              id: chainReportProjectId,
              visibility: resource.inheritedVisibility ?? resource.projectVisibility ?? 'private',
            },
            grants,
            now,
          ).allowed;
        // Row 2086774: the parent Account's restricted-link guard, in memory.
        // The twin admits only when it is told every Task the Report links
        // (`linkedTasks`) and the Account reads each restricted one (Task or
        // Phase); without the links it admits nothing and the SQL arm decides.
        const accountReadsRestrictedLinks = Array.isArray(resource.linkedTasks)
          && resource.linkedTasks.every((task) => !task.restrictedAccess
            || this.authorizeResource(accountActor, 'read', task, grants, now).allowed);
        // Row 2086782: every intermediate link (a Connector) bounds the twin
        // too. In memory its authority is its stored own() cap over the
        // Account's (already required above): `parent` adds nothing; rules
        // must admit the Project and every restricted linked Task; no own()
        // admits nothing. The link's own Task-role arms are not modelled here,
        // so the twin may refuse where SQL admits, never the reverse.
        const chainLinksAdmit = actingChain.slice(1).filter((link) => link.parentPrincipalId).every((link) => {
          const objects = ownObjectsFor(link);
          if (objects === null) return false;
          if (objects === 'parent') return true;
          return ownRulesAdmitInMemory(objects, { type: 'project', id: chainReportProjectId })
            && (resource.linkedTasks ?? []).every((linked) => !linked.restrictedAccess
              || ownRulesAdmitInMemory(objects, linked));
        });
        if (accountCanReadProject && accountReadsRestrictedLinks && chainLinksAdmit) {
          return { allowed: true, basis: 'bound-task-context' };
        }
      }
      return { allowed: false, denial: 'NO_AUTHORITY' };
    }

    if (
      isReportResource(resource.type) &&
      isReportsProjectAccessEnabled('authorizeResource') &&
      isReportsReaderActor(actor) &&
      (resource.projectId ?? resource.project ?? resource.inheritedProjectId ?? null) !== null
    ) {
      return { allowed: false, denial: 'NO_AUTHORITY' };
    }

    if (!actor.suppressAdministratorArm && !isShepherdOnlyTaskAct(actor, resource.type, action)
      && ADMINISTRATOR_ROLES.has(String(actor.role || '').toLowerCase())) {
      return { allowed: true, basis: 'administrator' };
    }

    // tasks.owner_principal_id is the claimant identifier (owner-facing label:
    // Assignee), not generic ownership. It therefore receives the bounded
    // Task-role authority below, never the owner/admin arm.
    // AZ-A12 clause 6 (card ee81ee0f): this in-memory equality never matches
    // a Group owner, because a Group never authenticates (clause 3a). A row
    // owned by a Group is therefore never allowed HERE; the fast path falls
    // through to the one SQL adapter, where the Group-owner arm is decided
    // (`groupOwnerCondition`). groupOwnerArmParity.test.ts pins both halves.
    if (samePrincipal(actor, resource.accountOwnerPrincipalId)
      || resource.type !== 'task' && samePrincipal(actor, resource.ownerPrincipalId)) {
      if (!isShepherdOnlyTaskAct(actor, resource.type, action)) {
        return { allowed: true, basis: 'owner' };
      }
    }

    if (action === 'read' && resource.type === 'report' && actor.principalId
      && resource.taskEvidenceReaders?.includes(actor.principalId)) return { allowed: true, basis: 'initiator' };
    const claimantId = resource.claimantPrincipalId ?? (
      resource.type === 'task' ? resource.ownerPrincipalId : null
    );
    if (!isShepherdOnlyTaskAct(actor, resource.type, action) && samePrincipal(actor, claimantId)) {
      if (['read', 'write', 'claim', 'finish', 'release'].includes(action)) {
        return { allowed: true, basis: 'claimant' };
      }
    }
    if (samePrincipal(actor, resource.shepherdPrincipalId)) {
      if (action === 'read' || action === 'shepherd' || action === 'release') {
        return { allowed: true, basis: 'shepherd' };
      }
    }
    if (isShepherdOnlyTaskAct(actor, resource.type, action)) {
      return { allowed: false, denial: 'NO_AUTHORITY' };
    }
    if (samePrincipal(actor, resource.verifierPrincipalId)) {
      // Section 6.8: `verify` through the exact-Verifier arm only when the
      // chain guard is known to pass; otherwise the SQL predicate decides.
      if (action === 'read' || action === 'verify' && resource.verifierGuarded === false) {
        return { allowed: true, basis: 'verifier' };
      }
    }
    // Compatibility window for Tasks created before assignable Verifiers:
    // the legacy verifier-capable identities may judge only while no exact
    // Verifier is assigned. Once the server-written field is set, identity
    // equality above is the sole Verifier arm.
    if (
      resource.type === 'task' &&
      action === 'verify' &&
      !resource.verifierPrincipalId &&
      resource.verificationNone !== true &&
      (actor.role === 'qa' || actor.role === 'reviewer')
    ) {
      return { allowed: true, basis: 'verifier' };
    }

    if (
      action === 'read' &&
      (samePrincipal(actor, resource.creatorPrincipalId) || samePrincipal(actor, resource.spawnedByPrincipalId))
    ) {
      return { allowed: true, basis: 'initiator' };
    }

    const live = grants.filter((grant) => grant.resourceType === resource.type && active(grant, now));
    const exact = live.find((grant) => grant.resourceId === resource.id && grantAllows(grant.verb, action));
    if (exact) return { allowed: true, basis: 'exact-grant' };
    const wildcard = live.find((grant) => grant.resourceId === null && grantAllows(grant.verb, action));
    if (wildcard) return { allowed: true, basis: 'wildcard-grant' };

    if (resource.type === 'task' && resource.inheritedProjectId && !resource.restrictedAccess) {
      const inherited = grants.find((grant) => grant.resourceType === 'project'
        && grant.resourceId === resource.inheritedProjectId && active(grant, now)
        && inheritedProjectGrantAllows(grant.verb, action));
      if (inherited) return { allowed: true, basis: 'inherited-project-grant' };
    }

    if (action === 'read') {
      if (isReportResource(resource.type) && isReportsProjectAccessEnabled('authorizeResource')) {
        const reportProjectId = resource.projectId ?? resource.project ?? resource.inheritedProjectId ?? null;
        if (!reportProjectId) {
          if (visibleToAuthenticated(resource.visibility)) {
            return { allowed: true, basis: 'visibility' };
          }
          return { allowed: false, denial: 'NO_AUTHORITY' };
        }
        // Amendment E1006 (§3.2 rule 6): a Project reader reads every Report of
        // the Project whatever its label, unless it links a restricted Task (or
        // a Task in a confidential Phase) the actor cannot read. In memory that
        // guard is decidable only when the caller hands over every linked Task
        // (`linkedTasks`); without them this arm admits nothing and the SQL
        // predicate, which carries the guard, decides.
        const readsRestrictedLinks = Array.isArray(resource.linkedTasks)
          && resource.linkedTasks.every((linkedTask) => !linkedTask.restrictedAccess
            || this.authorizeResource(actor, 'read', linkedTask, grants, now).allowed);
        if (!isReportsReaderActor(actor) && readsRestrictedLinks) {
          const projectReadable =
            Boolean(resource.projectStewardId && samePrincipal(actor, resource.projectStewardId)) ||
            this.authorizeResource(
              actor,
              'read',
              {
                type: 'project',
                id: reportProjectId,
                visibility: resource.inheritedVisibility ?? resource.projectVisibility ?? 'private',
              },
              grants,
              now,
            ).allowed;
          if (projectReadable) {
            return { allowed: true, basis: 'visibility' };
          }
        }
        return { allowed: false, denial: 'NO_AUTHORITY' };
      }
      // Owner ruling 44ee41f2, extended to the Task by run packet 16896595
      // decision 3: read visibility is the UNION of the resource's OWN
      // visibility and the visibility it INHERITS from its live ancestor
      // chain. The two are INDEPENDENT arms, and the rule is expressed on the
      // resource SHAPE, not on its type - a `??` fallback would be dead code
      // for any resource whose own visibility column is NOT NULL (a Task's is).
      // `restrictedAccess` suppresses the inherited arm only. An absent
      // `inheritedVisibility` - an ORPHAN Task, `project_id IS NULL` - inherits
      // nothing and therefore fails closed.
      if (visibleToAuthenticated(resource.visibility)) {
        return { allowed: true, basis: 'visibility' };
      }
      if (!resource.restrictedAccess && visibleToAuthenticated(resource.inheritedVisibility)) {
        return { allowed: true, basis: 'visibility' };
      }
    }

    return { allowed: false, denial: 'NO_AUTHORITY' };
  }

  /** SQL adapter for list/point parity. All expressions are internal schema
   * identifiers supplied by AuthorizationRepository; no caller text is ever
   * interpolated. Grant arms deliberately compose GrantService's P2.5 seam. */
  /** In-memory task-role/initiator arms shared by the Account fast path and
   * the delegated-actor path (AZ-26: these evaluate on the ACTING identity
   * alone, gated by chain liveness which the middleware enforces). */
  private roleArmDecision(
    actor: AuthorizationActor,
    action: AuthorizationAction,
    resource: AuthorizationResource,
  ): AuthorizationDecision | null {
    if (!actor.principalId) return null;
    if (action === 'read' && resource.type === 'report' && resource.taskEvidenceReaders?.includes(actor.principalId)) {
      return { allowed: true, basis: 'initiator' };
    }
    if (resource.type === 'task') {
      const shepherdOnlyTaskAct = isShepherdOnlyTaskAct(actor, resource.type, action);
      if (!shepherdOnlyTaskAct && ['read', 'write', 'claim', 'finish', 'release'].includes(action)
        && (resource.claimantPrincipalId ?? resource.ownerPrincipalId) === actor.principalId) {
        return { allowed: true, basis: 'claimant' };
      }
      if (!shepherdOnlyTaskAct && (action === 'read' || action === 'claim')
        && !actor.delegation?.links?.length
        && resource.intendedAssigneePrincipalId === actor.principalId
        && !(resource.claimantPrincipalId ?? resource.ownerPrincipalId)) {
        return { allowed: true, basis: 'intended-assignee' };
      }
      if ((action === 'read' || action === 'shepherd' || action === 'release')
        && resource.shepherdPrincipalId === actor.principalId) {
        return { allowed: true, basis: 'shepherd' };
      }
      // TRM Shepherd execution delta v2 section 3.3: the bounded `shepherd-agent`
      // exception. A shepherd-bound Agent of the Task's live Connector
      // Shepherd, minted under a live Warrant held by it whose ceiling names
      // tasks:shepherd: `read` and `shepherd` only.
      if ((action === 'read' || action === 'shepherd')
        && actor.delegation?.links?.[0]?.kind === 'agent' && !actor.delegation.links[0].legacyIdentity
        && actor.delegation.links[0].boundTaskRole === 'shepherd'
        && resource.shepherdAgentPrincipalIds?.includes(actor.principalId)) {
        return { allowed: true, basis: 'shepherd-agent' };
      }
      if (shepherdOnlyTaskAct) return null;
      if ((action === 'read' || action === 'verify' && resource.verifierGuarded === false)
        && resource.verifierPrincipalId === actor.principalId) {
        return { allowed: true, basis: 'verifier' };
      }
      // Section 6.8 (E462 S4b): the bounded AZ-26 exception. A `verifier`
      // Agent of the Task's service Verifier, minted under a live Warrant
      // held by it, outside G(Task): `read` and `verify` only.
      if ((action === 'read' || action === 'verify')
        && actor.delegation?.links?.[0]?.kind === 'agent' && !actor.delegation.links[0].legacyIdentity
        && resource.verifierAgentPrincipalIds?.includes(actor.principalId)) {
        return { allowed: true, basis: 'verifier-agent' };
      }
    }
    if (action === 'read'
      && (resource.creatorPrincipalId === actor.principalId
        || resource.spawnedByPrincipalId === actor.principalId)) {
      return { allowed: true, basis: 'initiator' };
    }
    return null;
  }

  /** The read-visibility UNION as SQL, shared by BOTH SQL planes so the
   * account/legacy arm and the delegation-chain account arm cannot drift from
   * each other or from the point evaluator above (run packet 16896595 §2.3:
   * the same rule expressed three times is one class, not three coordinates).
   * Own visibility and inherited visibility are independent arms;
   * `restrictedAccess` gates only the inherited one; `inheritanceAnchor` is
   * the ancestor-exists conjunct that makes an orphan fail closed. */
  private currentReportsProjectAccess: boolean | null = null;
  private currentReportTaskGuard = '';

  private isSqlReportsProjectAccessOn(override?: boolean): boolean {
    if (override !== undefined) return override;
    if (this.currentReportsProjectAccess !== null) return this.currentReportsProjectAccess;
    return isReportsProjectAccessEnabled('sqlCondition');
  }

  private visibilityArms(resource: AuthorizationSqlResource, reportTaskGuard = this.currentReportTaskGuard): string[] {
    const arms: string[] = [];
    if (resource.visibility) {
      const reportProjectExpr = resource.project;
      if (isReportResource(resource.type) && reportProjectExpr && this.isSqlReportsProjectAccessOn()) {
        arms.push(`(${reportProjectExpr} IS NULL AND ${resource.visibility} IN ('public', 'shared', 'default')${reportTaskGuard})`);
        arms.push(`(${reportProjectExpr} IS NOT NULL AND ${resource.visibility} IN ('public', 'shared', 'default') AND EXISTS (SELECT 1 FROM projects rpt_vis_proj WHERE rpt_vis_proj.id = ${reportProjectExpr} AND rpt_vis_proj.visibility IN ('public', 'shared', 'default'))${reportTaskGuard})`);
      } else {
        arms.push(`${resource.visibility} IN ('public', 'shared', 'default')`);
      }
    }
    if (resource.inheritedVisibility) {
      const inheritanceEnabled = resource.restrictedAccess ? `NOT (${resource.restrictedAccess})` : 'TRUE';
      const anchor = resource.inheritanceAnchor ? `(${resource.inheritanceAnchor}) AND ` : '';
      arms.push(`(${anchor}${inheritanceEnabled} AND ${resource.inheritedVisibility} IN ('public', 'shared', 'default'))`);
    }
    return arms;
  }

  /**
   * `options.withoutAdministratorArm` suppresses the fourth short-circuit
   * below -- the one that returns unconditional TRUE for a NON-DELEGATED
   * `admin`, `operator` or `orchestrator`.
   *
   * It exists for ONE caller: `AuthorizationRepository.selectorCoveredIds`,
   * which answers "does a SELECTOR of this caller's reach this row" for
   * vocabulary amendment A21's `knowledge-contents:read`. A21 is ratified as
   * "always evaluated against an object selector ... never a flat estate-wide
   * grant", and an arm that returns TRUE for a whole role IS a flat
   * estate-wide grant. Owner ruling `623632b0` option (a) settled it: the
   * selector is enforced for every NON-ROOT caller, administrators included.
   *
   * It is opt-IN and defaults to the shipped behaviour, so every other caller
   * of this predicate is byte-identical to before. `root` keeps its A12.1
   * sentinel arm above -- suppressing a role arm is not the same as
   * suppressing the global sentinel.
   */
  sqlCondition(
    actor: AuthorizationActor,
    action: AuthorizationAction,
    resource: AuthorizationSqlResource,
    paramOffset = 1,
    options: { withoutAdministratorArm?: boolean; includeSources?: boolean; reportsProjectAccess?: boolean; assumeMembership?: AssumedGroupMembership; assumeSimulation?: SimulationAssumption } = {},
  ): AuthorizationSqlDecision {
    const prevReportsProjectAccess = this.currentReportsProjectAccess;
    const prevReportTaskGuard = this.currentReportTaskGuard;
    this.currentReportTaskGuard = '';
    if (options.reportsProjectAccess !== undefined) {
      this.currentReportsProjectAccess = options.reportsProjectAccess;
    }
    try {
      return this.sqlConditionInner(actor, action, resource, paramOffset, options);
    } finally {
      this.currentReportsProjectAccess = prevReportsProjectAccess;
      this.currentReportTaskGuard = prevReportTaskGuard;
    }
  }

  private sqlConditionInner(
    actor: AuthorizationActor,
    action: AuthorizationAction,
    resource: AuthorizationSqlResource,
    paramOffset = 1,
    options: { withoutAdministratorArm?: boolean; includeSources?: boolean; reportsProjectAccess?: boolean; assumeMembership?: AssumedGroupMembership; assumeSimulation?: SimulationAssumption } = {},
  ): AuthorizationSqlDecision {
    const reportsProjectAccessOn = this.isSqlReportsProjectAccessOn(options.reportsProjectAccess);
    if (!actor.authenticated) return { sql: 'FALSE', params: [] };
    if (actor.scopes?.includes('root')) return { sql: 'TRUE', params: [], ...(options.includeSources ? { sources: [{ basis: 'root', sql: 'TRUE' }] } : {}) };
    if (actionCeiling(action) > actingCeiling(actor)) return { sql: 'FALSE', params: [] };

    const chain = actor.delegation?.links && actor.delegation.links.length > 1
      && !actor.delegation.links[0].legacyIdentity ? actor.delegation.links : null;

    const shepherdOnlyTaskAct = isShepherdOnlyTaskAct(actor, resource.type, action);
    const suppressAdmin = Boolean(actor.suppressAdministratorArm || options.withoutAdministratorArm);
    if (!options.withoutAdministratorArm
      && !chain && ADMINISTRATOR_ROLES.has(String(actor.role || '').toLowerCase())) {
      if (!actor.suppressAdministratorArm && !shepherdOnlyTaskAct) {
        return { sql: 'TRUE', params: [], ...(options.includeSources ? { sources: [{ basis: 'administrator', sql: 'TRUE' }] } : {}) };
      }
    }

    const params: unknown[] = [];
    const nextParam = (value: unknown): string => {
      params.push(value);
      return `$${paramOffset + params.length - 1}`;
    };
    // The acting-principal parameter binds LAZILY: an action whose arms
    // never reference it (e.g. admin) must not leave an unused  gap —
    // PostgreSQL refuses statements with unreferenced parameters.
    let principalParamMemo: string | null = null;
    const principalParam = (): string | null => {
      if (!actor.principalId) return null;
      if (!principalParamMemo) principalParamMemo = nextParam(actor.principalId);
      return principalParamMemo;
    };
    /**
     * `equality`, but the parameter is bound ONLY when the column exists.
     *
     * `equality` returns null for an absent column — by which time an eager
     * `nextParam` has already pushed, leaving the statement carrying a
     * placeholder nothing references. PostgreSQL refuses that outright:
     * 42P18, "could not determine data type of parameter $n". Binding inside
     * the guard makes the pair inseparable, so the hazard cannot be
     * reintroduced by adding another optional column (card dae6b980).
     */
    const equalityLazy = (column: string | undefined, value: unknown): string | null =>
      (column ? equality(column, nextParam(value)) : null);

    const arms: string[] = [];
    const sources: Array<{ basis: string; sql: string; gate?: string }> = [];
    const addArm = (basis: string, sql: string): void => { arms.push(sql); sources.push({ basis, sql }); };
    const addPrincipalArm = (column: string | undefined, basis = 'owner'): void => {
      if (!column || !actor.principalId) return;
      const param = principalParam();
      const arm = param ? equality(column, param) : null;
      if (arm) addArm(basis, arm);
    };

    // Card e48fff86 (owner ruling E1247): THE DELETED-REPORT GATE. A
    // soft-deleted Report is admitted only through the existing Report owner
    // arm (author or account owner equal to the caller; on a delegated chain,
    // equal to the chain's Account link, under every link's own() cap as
    // before) or the administrator arm (non-delegated: the early TRUE above;
    // delegated: an administrator Account link). It is ANDed onto the whole
    // predicate and onto every source, for every action, so every other arm
    // (grants, Task roles, Project read, Task evidence, visibility, object
    // roles, Group owners) is closed on a tombstone and the row is concealed
    // exactly as a Report that never existed.
    //
    // Owner ruling E1252 ("Yes, Account counts"), for READ only: the Account
    // behind the Connector or Agent that wrote the Report also counts as its
    // owner. The author is resolved up its delegation chain by the existing
    // Account-subtree resolver (`accountSubtreeSql`: the parentless Account,
    // then its Connectors and Agents by `parent_principal_id`, whatever their
    // status, so a revoked or disabled Agent's Account still reads). Write,
    // delete, archive, admin and hard delete keep the plain owner equality.
    const reportTombstone = (): string => resource.deletedAt
      ?? `(SELECT gate_r.deleted_at FROM reports gate_r WHERE gate_r.id = ${resource.id})`;
    // Owner ruling E1252 ("Yes, Account counts"), for READ of a soft-deleted
    // Report only: the Account behind the authoring Connector or Agent also
    // counts as its owner, even without an account-owner field or
    // no Project/grant arm reaches that Account. Live Reports and non-read
    // actions keep plain owner equality.
    const e1252DeletedOwnerArm = (accountParam: () => string): string | null => {
      if (action !== 'read' || !isReportResource(resource.type) || !resource.owner) return null;
      return `(${reportTombstone()} IS NOT NULL AND ${resource.owner} IN (${accountSubtreeSql(accountParam())}))`;
    };
    const deletedReportGate = (): string | null => {
      if (!isReportResource(resource.type)) return null;
      const tombstone = reportTombstone();
      const ownerParts: string[] = [];
      if (chain) {
        const accountLink = chain[chain.length - 1];
        if (!accountLink.parentPrincipalId && !actor.suppressAdministratorArm
          && ADMINISTRATOR_ROLES.has(String(accountLink.role || '').toLowerCase())) {
          return null;
        }
        if (!accountLink.parentPrincipalId) {
          for (const column of [resource.owner, resource.accountOwner]) {
            const arm = equalityLazy(column, accountLink.principalId);
            if (arm) ownerParts.push(arm);
          }
          if (action === 'read' && resource.owner) {
            ownerParts.push(`${resource.owner} IN (${accountSubtreeSql(nextParam(accountLink.principalId))})`);
          }
        }
      } else if (actor.principalId) {
        for (const column of [resource.owner, resource.accountOwner]) {
          if (!column) continue;
          const arm = equality(column, principalParam()!);
          if (arm) ownerParts.push(arm);
        }
        if (action === 'read' && resource.owner) {
          ownerParts.push(`${resource.owner} IN (${accountSubtreeSql(principalParam()!)})`);
        }
      }
      return `(${tombstone} IS NULL${ownerParts.length ? ` OR ${ownerParts.join(' OR ')}` : ''})`;
    };
    const deletedGate = deletedReportGate();
    const gated = (sql: string): string => (deletedGate ? `(${sql} AND ${deletedGate})` : sql);

    if (action === 'read' && resource.type === 'report') {
      for (const column of resource.taskEvidenceReaders || []) addPrincipalArm(column, 'task-evidence-reader');
      if (resource.taskEvidenceAudience && actor.principalId) addArm('task-evidence-reader', `${principalParam()}::uuid = ANY(${resource.taskEvidenceAudience})`);
    }
    // Task-ROLE and initiator arms: the ACTING identity alone (AZ-26).
    if (resource.type === 'task' && actor.principalId) {
      if (!shepherdOnlyTaskAct && ['read', 'write', 'claim', 'finish', 'release'].includes(action)) {
        const column = resource.claimant ?? resource.owner;
        if (column) {
          const claimant = equality(column, principalParam()!);
          if (claimant) addArm('claimant', claimant);
        }
      }
      if (!shepherdOnlyTaskAct) {
        if ((action === 'read' || action === 'claim') && !chain && resource.intendedAssignee && resource.owner) {
          addArm('intended-assignee', `(${resource.intendedAssignee} = ${principalParam()!} AND ${resource.owner} IS NULL)`);
          addArm('intended-assignee', `(${resource.owner} IS NULL AND ${intendedAssigneeGroupMemberCondition(resource.intendedAssignee, principalParam()!)})`);
        }
      }
      if (action === 'read' || action === 'shepherd' || action === 'release') {
        const shepherdSelGuard = resource.type === 'task' && resource.shepherd
          ? selectionArmSqlByExpr(resource.id, 'shepherd', resource.shepherd)
          : null;
        if (resource.shepherd) {
          const shepherd = equality(resource.shepherd, principalParam()!);
          if (shepherd) addArm('shepherd', shepherdSelGuard ? `(${shepherd} AND ${shepherdSelGuard})` : shepherd);
          if (!chain && !actor.delegation?.links?.[0]?.parentPrincipalId) {
            addArm('shepherd', roleGroupMemberCondition(resource.shepherd, principalParam()!));
          }
        }
        // TRM Shepherd execution delta v2 section 3.3: the `shepherd-agent`
        // arm, on the ACTING shepherd-bound Agent alone, decided once per
        // statement (as `verifier-agent`). `read` and `shepherd` only.
        const actingAgent = actor.delegation?.links?.[0];
        if (action !== 'release' && resource.shepherd && actingAgent?.kind === 'agent'
          && !actingAgent.legacyIdentity && actingAgent.boundTaskRole === 'shepherd') {
          // SD-C2's selectability re-check, decided once on the bound Task like the arm (card 9b761f09).
          const armSql = shepherdAgentArmSql(resource.id, `${principalParam()!}::uuid`);
          addArm('shepherd-agent', shepherdSelGuard
            ? `(${armSql} AND ${boundTaskSelectionArmSql(`${principalParam()!}::uuid`, 'shepherd')})` : armSql);
        }
      }
      if (!shepherdOnlyTaskAct && (action === 'read' || action === 'verify')) {
        const verifierSelGuard = resource.type === 'task' && resource.verifier
          ? selectionArmSqlByExpr(resource.id, 'verifier', resource.verifier)
          : null;
        if (resource.verifier) {
          const verifier = equality(resource.verifier, principalParam()!);
          // Section 6.8 (E462 S4b, VM-N1): the chain guard on the exact-
          // Verifier `verify` arm when the Verifier is not a person. A shape
          // without the column fails closed for `verify`.
          if (verifier && action === 'read') addArm('verifier', verifierSelGuard ? `(${verifier} AND ${verifierSelGuard})` : verifier);
          else if (verifier && resource.verificationNone) {
            const baseVerifier = `(${verifier} AND NOT ${exactVerifierGuardedSql(resource.id)})`;
            addArm('verifier', verifierSelGuard ? `(${baseVerifier} AND ${verifierSelGuard})` : baseVerifier);
          }
          if (!chain && !actor.delegation?.links?.[0]?.parentPrincipalId) {
            const groupVerifier = roleGroupMemberCondition(resource.verifier, principalParam()!);
            if (action === 'read') {
              addArm('verifier', groupVerifier);
            } else if (action === 'verify' && resource.verificationNone) {
              const notClaimant = resource.owner ? `(${resource.owner} IS NULL OR ${resource.owner} <> ${principalParam()!})` : 'TRUE';
              const notIntended = resource.intendedAssignee ? `(${resource.intendedAssignee} IS NULL OR ${resource.intendedAssignee} <> ${principalParam()!})` : 'TRUE';
              addArm(
                'verifier',
                `(${groupVerifier} AND ${notClaimant} AND ${notIntended} AND NOT (${principalParam()!}::uuid IN ${guardedPrincipalsSql(resource.id)}) AND NOT (${principalParam()!}::uuid IN ${currentRoundReviewMoversSql(resource.id)}))`,
              );
            }
          }
        }
        // Section 6.8: the `verifier-agent` arm, on the ACTING Agent alone,
        // decided once per statement, never per Task row (card 9b761f09), and
        // so is SD-C2's selectability re-check on it: rendered per row it was
        // a correlated subplan on every Task of the Agent's board list.
        const acting = actor.delegation?.links?.[0];
        if (resource.verificationNone && acting?.kind === 'agent' && !acting.legacyIdentity) {
          const agentSql = verifierAgentArmSql(resource.id, `${principalParam()!}::uuid`);
          addArm('verifier-agent', verifierSelGuard
            ? `(${agentSql} AND ${boundTaskSelectionArmSql(`${principalParam()!}::uuid`, 'verifier')})` : agentSql);
        }
      }
      if (
        !shepherdOnlyTaskAct &&
        action === 'verify' &&
        resource.verifier &&
        (actor.role === 'qa' || actor.role === 'reviewer')
      ) {
        // Section 6.8 (VM-N4): a `none` Task is never judged by the legacy arm.
        addArm('legacy-verifier', resource.verificationNone
          ? `(${resource.verifier} IS NULL AND NOT ${resource.verificationNone})`
          : `${resource.verifier} IS NULL`);
      }
    }
    if (action === 'read' && actor.principalId) {
      for (const column of [resource.creator, resource.spawnedBy]) {
        if (!column) continue;
        const initiator = equality(column, principalParam()!);
        if (initiator) addArm('initiator', initiator);
      }
    }

    // B4: suppress project/visibility-inherited Report reads whenever ANY Task linked via
    // source_task_id, task_ids, or live task_references is restricted and unreadable by taskActor.
    // Declared before the bound-task-context arm, which applies it to the
    // Agent's parent Account (row 2086774).
    const computeReportRestrictedGuard = (taskActor: AuthorizationActor): string => {
      if (
        action !== 'read' ||
        !isReportResource(resource.type) ||
        !resource.project ||
        !resource.visibility ||
        !reportsProjectAccessOn
      ) {
        return '';
      }
      const taskReadDecision = this.sqlCondition(
        taskActor,
        'read',
        {
          type: 'task',
          id: 'rpt_t.id',
          owner: 'rpt_t.owner_principal_id',
          accountOwner: 'COALESCE(rpt_t.account_owner_principal_id, rpt_t_p.owner_principal_id)',
          creator: 'rpt_t.creator_principal_id',
          visibility: 'rpt_t.visibility',
          claimant: 'rpt_t.owner_principal_id',
          shepherd: 'rpt_t.shepherd_principal_id',
          verifier: 'rpt_t.verifier_principal_id',
          verificationNone: 'rpt_t.verification_none',
          inheritedVisibility: 'rpt_t_p.visibility',
          project: 'rpt_t.project_id',
          phase: 'rpt_t.phase_id',
          phaseRestrictedAccess: 'COALESCE(rpt_t_ph.restricted_access, FALSE)',
          taskRestrictedAccess: 'rpt_t.restricted_access',
          restrictedAccess: '(rpt_t.restricted_access OR COALESCE(rpt_t_ph.restricted_access, FALSE))',
          inheritanceAnchor: "rpt_t.project_id IS NOT NULL AND rpt_t_p.status = 'active'",
          projectOwner: 'rpt_t_p.owner_principal_id',
        },
        paramOffset + params.length,
        { withoutAdministratorArm: options.withoutAdministratorArm, reportsProjectAccess: reportsProjectAccessOn, ...(options.assumeMembership ? { assumeMembership: options.assumeMembership } : {}), ...(options.assumeSimulation ? { assumeSimulation: options.assumeSimulation } : {}) },
      );
      const rptAlias = resource.id.includes('.') ? resource.id.split('.')[0] : 'r';
      // Row 2086753: the linked Tasks are DRIVEN from the Report row (its
      // source Task, each element of its Task id array, each live Task
      // Reference row) and joined to `tasks` on its primary key. The previous
      // form matched `tasks` with an OR over the three links, which no index
      // serves, so it scanned every Task once per guarded Report. Same three
      // links, same existential meaning: a NULL source Task, an empty array or
      // a missing Task joins nothing.
      const taskLinkFrom = `(SELECT ${rptAlias}.source_task_id AS task_id WHERE ${rptAlias}.source_task_id IS NOT NULL UNION SELECT rpt_ti.task_id FROM unnest(COALESCE(${rptAlias}.task_ids, ARRAY[]::uuid[])) AS rpt_ti(task_id) UNION SELECT rpt_tr.task_id FROM task_references rpt_tr WHERE rpt_tr.kind = 'report' AND rpt_tr.target_id = ${resource.id} AND rpt_tr.unlinked_at IS NULL) rpt_link`;
      const taskRestrictedJoin = `FROM tasks rpt_t LEFT JOIN phases rpt_t_ph ON rpt_t_ph.id = rpt_t.phase_id LEFT JOIN projects rpt_t_p ON rpt_t_p.id = rpt_t.project_id WHERE rpt_t.id = rpt_link.task_id AND (rpt_t.restricted_access OR COALESCE(rpt_t_ph.restricted_access, FALSE))`;
      if (taskReadDecision.sql === 'FALSE') {
        return ` AND NOT EXISTS (SELECT 1 FROM ${taskLinkFrom} WHERE EXISTS (SELECT 1 ${taskRestrictedJoin}))`;
      }
      if (taskReadDecision.sql !== 'TRUE') {
        params.push(...taskReadDecision.params);
        return ` AND NOT EXISTS (SELECT 1 FROM ${taskLinkFrom} WHERE EXISTS (SELECT 1 ${taskRestrictedJoin} AND NOT COALESCE((${taskReadDecision.sql}), FALSE)))`;
      }
      return '';
    };

    // §8.2 (RH-P3.AZ-S5, AZ-19): READ authority for a minted Agent DEFAULTS
    // to its TASK CONTEXT — the bound Task, its Phase and its Project.
    // Like the task-role arms this evaluates on the ACTING identity alone
    // (AZ-26), gated by the middleware chain liveness; anything beyond the
    // context needs an explicit ceiling grant through own()/sources (T22:
    // off-context reads keep refusing; broad read is an explicit act,
    // never a side effect of warrant breadth).
    {
      const actingLink = actor.delegation?.links?.[0];
      if (action === 'read' && actingLink?.kind === 'agent'
        && actingLink.boundTaskId && !actingLink.legacyIdentity) {
        if (resource.type === 'task') {
          addArm('bound-task-context', `${resource.id} = ${nextParam(actingLink.boundTaskId)}`);
        } else if (resource.type === 'phase') {
          addArm('bound-task-context', `${resource.id} IN (SELECT ctx.phase_id FROM tasks ctx WHERE ctx.id = ${nextParam(actingLink.boundTaskId)} AND ctx.phase_id IS NOT NULL)`);
        } else if (resource.type === 'project') {
          addArm('bound-task-context', `${resource.id} IN (SELECT ctx.project_id FROM tasks ctx WHERE ctx.id = ${nextParam(actingLink.boundTaskId)} AND ctx.project_id IS NOT NULL)`);
        } else if (
          isReportResource(resource.type) &&
          Boolean(resource.project) &&
          reportsProjectAccessOn &&
          !isReportsReaderActor(actor)
        ) {
          const reportProjectCol = resource.project!;
          const accountLink = actor.delegation?.links?.find((link) => !link.parentPrincipalId);
          let accountProjectGate = 'TRUE';
          if (
            accountLink &&
            (suppressAdmin || !ADMINISTRATOR_ROLES.has(String(accountLink.role || '').toLowerCase()))
          ) {
            const accountProjectDecision = this.sqlCondition(
              {
                principalId: accountLink.principalId,
                handle: actor.handle,
                role: accountLink.role ?? 'user',
                scopes: actor.scopes,
                authenticated: true,
              },
              'read',
              {
                type: 'project',
                id: 'rpt_agent_proj.id',
                owner: RPT_AGENT_PROJ_OWNER_COL,
                visibility: 'rpt_agent_proj.visibility',
              },
              paramOffset + params.length,
              { withoutAdministratorArm: suppressAdmin, reportsProjectAccess: reportsProjectAccessOn, ...(options.assumeMembership ? { assumeMembership: options.assumeMembership } : {}), ...(options.assumeSimulation ? { assumeSimulation: options.assumeSimulation } : {}) },
            );
            params.push(...accountProjectDecision.params);
            accountProjectGate = `EXISTS (SELECT 1 FROM projects rpt_agent_proj WHERE rpt_agent_proj.id = ${reportProjectCol} AND (${accountProjectDecision.sql}))`;
          }
          // Row 2086774 (own ∩ parent): the parent Account's own Report arms
          // conceal a Report linked to a restricted Task, or to a Task in a
          // confidential Phase, that the Account cannot read (B4). This arm
          // applies the SAME guard for the SAME Account, so the bound Task
          // context never reads a Report its parent is refused; the bound
          // Task's own links get no exemption. With no Account link there is
          // no parent to bound the arm by, so it admits nothing.
          const accountRestrictedGuard = accountLink
            ? computeReportRestrictedGuard({
              principalId: accountLink.principalId,
              handle: actor.handle,
              role: accountLink.role ?? 'user',
              scopes: actor.scopes,
              authenticated: true,
              suppressAdministratorArm: Boolean(actor.suppressAdministratorArm),
            })
            : ' AND FALSE';
          // Row 2086782 (own ∩ parent across the WHOLE chain): every
          // intermediate link between the Agent and its Account (a Connector)
          // bounds the arm too, not the Account alone. Each link is evaluated
          // with its own authority - the chain from that link up to the
          // Account, the same live own() ∩ parent intersection it reads with
          // when it acts - through the two gates the Account gets above: it
          // must read the Report's Project, and its restricted-link guard
          // applies. A Connector whose own() is `parent` therefore changes
          // nothing; a narrower one narrows its Agents.
          let chainLinkProjectGates = '';
          let chainLinkGuards = '';
          const delegationLinks = actor.delegation?.links ?? [];
          for (let linkIndex = 1; linkIndex < delegationLinks.length; linkIndex += 1) {
            const parentLink = delegationLinks[linkIndex];
            if (!parentLink.parentPrincipalId) continue;
            const linkActor: AuthorizationActor = {
              principalId: parentLink.principalId,
              handle: actor.handle,
              role: parentLink.role ?? 'user',
              scopes: actor.scopes,
              authenticated: true,
              suppressAdministratorArm: suppressAdmin,
              delegation: { links: delegationLinks.slice(linkIndex) },
            };
            const linkProjectDecision = this.sqlCondition(
              linkActor,
              'read',
              {
                type: 'project',
                id: 'rpt_agent_link_proj.id',
                owner: RPT_AGENT_LINK_PROJ_OWNER_COL,
                visibility: 'rpt_agent_link_proj.visibility',
              },
              paramOffset + params.length,
              { withoutAdministratorArm: suppressAdmin, reportsProjectAccess: reportsProjectAccessOn, ...(options.assumeMembership ? { assumeMembership: options.assumeMembership } : {}), ...(options.assumeSimulation ? { assumeSimulation: options.assumeSimulation } : {}) },
            );
            params.push(...linkProjectDecision.params);
            chainLinkProjectGates += ` AND EXISTS (SELECT 1 FROM projects rpt_agent_link_proj WHERE rpt_agent_link_proj.id = ${reportProjectCol} AND (${linkProjectDecision.sql}))`;
            chainLinkGuards += computeReportRestrictedGuard(linkActor);
          }
          // Amendment E1006: no label conjunct; the gates and guards above bound it.
          addArm(
            'bound-task-context',
            `(${reportProjectCol} IS NOT NULL AND ${reportProjectCol} IN (SELECT ctx.project_id FROM tasks ctx WHERE ctx.id = ${nextParam(actingLink.boundTaskId)} AND ctx.project_id IS NOT NULL) AND ${accountProjectGate}${chainLinkProjectGates}${accountRestrictedGuard}${chainLinkGuards})`,
          );
        }
      }
    }

    // Object-authority core for ONE principal id: the wildcard-grant and
    // profile seams (AZ-S1/AZ-S2), verb-for-verb.
    const assumedForPrincipal = (principalId: string | null | undefined): AssumedGroupMembership | undefined => {
      const sim = options.assumeSimulation;
      const am = options.assumeMembership ?? (sim?.kind === 'membership' ? sim : undefined);
      if (!am || !principalId) return undefined;
      if (am.candidatePrincipalId && am.candidatePrincipalId !== principalId) return undefined;
      return am;
    };

    const assumedSimulationForPrincipal = (principalId: string | null | undefined): SimulationAssumption | undefined => {
      const sim = options.assumeSimulation;
      if (!sim || !principalId) return undefined;
      if (sim.candidatePrincipalId && sim.candidatePrincipalId !== principalId) return undefined;
      return sim;
    };

    const coreBasis = new Map<string, string>();
    const authorityCore = (principalId: string): string[] => {
      const assumed = assumedForPrincipal(principalId);
      const sim = assumedSimulationForPrincipal(principalId);
      const assumeGrant = sim?.kind === 'grant' ? sim : undefined;
      const parts: string[] = [];
      for (const verb of ['read', 'write', 'use', 'invoke', 'admin'] as GrantVerb[]) {
        if (!grantAllows(verb, action)) continue;
        const seam = (assumed || assumeGrant)
          ? grantService.activeGrantCondition(paramOffset + params.length, {
            excludeVehicleRole: true,
            ...(assumed ? { assumeMembership: assumed } : {}),
            ...(assumeGrant ? { assumeGrant } : {}),
          })
          : grantService.activeGrantCondition(paramOffset + params.length, { excludeVehicleRole: true });
        const renderedGrantSql = renderAuthoritySeam(seam.sql, resource.id, resource.project);
        // [2086752] Separating exact `g.resource_id = <col>` from typed wildcard
        // `g.resource_id IS NULL` into `(EXISTS exact OR EXISTS wildcard)` inside the
        // predicate lets PostgreSQL evaluate exact probes via `ix_grants_resource` and
        // fold the wildcard check into a 1-time InitPlan, avoiding 5000x full-type scans
        // while keeping `GrantService.activeGrantCondition`'s single `EXISTS` shape intact.
        const combinedResourceClause = `AND (g.resource_id = ${resource.id} OR (g.resource_id IS NULL AND g.resource_type <> 'surface')) `;
        const grantSql = renderedGrantSql.includes(combinedResourceClause)
          ? `(${renderedGrantSql.replace(combinedResourceClause, `AND g.resource_id = ${resource.id} `)} OR ${renderedGrantSql.replace(combinedResourceClause, `AND (g.resource_id IS NULL AND g.resource_type <> 'surface') `)})`
          : renderedGrantSql;
        parts.push(grantSql); coreBasis.set(grantSql, 'grant');
        params.push(...seam.bind(principalId, resource.type, verb));
        const profileSeam = assumed
          ? accessProfileService.activeProfileCondition(paramOffset + params.length, { assumeMembership: assumed })
          : accessProfileService.activeProfileCondition(paramOffset + params.length);
        const profileSql = renderAuthoritySeam(profileSeam.sql, resource.id, resource.project);
        parts.push(profileSql); coreBasis.set(profileSql, 'profile');
        params.push(...profileSeam.bind(principalId, resource.type, verb));
      }
      // 0e6f09a0: exact live Project Grants only, inside this SAME per-principal
      // core so the delegation intersection and final Agent bound-Task cap
      // remain outside the new source. No Project Profile or ownership arm.
      // (Group Project ownership reaches a Task through the SEPARATE
      // Account-side arm `groupOwnerArms`, AZ-A12 clause 7(b), never here.)
      // Missing shape metadata fails closed; Phase shapes acquire no new arm.
      if (resource.type === 'task' && resource.project
        && resource.inheritanceAnchor && resource.restrictedAccess) {
        for (const verb of ['read', 'write', 'admin'] as GrantVerb[]) {
          if (!inheritedProjectGrantAllows(verb, action)) continue;
          const seam = grantService.activeGrantCondition(paramOffset + params.length, {
            exactOnly: true,
            ...(assumed ? { assumeMembership: assumed } : {}),
            ...(assumeGrant ? { assumeGrant } : {}),
          });
          const inheritedSql = `((${resource.inheritanceAnchor}) AND NOT (${resource.restrictedAccess})`
            + ` AND ${renderAuthoritySeam(seam.sql, resource.project)})`;
          parts.push(inheritedSql); coreBasis.set(inheritedSql, 'inherited-project-grant');
          params.push(...seam.bind(principalId, 'project', verb));
        }
      }
      return parts;
    };

    // AZ-A12 clauses 6-8 (card ee81ee0f): the Group-owner arm. It is an
    // ACCOUNT-SIDE arm only - rendered on the Account plane below and on the
    // Account link of the delegation chain, beside the person owner arm, and
    // NEVER inside `authorityCore`, which delegated links evaluate too.
    //
    // The tier is chosen HERE, in TypeScript, from the action
    // (`groupOwnerTierFor`): read/use/invoke need the member (use) tier;
    // write/claim/finish/release need a live owner or manager (edit tier);
    // admin, shepherd and verify have no tier, so no Group arm is rendered for
    // them at all. Both parts read ONE fragment (`groupOwnerCondition`).
    //
    // Part 1, the owner arm (clause 6, and clause 7(a) for Tasks): X is the
    // owner value the person arm reads - the Project owner, the Phase's
    // Project owner, the Task's COALESCE(account owner, Project owner), the
    // Report's account owner. A restricted Phase or Task (`restrictedAccess`)
    // suppresses the USE tier only; managers and owners keep the edit tier on
    // it, as a person owner keeps the owner arm.
    //
    // Part 2, the inherited path (clause 7(b)): a Task is also reached by its
    // PROJECT's owning Group - the use tier gives `read`, the edit tier the
    // ordinary Task write subset (`inheritedProjectGrantAllows('write', ·)`),
    // never admin, shepherd, verify, use or invoke - only while the Project
    // anchor holds and the Task is not restricted (every tier suppressed).
    // Missing shape metadata fails closed, as the 0e6f09a0 arm does.
    const groupTier = groupOwnerTierFor(action);
    const groupOwnerArms = (account: () => string, principalId: string): Array<{ basis: 'group-owner' | 'group-project-owner'; sql: string }> => {
      if (!groupTier || !GROUP_OWNABLE_TYPES.includes(resource.type)) return [];
      const assumed = assumedForPrincipal(principalId);
      const assumedOwnerInput = () => (assumed
        ? { assumeMembership: { groupParam: nextParam(assumed.groupId), tier: assumed.tier, syntheticBlank: assumed.syntheticBlank } }
        : {});
      const found: Array<{ basis: 'group-owner' | 'group-project-owner'; sql: string }> = [];
      const ownerValue = resource.type === 'task' || resource.type === 'report' ? resource.accountOwner : resource.owner;
      if (ownerValue) {
        if (groupTier === 'edit') {
          found.push({ basis: 'group-owner', sql: groupOwnerCondition({ owner: ownerValue, account: account(), tier: 'edit', ...assumedOwnerInput() }) });
        } else if (resource.restrictedAccess) {
          const member = groupOwnerCondition({ owner: ownerValue, account: account(), tier: 'use', ...assumedOwnerInput() });
          const steward = groupOwnerCondition({ owner: ownerValue, account: account(), tier: 'edit', ...assumedOwnerInput() });
          found.push({ basis: 'group-owner', sql: `((NOT (${resource.restrictedAccess}) AND ${member}) OR ${steward})` });
        } else {
          found.push({ basis: 'group-owner', sql: groupOwnerCondition({ owner: ownerValue, account: account(), tier: 'use', ...assumedOwnerInput() }) });
        }
      }
      if (resource.type === 'task' && resource.projectOwner && resource.inheritanceAnchor && resource.restrictedAccess
        && inheritedProjectGrantAllows('write', action)) {
        const tier = action === 'read' ? 'use' : 'edit';
        found.push({
          basis: 'group-project-owner',
          sql: `((${resource.inheritanceAnchor}) AND NOT (${resource.restrictedAccess})`
            + ` AND ${groupOwnerCondition({ owner: resource.projectOwner, account: account(), tier, ...assumedOwnerInput() })})`,
        });
      }
      return found;
    };

    // Wave 10 (E950): Account-side delegated object-role grants & inherited
    // Project/Confidential-Phase roles (strictly non-escalation; never invoked
    // by Connectors/Agents without Account-side standing and their own cap).
    const objectRoleArms = (account: () => string, principalId: string): Array<{
      basis: 'object-role' | 'inherited-project-role' | 'inherited-phase-role';
      sql: string;
    }> => {
      const assumed = assumedForPrincipal(principalId);
      const sim = assumedSimulationForPrincipal(principalId);
      const assumedRoleInput = () => ({
        ...(assumed ? { assumeMembership: { groupParam: nextParam(assumed.groupId), syntheticBlank: assumed.syntheticBlank } } : {}),
        ...(sim?.kind === 'objectRole' ? {
          assumeObjectRole: {
            objectTypeParam: nextParam(sim.objectType),
            objectIdParam: nextParam(sim.objectId),
            roleParam: nextParam(sim.role),
            subjectTypeParam: nextParam(sim.subjectType),
            subjectIdParam: nextParam(sim.subjectId),
            syntheticBlank: sim.syntheticBlank,
          },
        } : {}),
        ...(sim?.kind === 'phaseRole' ? {
          assumePhaseRole: {
            phaseIdParam: nextParam(sim.phaseId),
            roleParam: nextParam(sim.role),
            subjectTypeParam: nextParam(sim.subjectType),
            subjectIdParam: nextParam(sim.subjectId),
            syntheticBlank: sim.syntheticBlank,
          },
        } : {}),
      });
      const clauses: Array<{
        basis: 'object-role' | 'inherited-project-role' | 'inherited-phase-role';
        targetClause: string;
        standaloneSql: () => string;
      }> = [];
      const directRoles = allowedRolesForAction(action);
      if (directRoles.length > 0 && isObjectAccessType(resource.type)) {
        const rolesSql = `ARRAY[${directRoles.map((r) => `'${r}'`).join(', ')}]::text[]`;
        clauses.push({
          basis: 'object-role',
          targetClause: `(org.object_type = '${resource.type}' AND org.object_id = ${resource.id} AND org.role = ANY(${rolesSql}::text[]))`,
          standaloneSql: () => activeObjectRoleCondition({
            objectTypeSql: `'${resource.type}'`,
            objectIdSql: resource.id,
            accountParam: account(),
            rolesSql,
            ...assumedRoleInput(),
          }),
        });
      }
      const inheritedRoles = inheritedRolesForAction(action);
      if (inheritedRoles.length > 0) {
        const rolesSql = `ARRAY[${inheritedRoles.map((r) => `'${r}'`).join(', ')}]::text[]`;
        if (resource.type === 'phase' && resource.project && resource.restrictedAccess) {
          const phaseAnchor = resource.inheritanceAnchor
            ? `(${resource.inheritanceAnchor})`
            : `(${resource.project} IS NOT NULL AND EXISTS (SELECT 1 FROM projects obj_role_p WHERE obj_role_p.id = ${resource.project} AND obj_role_p.status = 'active'))`;
          clauses.push({
            basis: 'inherited-project-role',
            targetClause: `(${phaseAnchor} AND NOT (${resource.restrictedAccess}) AND org.object_type = 'project' AND org.object_id = ${resource.project} AND org.role = ANY(${rolesSql}::text[]))`,
            standaloneSql: () => `(${phaseAnchor} AND NOT (${resource.restrictedAccess}) AND ${activeObjectRoleCondition({
              objectTypeSql: "'project'",
              objectIdSql: resource.project!,
              accountParam: account(),
              rolesSql,
              ...assumedRoleInput(),
            })})`,
          });
        } else if (resource.type === 'task') {
          if (resource.project && resource.inheritanceAnchor && resource.restrictedAccess) {
            clauses.push({
              basis: 'inherited-project-role',
              targetClause: `((${resource.inheritanceAnchor}) AND NOT (${resource.restrictedAccess}) AND org.object_type = 'project' AND org.object_id = ${resource.project} AND org.role = ANY(${rolesSql}::text[]))`,
              standaloneSql: () => `((${resource.inheritanceAnchor}) AND NOT (${resource.restrictedAccess}) AND ${activeObjectRoleCondition({
                objectTypeSql: "'project'",
                objectIdSql: resource.project!,
                accountParam: account(),
                rolesSql,
                ...assumedRoleInput(),
              })})`,
            });
          }
          if (resource.phase && resource.inheritanceAnchor && resource.phaseRestrictedAccess && resource.taskRestrictedAccess) {
            clauses.push({
              basis: 'inherited-phase-role',
              targetClause: `((${resource.inheritanceAnchor}) AND (${resource.phaseRestrictedAccess}) AND NOT (${resource.taskRestrictedAccess}) AND org.object_type = 'phase' AND org.object_id = ${resource.phase} AND org.role = ANY(${rolesSql}::text[]))`,
              standaloneSql: () => `((${resource.inheritanceAnchor}) AND (${resource.phaseRestrictedAccess}) AND NOT (${resource.taskRestrictedAccess}) AND ${activeObjectRoleCondition({
                objectTypeSql: "'phase'",
                objectIdSql: resource.phase!,
                accountParam: account(),
                rolesSql,
                ...assumedRoleInput(),
              })})`,
            });
          }
        }
      }
      if (clauses.length === 0) return [];
      if (!options.includeSources) {
        return [{
          basis: 'object-role',
          sql: activeObjectRoleTargetsCondition({
            targetClauses: clauses.map((c) => c.targetClause),
            accountParam: account(),
            ...assumedRoleInput(),
          }),
        }];
      }
      return clauses.map((c) => ({ basis: c.basis, sql: c.standaloneSql() }));
    };

    const projectReportReadArm = (projectActor: AuthorizationActor, restrictedGuard: string): string | null => {
      const reportProjectCol = resource.project;
      if (
        action !== 'read' ||
        !isReportResource(resource.type) ||
        !reportProjectCol ||
        !resource.visibility ||
        !reportsProjectAccessOn ||
        !projectActor.principalId ||
        isReportsReaderActor(projectActor)
      ) {
        return null;
      }
      const projectDecision = this.sqlCondition(
        projectActor,
        'read',
        { ...REPORT_PROJECT_READ_SHAPE },
        paramOffset + params.length,
        { withoutAdministratorArm: suppressAdmin, reportsProjectAccess: reportsProjectAccessOn, ...(options.assumeMembership ? { assumeMembership: options.assumeMembership } : {}), ...(options.assumeSimulation ? { assumeSimulation: options.assumeSimulation } : {}) },
      );
      if (projectDecision.sql === 'FALSE') return null;
      params.push(...projectDecision.params);
      // Amendment E1006 (§3.2 rule 6): whatever the Report's label says; the
      // restricted-link guard is still ANDed on.
      return `(${reportProjectCol} IS NOT NULL AND EXISTS (SELECT 1 FROM projects rpt_proj WHERE rpt_proj.id = ${reportProjectCol} AND (${projectDecision.sql}))${restrictedGuard})`;
    };

    const roleGrantGateSql = (principalIds: string[]): string => {
      const base = roleGrantSql(principalIds);
      if (base === 'FALSE') return 'FALSE';
      if (resource.type !== 'task') return base;
      return `(${base} AND ${roleGrantSelectionGateSql(nextParam(resource.type), resource.id, nextParam(principalIds))})`;
    };

    // AZ-A10 clause 4: a live, role-linked row landed on the acting or a
    // delegated chain identity supplies the Account-side positive source.
    // Its exact tuple and date are checked here; explicit own() caps below
    // remain a final AND on every delegated link.
    const roleGrantSql = (principalIds: string[]): string => {
      if (!principalIds.length) return 'FALSE';
      const accepted = (['read', 'write', 'use', 'invoke', 'admin'] as GrantVerb[])
        .filter(verb => grantAllows(verb, action));
      if (!accepted.length) return 'FALSE';
      const grantees = nextParam(principalIds);
      const resourceType = nextParam(resource.type);
      const verbs = nextParam(accepted);
      return `EXISTS (SELECT 1 FROM access_vehicle_links role_link
        JOIN grants role_grant ON role_grant.id = role_link.target_id
        JOIN tasks role_task ON role_task.id = role_link.task_id
        WHERE role_link.vehicle_kind = 'role' AND role_link.target_kind = 'grant'
          AND role_task.status NOT IN ('completed', 'archived')
          AND role_grant.grantee_type = 'principal'
          AND role_grant.grantee_id = ANY(${grantees}::uuid[])
          AND role_grant.resource_type = ${resourceType}
          AND role_grant.resource_id = ${resource.id}
          AND role_grant.verb = ANY(${verbs}::text[])
          AND (role_grant.expires_at IS NULL OR role_grant.expires_at > clock_timestamp())
          AND (role_link.expires_at IS NULL OR role_link.expires_at > clock_timestamp()))`;
    };

    if (!chain) {
      // Account / legacy plane: the pre-S3 arms, unchanged in meaning.
      if (!shepherdOnlyTaskAct) {
        addPrincipalArm(resource.accountOwner);
      }
      if (resource.type !== 'task') addPrincipalArm(resource.owner);
      if (actor.principalId) {
        const e1252Arm = e1252DeletedOwnerArm(() => principalParam()!);
        if (e1252Arm) addArm('owner', e1252Arm);
      }
      // §5.1 / AZ-A12 clause 8: a Group tier is never evaluated on a PARENTED
      // acting identity (a legacy delegated identity reaches this plane).
      if (actor.principalId && !actor.delegation?.links?.[0]?.parentPrincipalId) {
        if (!shepherdOnlyTaskAct) {
          for (const arm of groupOwnerArms(() => principalParam()!, actor.principalId)) addArm(arm.basis, arm.sql);
          for (const arm of objectRoleArms(() => principalParam()!, actor.principalId)) addArm(arm.basis, arm.sql);
        }
      }
      if (!shepherdOnlyTaskAct && actor.principalId) {
        for (const sql of authorityCore(actor.principalId)) addArm(coreBasis.get(sql)!, sql);
        addArm('role-grant', roleGrantGateSql([actor.principalId]));
      }
      if (action === 'read') {
        const reportTaskGuard = computeReportRestrictedGuard(actor);
        for (const sql of this.visibilityArms(resource, reportTaskGuard)) addArm('visibility', sql);
        const projArm = projectReportReadArm(actor, reportTaskGuard);
        if (projArm) addArm('project-report-read', projArm);
      }
      let outSql = gated(arms.length > 0 ? `(${arms.join(' OR ')})` : 'FALSE');
      for (const source of sources) source.sql = gated(source.sql);
      if (isReportsReaderActor(actor) && isReportResource(resource.type) && Boolean(resource.project) && reportsProjectAccessOn) {
        outSql = `(${outSql} AND ${resource.project} IS NULL)`;
        for (const source of sources) source.sql = `(${source.sql} AND ${resource.project} IS NULL)`;
      }
      return { sql: outSql, params, ...(options.includeSources ? { sources } : {}) };
    }

    // ── The delegation chain intersection (AZ-S3, §5.1/AZ-26) ──────────
    // effective(acting) = own(acting) ∩ own(intermediate)… ∩
    // authority(Account), each side live. A NON-legacy delegated link with
    // no own_expression contributes FALSE — inheritance is never implicit
    // (AZ-24). The own-rule selector shapes mirror the profile rules.
    const ownRuleSql = (rules: DelegationOwnRule[]): string[] =>
      this.ownRulesSql(rules, resource, action, nextParam);

    // The assigned-Connector arm skips only the Account's positive object
    // source. Every explicit delegated own() cap remains a final AND.
    if (!shepherdOnlyTaskAct && action === 'claim' && resource.type === 'task' && resource.assignedClaimEligible
      && resource.assignedClaimPrincipal && chain[0].kind === 'service'
      && actor.principalId) {
      const caps = chain.filter(link => link.parentPrincipalId).map(link => {
        const own = link.ownExpression;
        if (!own || (own.scopes !== 'parent' && !own.scopes.some(s => s === 'tasks:write'))) return 'FALSE';
        const objects = ownObjectsFor(link) ?? [];
        if (objects === 'parent') return 'TRUE';
        const parts = ownRuleSql(objects);
        return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
      });
      addArm('assigned-connector-claim', `(${resource.assignedClaimEligible} AND ${resource.assignedClaimPrincipal}=${principalParam()} AND ${caps.join(' AND ')})`);
    }
    // Row 2086790 (amendment E1006, §3.2 rule 6: hidden while "the actor cannot
    // read" a linked restricted Task): every parented link whose own() is not
    // `parent` - the acting Connector or Agent and any Connector between it and
    // the Account - brings its OWN restricted-link guard, built for its own
    // authority (the chain from that link up to the Account, live), and the
    // guard is ANDed onto the whole Account side. The Account's guard alone let
    // a Connector that cannot read a restricted Task read the Reports linked to
    // it through its Account. A `parent` link has exactly its parent's
    // authority, so it adds nothing; a synthetic gateway link is not a principal
    // with authority of its own.
    let chainLinkReportGuards = '';
    if (action === 'read') {
      for (let linkIndex = 0; linkIndex < chain.length; linkIndex += 1) {
        const guardLink = chain[linkIndex];
        if (!guardLink.parentPrincipalId || guardLink.syntheticOboLink || ownObjectsFor(guardLink) === 'parent') continue;
        chainLinkReportGuards += computeReportRestrictedGuard({
          principalId: guardLink.principalId,
          handle: actor.handle,
          role: guardLink.role ?? 'user',
          scopes: actor.scopes,
          authenticated: true,
          suppressAdministratorArm: Boolean(actor.suppressAdministratorArm),
          delegation: { links: chain.slice(linkIndex) },
        });
      }
    }
    const sides: string[] = [];
    const chainSources: Array<{ basis: string; sql: string }> = [];
    for (let index = 0; index < chain.length; index += 1) {
      const link = chain[index];
      const isAccount = !link.parentPrincipalId;
      if (isAccount) {
        // §5.1 (review 6c7d68d2 B2): effective(parent) for a
        // root/administrator Account is BOARD-WIDE object authority — the
        // Account side is the superset TRUE, while root itself remains
        // non-delegable (the child's scopes were already stripped) and the
        // owner-plane route gates still bind every mutation surface.
        if (!shepherdOnlyTaskAct && !actor.suppressAdministratorArm && ADMINISTRATOR_ROLES.has(String(link.role || '').toLowerCase())) {
          sides.push(chainLinkReportGuards ? `(TRUE${chainLinkReportGuards})` : 'TRUE');
          chainSources.push({ basis: 'account-administrator', sql: 'TRUE' });
          continue;
        }
        const accountParts: string[] = [];
        // §5.1/AZ-26 (review e5e437a0 B3): Task-ROLE authority
        // (claimant/shepherd/verifier/initiator) evaluates on the ACTING
        // identity alone and NEVER inherits down the chain. For tasks the
        // 'owner' column IS the claimant field, so the Account owner arm is
        // omitted entirely — no parameter is bound for it (an unreferenced
        // placeholder would break the prepared statement) — and a delegated
        // child must reach a task through an independent Account
        // object-authority source (grant/profile), not because its ancestor
        // claims it.
        // The capability-plane resources personality and service declare no
        // owner column at all, so this arm binds nothing for them (equalityLazy
        // of an absent column), the same reason the task case is excluded
        // above. A skill declares `s.owner_principal_id` (AZ-A12 M-c, migration
        // 162), so its person owner's Account takes this arm.
        if (resource.type !== 'task') {
          const ownerArm = equalityLazy(resource.owner, link.principalId);
          if (ownerArm) { accountParts.push(ownerArm); chainSources.push({ basis: 'account-owner', sql: ownerArm }); }
          const e1252Arm = e1252DeletedOwnerArm(() => nextParam(link.principalId));
          if (e1252Arm) { accountParts.push(e1252Arm); chainSources.push({ basis: 'account-owner', sql: e1252Arm }); }
        }
        if (!shepherdOnlyTaskAct) {
          const accountOwnerArm = equalityLazy(resource.accountOwner, link.principalId);
          if (accountOwnerArm) { accountParts.push(accountOwnerArm); chainSources.push({ basis: 'account-owner', sql: accountOwnerArm }); }
        }
        // AZ-A12 clause 8: the Group-owner arm on the ACCOUNT link only, bound
        // to the Account's id (lazily, once per statement). Every delegated
        // own() cap below stays a final AND over it.
        if (!shepherdOnlyTaskAct) {
          let accountGroupParam: string | null = null;
          for (const arm of groupOwnerArms(() => accountGroupParam ?? (accountGroupParam = nextParam(link.principalId)), link.principalId)) {
            accountParts.push(arm.sql);
            chainSources.push({ basis: `account-${arm.basis}`, sql: arm.sql });
          }
          if (!link.kind || link.kind === 'human') {
            for (const arm of objectRoleArms(() => accountGroupParam ?? (accountGroupParam = nextParam(link.principalId)), link.principalId)) {
              accountParts.push(arm.sql);
              chainSources.push({ basis: arm.basis, sql: arm.sql });
            }
          }
        }
        if (!shepherdOnlyTaskAct) {
          const accountCore = authorityCore(link.principalId);
          accountParts.push(...accountCore);
          chainSources.push(...accountCore.map(sql => ({ basis: coreBasis.get(sql)!, sql })));
          const roleSource = roleGrantGateSql(chain.filter(item => item.parentPrincipalId && !item.syntheticOboLink).map(item => item.principalId));
          accountParts.push(roleSource);
          chainSources.push({ basis: 'role-grant', sql: roleSource });
        }
        const accountReportActor: AuthorizationActor = {
          principalId: link.principalId,
          handle: actor.handle,
          role: link.role ?? 'user',
          scopes: actor.scopes,
          authenticated: true,
          suppressAdministratorArm: Boolean(actor.suppressAdministratorArm),
        };
        const reportTaskGuard = action === 'read' ? computeReportRestrictedGuard(accountReportActor) : '';
        const savedReportTaskGuard = this.currentReportTaskGuard;
        this.currentReportTaskGuard = reportTaskGuard;
        if (action === 'read') {
          const visibility = this.visibilityArms(resource);
          accountParts.push(...visibility);
          chainSources.push(...visibility.map(sql => ({ basis: 'visibility', sql })));
        }
        this.currentReportTaskGuard = savedReportTaskGuard;
        if (action === 'read' && !chain[0].boundTaskId) {
          const projArm = projectReportReadArm(accountReportActor, reportTaskGuard);
          if (projArm) {
            accountParts.push(projArm);
            chainSources.push({ basis: 'project-report-read', sql: projArm });
          }
        }
        sides.push(accountParts.length > 0 ? `((${accountParts.join(' OR ')})${chainLinkReportGuards})` : 'FALSE');
      } else {
        // §5.1 / E744 (Option A1): a parented non-legacy link contributes its
        // stored own() cap directly. Direct grants and Access profiles on a
        // Connector or Agent are not read here; AZ-A10 role-linked rows enter
        // on the Account side (and below for an empty-list bound Agent).
        const own = link.ownExpression;
        if (!own) {
          sides.push('FALSE');
          continue;
        }
        let capSql: string;
        // Read own() as stored. A bound Agent's empty list can admit only
        // live AZ-A10 role-linked grants, still under every other cap.
        const objects = ownObjectsFor(link) ?? [];
        if (objects === 'parent') {
          capSql = (
            action === 'read' &&
            isReportResource(resource.type) &&
            Boolean(resource.project) &&
            reportsProjectAccessOn &&
            Boolean(link.boundTaskId) &&
            !link.legacyIdentity
          )
            ? `${resource.project} IS NULL`
            : 'TRUE';
        } else if (shepherdOnlyTaskAct) {
          capSql = 'FALSE';
        } else {
          const capParts = ownRuleSql(objects);
          const reportProjectCol = resource.project;
          const projectRules = (
            action === 'read' &&
            isReportResource(resource.type) &&
            Boolean(reportProjectCol) &&
            reportsProjectAccessOn &&
            !link.boundTaskId
          )
            ? objects.filter((rule) => rule.resourceType === 'project')
            : [];
          if (projectRules.length > 0 && reportProjectCol) {
            const projectCapParts: string[] = [];
            for (const rule of projectRules) {
              if (!rule.verbs.some((verb) => grantAllows(verb, action))) continue;
              if (rule.selectorForm === 'all-of-type') {
                projectCapParts.push('TRUE');
              } else if (rule.selectorForm === 'exact') {
                projectCapParts.push(`${reportProjectCol} = ANY(${nextParam(rule.selectorIds)}::uuid[])`);
              } else if (rule.selectorForm === 'all-except') {
                projectCapParts.push(`NOT (${reportProjectCol} = ANY(${nextParam(rule.selectorIds)}::uuid[]))`);
              }
            }
            const projectCapSql = projectCapParts.length > 0 ? `(${projectCapParts.join(' OR ')})` : 'FALSE';
            const exactReportParts = ownRuleSql(
              objects.filter((rule) => isReportResource(rule.resourceType) && rule.selectorForm === 'exact'),
            );
            const broadReportParts = ownRuleSql(
              objects.filter((rule) => !isReportResource(rule.resourceType) || rule.selectorForm !== 'exact'),
            );
            const combinedCapParts: string[] = [...exactReportParts];
            if (broadReportParts.length > 0) {
              combinedCapParts.push(
                `((${broadReportParts.join(' OR ')}) AND (${reportProjectCol} IS NULL OR ${projectCapSql}))`,
              );
            }
            if (projectCapParts.length > 0) {
              // Amendment E1006: the own() Project cap admits the Project's
              // Reports whatever their label; the Account side (rule 6 and
              // every link's restricted-link guard) still has to admit them.
              combinedCapParts.push(`(${reportProjectCol} IS NOT NULL AND ${projectCapSql})`);
            }
            capSql = combinedCapParts.length > 0 ? `(${combinedCapParts.join(' OR ')})` : 'FALSE';
          } else {
            capSql = capParts.length > 0 ? `(${capParts.join(' OR ')})`
              : (objects.length === 0 && link.kind === 'agent' && link.boundTaskId && !link.legacyIdentity
                ? roleGrantGateSql([link.principalId]) : 'FALSE');
          }
        }
        sides.push(capSql);
      }
    }
    const chainSql = `(${sides.join(' AND ')})`;
    addArm('delegation-chain', chainSql);
    // Matching Account sources contribute only when the full intersection
    // survives. Task-role/context bypass arms never turn these into sources.
    sources.push(...chainSources.map(source => ({ ...source, gate: 'delegation-chain' })));

    let sql = arms.length > 0 ? `(${arms.join(' OR ')})` : 'FALSE';

    // §8.2 bound-task FINAL write cap (T36, review B5): an Agent's write-class
    // authority NEVER leaves its bound task — role arms included.
    if (chain[0].kind === 'agent' && action !== 'read' && resource.type === 'task') {
      if (!chain[0].boundTaskId) return { sql: 'FALSE', params: [] };
      if (!chain[0].legacyIdentity && !boundTaskRoleAllows(chain[0].boundTaskRole, action)) {
        return { sql: 'FALSE', params: [] };
      }
      const bound = nextParam(chain[0].boundTaskId);
      sql = `(${sql} AND ${resource.id} = ${bound})`;
      for (const source of sources) source.sql = `(${source.sql} AND ${resource.id} = ${bound})`;
    }

    if (
      chain[0].syntheticOboLink === true
      && Array.isArray(chain[0].venueProjectFilterIds)
      && (resource.type === 'project' || resource.type === 'phase' || resource.type === 'task' || isReportResource(resource.type))
    ) {
      const allowedIds = chain[0].venueProjectFilterIds;
      if (allowedIds.length === 0) return { sql: 'FALSE', params: [] };
      let venuePerimeterSql: string;
      if (resource.type === 'project') {
        const filterParam = nextParam(allowedIds);
        venuePerimeterSql = `${resource.id} = ANY(${filterParam}::uuid[])`;
      } else if (resource.type === 'phase' || resource.type === 'task') {
        if (!resource.project) return { sql: 'FALSE', params: [] };
        const filterParam = nextParam(allowedIds);
        venuePerimeterSql = `(${resource.project} IS NOT NULL AND ${resource.project} = ANY(${filterParam}::uuid[]))`;
      } else {
        const filterParam = nextParam(allowedIds);
        venuePerimeterSql = `EXISTS (SELECT 1 FROM reports gvf_r LEFT JOIN tasks gvf_t ON gvf_t.id = gvf_r.source_task_id WHERE gvf_r.id = ${resource.id} AND (gvf_r.project_id = ANY(${filterParam}::uuid[]) OR gvf_t.project_id = ANY(${filterParam}::uuid[])))`;
      }
      sql = `(${sql} AND ${venuePerimeterSql})`;
      for (const source of sources) source.sql = `(${source.sql} AND ${venuePerimeterSql})`;
    }

    sql = gated(sql);
    for (const source of sources) source.sql = gated(source.sql);
    return { sql, params, ...(options.includeSources ? { sources } : {}) };
  }


  /**
   * Index-friendly CTE-backed Task read predicate for list/board/summary
   * queries (card 0a0c9ef6). Semantically identical to
   * `sqlCondition(actor, 'read', resource, paramOffset)` for `tasks t`, but
   * precomputes group memberships, grants, access profile rules, object role
   * grants, restricted phases, and project arms once in `MATERIALIZED` CTEs
   * instead of running correlated SubPlans and 200k-row phase/project PK
   * lookups per Task row.
   */
  taskReadListWithCtes(
    actor: AuthorizationActor,
    resource: AuthorizationSqlResource,
    paramOffset = 1,
  ): TaskReadCteDecision {
    const baseFrom = 'tasks t';
    if (resource.type !== 'task') {
      const fallback = this.sqlCondition(actor, 'read', resource, paramOffset);
      return { ctes: [], from: baseFrom, sql: fallback.sql, params: fallback.params };
    }
    if (!actor.authenticated) return { ctes: [], from: baseFrom, sql: 'FALSE', params: [] };
    if (actor.scopes?.includes('root')) return { ctes: [], from: baseFrom, sql: 'TRUE', params: [] };
    if (actionCeiling('read') > actingCeiling(actor)) return { ctes: [], from: baseFrom, sql: 'FALSE', params: [] };

    const chain = actor.delegation?.links && actor.delegation.links.length > 1
      && !actor.delegation.links[0].legacyIdentity ? actor.delegation.links : null;

    if (!chain && !actor.suppressAdministratorArm
      && ADMINISTRATOR_ROLES.has(String(actor.role || '').toLowerCase())) {
      return { ctes: [], from: baseFrom, sql: 'TRUE', params: [] };
    }

    if (
      chain && chain[0].syntheticOboLink === true
      && Array.isArray(chain[0].venueProjectFilterIds)
      && (chain[0].venueProjectFilterIds.length === 0 || !resource.project)
    ) {
      return { ctes: [], from: baseFrom, sql: 'FALSE', params: [] };
    }

    const {
      id: idCol,
      owner: claimantCol,
      intendedAssignee: intendedCol,
      shepherd: shepherdCol,
      verifier: verifierCol,
      creator: creatorCol,
      visibility: visCol,
      project: projCol,
      phase: phaseCol,
      taskRestrictedAccess: taskRestrCol,
      directAccountOwner: directAccOwnerCol,
      projectOwner: projOwnerCol,
    } = resource;

    const params: unknown[] = [];
    const nextParam = (value: unknown): string => {
      params.push(value);
      return `$${paramOffset + params.length - 1}`;
    };

    const readVerbs = (['read', 'write', 'use', 'invoke', 'admin'] as GrantVerb[])
      .filter((verb) => grantAllows(verb, 'read'));
    const projVerbs = (['read', 'write', 'admin'] as GrantVerb[])
      .filter((verb) => inheritedProjectGrantAllows(verb, 'read'));
    const objRoles = allowedRolesForAction('read');
    const inhRoles = inheritedRolesForAction('read');

    let actingParamMemo: string | null = null;
    const actingParam = (): string | null => {
      if (!actor.principalId) return null;
      if (!actingParamMemo) actingParamMemo = nextParam(actor.principalId);
      return actingParamMemo;
    };

    const actingArms: string[] = [];
    const actingLink = actor.delegation?.links?.[0];
    if (actor.principalId) {
      if (claimantCol) actingArms.push(`${claimantCol} = ${actingParam()!}`);
      if (!chain && intendedCol && claimantCol) {
        actingArms.push(`(${intendedCol} = ${actingParam()!} AND ${claimantCol} IS NULL)`);
      }
      if (shepherdCol) {
        const shepherdEq = `${shepherdCol} = ${actingParam()!}`;
        actingArms.push(`(${shepherdEq} AND ${selectionArmSqlByExpr(idCol, 'shepherd', shepherdCol)})`);
        if (actingLink?.kind === 'agent' && !actingLink.legacyIdentity && actingLink.boundTaskRole === 'shepherd') {
          const armSql = shepherdAgentArmSql(idCol, `${actingParam()!}::uuid`);
          actingArms.push(`(${armSql} AND ${boundTaskSelectionArmSql(`${actingParam()!}::uuid`, 'shepherd')})`);
        }
      }
      if (verifierCol) {
        const verifierEq = `${verifierCol} = ${actingParam()!}`;
        actingArms.push(`(${verifierEq} AND ${selectionArmSqlByExpr(idCol, 'verifier', verifierCol)})`);
      }
      if (resource.verificationNone && actingLink?.kind === 'agent' && !actingLink.legacyIdentity) {
        const agentSql = verifierAgentArmSql(idCol, `${actingParam()!}::uuid`);
        actingArms.push(verifierCol
          ? `(${agentSql} AND ${boundTaskSelectionArmSql(`${actingParam()!}::uuid`, 'verifier')})`
          : agentSql);
      }
      if (creatorCol) actingArms.push(`${creatorCol} = ${actingParam()!}`);
      if (actingLink?.kind === 'agent' && actingLink.boundTaskId && !actingLink.legacyIdentity) {
        actingArms.push(`${idCol} = ${nextParam(actingLink.boundTaskId)}`);
      }
    }

    const ctes: string[] = [];
    const buildAccountSide = (
      acctId: string | null,
      includeGroupOwner: boolean,
      includeObjectRole: boolean,
      roleGrantIds: string[],
    ): string => {
      if (!acctId) {
        ctes.push(`_tr_restricted_phases(id) AS MATERIALIZED (SELECT ph.id FROM phases ph WHERE ph.restricted_access = TRUE)`);
        ctes.push(`_tr_public_projects(id) AS MATERIALIZED (SELECT p.id FROM projects p WHERE p.status = 'active' AND p.visibility IN ('public', 'shared', 'default'))`);
        const visParts: string[] = [];
        if (visCol) visParts.push(`${visCol} IN ('public', 'shared', 'default')`);
        if (projCol && taskRestrCol && phaseCol) {
          visParts.push(`(${projCol} IS NOT NULL AND NOT ${taskRestrCol} AND (${phaseCol} IS NULL OR ${phaseCol} NOT IN (SELECT _rp.id FROM _tr_restricted_phases _rp)) AND ${projCol} IN (SELECT _pp.id FROM _tr_public_projects _pp))`);
        }
        return visParts.length > 0 ? `(${visParts.join(' OR ')})` : 'FALSE';
      }

      const acctParam = (!chain && actor.principalId === acctId) ? actingParam()! : nextParam(acctId);
      const readVerbsParam = nextParam(readVerbs);
      const projVerbsParam = nextParam(projVerbs);

      ctes.push(`_tr_member_groups AS MATERIALIZED (${grantService.activeMemberGroupIdsSql(acctParam)})`);
      if (includeGroupOwner) {
        ctes.push(`_tr_use_groups AS MATERIALIZED (${groupOwnerCteGroupIdsSql(acctParam, 'use')})`);
        ctes.push(`_tr_edit_groups AS MATERIALIZED (${groupOwnerCteGroupIdsSql(acctParam, 'edit')})`);
      }
      if (includeObjectRole && objRoles.length > 0) {
        ctes.push(`_tr_human_ok AS MATERIALIZED (SELECT ${activeHumanPrincipalSql(acctParam)} AS ok)`);
      }
      ctes.push(`_tr_restricted_phases(id) AS MATERIALIZED (SELECT ph.id FROM phases ph WHERE ph.restricted_access = TRUE)`);
      ctes.push(`_tr_active_projects(id) AS MATERIALIZED (SELECT p.id FROM projects p WHERE p.status = 'active')`);
      if (projOwnerCol) {
        ctes.push(`_tr_acct_owned_projects(id) AS MATERIALIZED (SELECT p.id FROM projects p WHERE ${projOwnerCol} = ${acctParam})`);
        if (includeGroupOwner) {
          ctes.push(`_tr_group_owned_projects(id) AS MATERIALIZED (SELECT p.id FROM projects p WHERE ${projOwnerCol} IN (SELECT _ug.id FROM _tr_use_groups _ug))`);
          ctes.push(`_tr_steward_owned_projects(id) AS MATERIALIZED (SELECT p.id FROM projects p WHERE ${projOwnerCol} IN (SELECT _eg.id FROM _tr_edit_groups _eg))`);
        }
      }

      const unrestrictedProjArms: string[] = ["p.visibility IN ('public', 'shared', 'default')"];
      if (includeGroupOwner && projOwnerCol) {
        unrestrictedProjArms.push(`${projOwnerCol} IN (SELECT _ug.id FROM _tr_use_groups _ug)`);
      }
      if (projVerbs.length > 0) {
        unrestrictedProjArms.push(`p.id IN (${grantService.activeGrantExactIdsSql({
          principalParam: acctParam,
          resourceType: 'project',
          verbsParam: projVerbsParam,
          memberGroupsCte: '_tr_member_groups',
        })})`);
      }
      if (includeObjectRole && inhRoles.length > 0) {
        const inhRolesSql = `ARRAY[${inhRoles.map((r) => `'${r}'`).join(', ')}]::text[]`;
        unrestrictedProjArms.push(`((SELECT ok FROM _tr_human_ok) AND p.id IN (${activeObjectRoleObjectIdsSql({
          objectType: 'project',
          accountParam: acctParam,
          rolesSql: inhRolesSql,
          activeGroupsCte: includeGroupOwner ? '_tr_use_groups' : undefined,
        })}))`);
      }
      ctes.push(`_tr_unrestricted_projects(id) AS MATERIALIZED (SELECT p.id FROM projects p WHERE p.status = 'active' AND (${unrestrictedProjArms.join(' OR ')}))`);

      const wildcardGrantSql = readVerbs.length > 0
        ? grantService.activeGrantWildcardExistsSql({
          principalParam: acctParam,
          resourceType: 'task',
          verbsParam: readVerbsParam,
          excludeRoleRows: true,
          memberGroupsCte: '_tr_member_groups',
        })
        : 'FALSE';
      const allOfTypeProfileSql = readVerbs.length > 0
        ? `EXISTS (${accessProfileService.activeProfileRuleQuery({
          principalParam: acctParam,
          resourceType: 'task',
          verbsParam: readVerbsParam,
          selectorForm: 'all-of-type',
          memberGroupsCte: '_tr_member_groups',
        })})`
        : 'FALSE';
      ctes.push(`_tr_global_task_ok AS MATERIALIZED (SELECT (${wildcardGrantSql} OR ${allOfTypeProfileSql}) AS ok)`);

      const directTaskQueries: string[] = [];
      if (readVerbs.length > 0) {
        directTaskQueries.push(grantService.activeGrantExactIdsSql({
          principalParam: acctParam,
          resourceType: 'task',
          verbsParam: readVerbsParam,
          excludeRoleRows: true,
          memberGroupsCte: '_tr_member_groups',
        }));
        directTaskQueries.push(accessProfileService.activeProfileRuleQuery({
          principalParam: acctParam,
          resourceType: 'task',
          verbsParam: readVerbsParam,
          selectorForm: 'exact',
          memberGroupsCte: '_tr_member_groups',
        }));
      }
      if (includeObjectRole && objRoles.length > 0) {
        const objRolesSql = `ARRAY[${objRoles.map((r) => `'${r}'`).join(', ')}]::text[]`;
        directTaskQueries.push(`SELECT org_t.id FROM (${activeObjectRoleObjectIdsSql({
          objectType: 'task',
          accountParam: acctParam,
          rolesSql: objRolesSql,
          activeGroupsCte: includeGroupOwner ? '_tr_use_groups' : undefined,
        })}) org_t(id) WHERE (SELECT ok FROM _tr_human_ok)`);
      }
      if (roleGrantIds.length > 0 && readVerbs.length > 0) {
        const rgParam = nextParam(roleGrantIds);
        directTaskQueries.push(grantService.activeRoleLinkedTaskIdsSql(rgParam, readVerbsParam));
      }
      ctes.push(`_tr_direct_task_ids(id) AS MATERIALIZED (${directTaskQueries.length > 0 ? directTaskQueries.join(' UNION ') : 'SELECT NULL::uuid AS id WHERE FALSE'})`);

      if (readVerbs.length > 0) {
        ctes.push(`_tr_profile_projects(id) AS MATERIALIZED (SELECT DISTINCT id FROM (${accessProfileService.activeProfileRuleQuery({
          principalParam: acctParam,
          resourceType: 'task',
          verbsParam: readVerbsParam,
          selectorForm: 'all-in-project',
          memberGroupsCte: '_tr_member_groups',
        })}) pp)`);
        ctes.push(`_tr_all_except_rules AS MATERIALIZED (${accessProfileService.activeProfileRuleQuery({
          principalParam: acctParam,
          resourceType: 'task',
          verbsParam: readVerbsParam,
          selectorForm: 'all-except',
          memberGroupsCte: '_tr_member_groups',
        })})`);
      } else {
        ctes.push(`_tr_profile_projects(id) AS MATERIALIZED (SELECT NULL::uuid AS id WHERE FALSE)`);
        ctes.push(`_tr_all_except_rules AS MATERIALIZED (SELECT NULL::uuid[] AS selector_ids WHERE FALSE)`);
      }

      if (includeObjectRole && inhRoles.length > 0) {
        const inhRolesSql = `ARRAY[${inhRoles.map((r) => `'${r}'`).join(', ')}]::text[]`;
        ctes.push(`_tr_role_phases(id) AS MATERIALIZED (${activeObjectRoleObjectIdsSql({
          objectType: 'phase',
          accountParam: acctParam,
          rolesSql: inhRolesSql,
          activeGroupsCte: includeGroupOwner ? '_tr_use_groups' : undefined,
        })})`);
      }

      const acctArms: string[] = ['(SELECT ok FROM _tr_global_task_ok)'];
      if (directAccOwnerCol && projCol && projOwnerCol) {
        acctArms.push(`${directAccOwnerCol} = ${acctParam}`);
        acctArms.push(`(${directAccOwnerCol} IS NULL AND ${projCol} IN (SELECT _aop.id FROM _tr_acct_owned_projects _aop))`);
        if (includeGroupOwner) {
          acctArms.push(`${directAccOwnerCol} IN (SELECT _eg.id FROM _tr_edit_groups _eg)`);
          acctArms.push(`(${directAccOwnerCol} IS NULL AND ${projCol} IN (SELECT _sop.id FROM _tr_steward_owned_projects _sop))`);
          if (taskRestrCol && phaseCol) {
            acctArms.push(`(NOT ${taskRestrCol} AND (${phaseCol} IS NULL OR ${phaseCol} NOT IN (SELECT _rp.id FROM _tr_restricted_phases _rp)) AND (${directAccOwnerCol} IN (SELECT _ug.id FROM _tr_use_groups _ug) OR (${directAccOwnerCol} IS NULL AND ${projCol} IN (SELECT _gop.id FROM _tr_group_owned_projects _gop))))`);
          }
        }
      }
      acctArms.push(`${idCol} IN (SELECT _dt.id FROM _tr_direct_task_ids _dt)`);
      if (projCol) {
        acctArms.push(`(${projCol} IS NOT NULL AND ${projCol} IN (SELECT _prp.id FROM _tr_profile_projects _prp))`);
      }
      acctArms.push(`EXISTS (SELECT 1 FROM _tr_all_except_rules exc WHERE NOT (${idCol} = ANY(COALESCE(exc.selector_ids, ARRAY[]::uuid[]))))`);
      if (visCol) {
        acctArms.push(`${visCol} IN ('public', 'shared', 'default')`);
      }
      if (projCol && taskRestrCol && phaseCol) {
        acctArms.push(`(${projCol} IS NOT NULL AND NOT ${taskRestrCol} AND (${phaseCol} IS NULL OR ${phaseCol} NOT IN (SELECT _rp.id FROM _tr_restricted_phases _rp)) AND ${projCol} IN (SELECT _up.id FROM _tr_unrestricted_projects _up))`);
        if (includeObjectRole && inhRoles.length > 0) {
          acctArms.push(`((SELECT ok FROM _tr_human_ok) AND ${projCol} IS NOT NULL AND ${projCol} IN (SELECT _ap.id FROM _tr_active_projects _ap) AND NOT ${taskRestrCol} AND ${phaseCol} IN (SELECT _rp.id FROM _tr_restricted_phases _rp) AND ${phaseCol} IN (SELECT _rph.id FROM _tr_role_phases _rph))`);
        }
      }
      return `(${acctArms.join(' OR ')})`;
    };

    if (!chain) {
      const includeGroup = Boolean(actor.principalId && !actor.delegation?.links?.[0]?.parentPrincipalId);
      const includeObjRole = includeGroup && isObjectRoleSharingEnabled();
      const accountSql = buildAccountSide(
        actor.principalId,
        includeGroup,
        includeObjRole,
        actor.principalId ? [actor.principalId] : [],
      );
      const allArms = [...actingArms, accountSql];
      return { ctes, from: baseFrom, sql: `(${allArms.join(' OR ')})`, params };
    }

    const sides: string[] = [];
    const roleGrantIds = chain.filter((item) => item.parentPrincipalId && !item.syntheticOboLink).map((item) => item.principalId);
    for (const link of chain) {
      if (!link.parentPrincipalId) {
        if (!actor.suppressAdministratorArm && ADMINISTRATOR_ROLES.has(String(link.role || '').toLowerCase())) {
          sides.push('TRUE');
        } else {
          const objRoleOk = (!link.kind || link.kind === 'human') && isObjectRoleSharingEnabled();
          sides.push(buildAccountSide(link.principalId, true, objRoleOk, roleGrantIds));
        }
      } else {
        const own = link.ownExpression;
        if (!own) {
          sides.push('FALSE');
          continue;
        }
        const objects = ownObjectsFor(link) ?? [];
        if (objects === 'parent') {
          sides.push('TRUE');
        } else {
          const capParts = this.ownRulesSql(objects, resource, 'read', nextParam);
          if (capParts.length > 0) {
            sides.push(`(${capParts.join(' OR ')})`);
          } else if (objects.length === 0 && link.kind === 'agent' && link.boundTaskId && !link.legacyIdentity) {
            const rgParam = nextParam([link.principalId]);
            const rgVerbsParam = nextParam(readVerbs);
            sides.push(grantService.activeRoleLinkedTaskExistsSql(rgParam, idCol, rgVerbsParam));
          } else {
            sides.push('FALSE');
          }
        }
      }
    }

    const chainSql = `(${sides.join(' AND ')})`;
    let sql = `(${[...actingArms, chainSql].join(' OR ')})`;
    if (chain[0].syntheticOboLink === true && Array.isArray(chain[0].venueProjectFilterIds)) {
      const filterParam = nextParam(chain[0].venueProjectFilterIds);
      sql = `(${sql} AND (${projCol!} IS NOT NULL AND ${projCol!} = ANY(${filterParam}::uuid[])))`;
    }
    return { ctes, from: baseFrom, sql, params };
  }

  private ownRulesSql(
    rules: Array<{
      resourceType: GrantResourceType;
      selectorForm: SelectorForm;
      selectorIds: string[];
      verbs: GrantVerb[];
    }>,
    resource: AuthorizationSqlResource,
    action: AuthorizationAction,
    nextParam: (value: unknown) => string,
  ): string[] {
    const parts: string[] = [];
    for (const rule of rules) {
      if (rule.resourceType !== resource.type) continue;
      if (!rule.verbs.some((verb) => grantAllows(verb, action))) continue;
      if (rule.selectorForm === 'all-of-type') {
        parts.push('TRUE');
      } else if (rule.selectorForm === 'exact') {
        parts.push(`${resource.id} = ANY(${nextParam(rule.selectorIds)}::uuid[])`);
      } else if (rule.selectorForm === 'all-except') {
        parts.push(`NOT (${resource.id} = ANY(${nextParam(rule.selectorIds)}::uuid[]))`);
      } else if (rule.selectorForm === 'all-in-project') {
        if (resource.project) {
          parts.push(`(${resource.project} IS NOT NULL AND ${resource.project} = ANY(${nextParam(rule.selectorIds)}::uuid[]))`);
        }
      }
    }
    return parts;
  }

  /**
   * Owner ruling E1375 ("Owner and admins"): SQL predicate deciding who may
   * restore a soft-deleted Report — the Report's author, account owner, the
   * Account behind a Connector or Agent author (E1252), or an administrator —
   * subject to every delegated link's own() write cap.
   */
  reportRestoreCondition(
    actor: AuthorizationActor,
    resource: AuthorizationSqlResource,
    paramOffset = 1,
  ): { sql: string; params: unknown[] } {
    if (!actor.authenticated || !isReportResource(resource.type)) return { sql: 'FALSE', params: [] };
    const chain = actor.delegation?.links?.length ? actor.delegation.links : null;
    const params: unknown[] = [];
    const nextParam = (value: unknown): string => {
      params.push(value);
      return `$${paramOffset + params.length - 1}`;
    };
    const ownerOrAccountSql = (principalId: string): string => {
      const param = nextParam(principalId);
      const arms: string[] = [];
      if (resource.owner) arms.push(`${resource.owner} = ${param}`);
      if (resource.accountOwner) arms.push(`${resource.accountOwner} = ${param}`);
      if (resource.owner) arms.push(`${resource.owner} IN (${accountSubtreeSql(param)})`);
      return arms.length > 0 ? `(${arms.join(' OR ')})` : 'FALSE';
    };

    if (!chain) {
      if (!actor.principalId) return { sql: 'FALSE', params: [] };
      if (!actor.suppressAdministratorArm && ADMINISTRATOR_ROLES.has(String(actor.role || '').toLowerCase())) {
        return { sql: 'TRUE', params: [] };
      }
      return { sql: ownerOrAccountSql(actor.principalId), params };
    }

    if (chain[0].kind === 'agent' && !chain[0].legacyIdentity && !boundTaskRoleAllows(chain[0].boundTaskRole, 'write')) {
      return { sql: 'FALSE', params: [] };
    }
    const accountLink = chain[chain.length - 1];
    if (accountLink.parentPrincipalId) return { sql: 'FALSE', params: [] };

    const sides: string[] = [];
    if (!actor.suppressAdministratorArm && ADMINISTRATOR_ROLES.has(String(accountLink.role || '').toLowerCase())) {
      sides.push('TRUE');
    } else {
      sides.push(ownerOrAccountSql(accountLink.principalId));
    }
    for (const link of chain) {
      if (!link.parentPrincipalId) continue;
      if (!link.legacyIdentity && !link.ownExpression) {
        sides.push('FALSE');
        continue;
      }
      if (!link.ownExpression) continue;
      if (link.ownExpression.scopes !== 'parent' && !link.ownExpression.scopes.includes('reports:write')) {
        sides.push('FALSE');
        continue;
      }
      const objects = ownObjectsFor(link) ?? [];
      if (objects === 'parent') {
        sides.push('TRUE');
      } else {
        const capParts = this.ownRulesSql(objects, resource, 'write', nextParam);
        sides.push(capParts.length > 0 ? `(${capParts.join(' OR ')})` : 'FALSE');
      }
    }
    return { sql: `(${sides.join(' AND ')})`, params };
  }

  isReportsProjectAccessEnabled(method?: ReportsProjectAccessMethod): boolean {
    return isReportsProjectAccessEnabled(method);
  }

  setReportsProjectAccessEnabled(enabled: boolean | null): void {
    setReportsProjectAccessEnabled(enabled);
  }

  setReportsProjectAccessMethodOverride(method: ReportsProjectAccessMethod, enabled: boolean | null): void {
    setReportsProjectAccessMethodOverride(method, enabled);
  }

  resetReportsProjectAccessOverrides(): void {
    resetReportsProjectAccessOverrides();
  }
}

export const authorizationService = new AuthorizationService();
