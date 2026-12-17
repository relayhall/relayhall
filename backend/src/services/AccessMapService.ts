/**
 * Permission Map v1.4 (ratified E1084; design packet PERMISSION-MAP-DESIGN-DRAFT-v1.4-2026-11-27.md).
 *
 * Interactive, active-only, read-only relationship and authority map:
 *   - GET /access-map/neighbours  (1-hop expansion, limit <= 24, activeOnly=true, zero verdict() calls)
 *   - GET /access-map/why         (sqlCondition(..., { includeSources: true }) + visibleNominatingEdges, why <= map)
 *   - GET /access-map/simulate    (root login session ONLY, READ ONLY tx + pg_try_advisory_xact_lock, 24-obj cap)
 *
 * ── EXPLICIT RULE PRECEDENCE FOR `knowledge-writer` / `knowledge-attached` EDGES (E1084 Condition 5) ──
 *
 *   1. Tier 1 (`isRootLoginSession(viewer)` = loginSession && root):
 *      WINS for full view — sees all `knowledge_compartment_grants` (with full navigable subject UUIDs),
 *      all `knowledge_shared_writers` & `knowledge_public_group_writers` (with provenance: addedBy, approvalId, reason),
 *      and all active `group_knowledge_writers` (with provenance: grantedBy, reason).
 *   2. Tier 2 (Non-root Project `owner` login session / active Group member or live steward):
 *      - `knowledge-compartment` (requires `services:read` + loginSession): sees ONLY compartments on Projects
 *        owned by `viewer` (`changeRequestService.ownedProjectIds`), with subjects strictly serialized as
 *        non-navigable label-only chips (`{ subjectKindLabel: 'Account' | 'Group', label, operation, navigable: false }`,
 *        zero principal/group UUIDs, handles, emails, addedBy, approvalId, or personalConsents; Condition 5).
 *      - `knowledge-source` shared writers (requires `services:read` + `sourceReadable` + `ownerMayAddress` + >= 1 owned Project):
 *        sees active shared writers WITHOUT admin provenance (`addedBy`, `approvalId`, `reason` omitted).
 *      - `group_knowledge_writers` on a Group: active Group members (including `rh_` bearers resolving to an active
 *        human member via `knowledgeAccountPrincipalId`) or live stewards on a login session see active writers
 *        WITHOUT provenance (`grantedBy`, `reason` omitted; `provenance: null`).
 *   3. Tier 3 (Non-root `admin`/`operator` without Project ownership or Group membership/stewardship, and all other bearers):
 *      CONCEALED — `knowledge-source` & `knowledge-compartment` return `404 ACCESS_MAP_NODE_NOT_FOUND` on direct seed
 *      and emit zero compartment/source edges; non-member/non-steward Groups emit zero `group_knowledge_writers` edges.
 *      (`GET /knowledge-source-access/:id` retains its separate `E497` rule; `/access-map/*` enforces `isRootLoginSession`.)
 *
 * ── DEFERRED BY DESIGN (v1.2 §7 carried forward) ──
 *   - Share dialog manual "Why?" (`ObjectRoleService.ts`) stays separate on `a4ee4a62`.
 *   - Per-arm witness DB row-coordinate queries in `/why`.
 *   - Owner/group selectors on edit forms (`E45(1)`) and Group SSO linking (`E45(2)`).
 *   - Folding inactive rows on `/admin/identities`.
 *   - Merging `accessMapModel.ts` and `knowledgeGraph.ts`.
 *   - Non-root steward access to `/simulate`.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { RequestFaultError } from '../utils/httpErrors';
import { scopesSatisfy } from '../utils/scopeMap';
import { scopesForRole } from '../utils/identityScopes';
import { groupOwnerCondition } from '../utils/groupOwnerCondition';
import { liveStewardRows, liveStewardCondition, type AssumedGroupMembership } from '../utils/liveStewardCondition';
import {
  EXPLORER_OBJECT_TYPES,
  OBJECT_PAGE_READ_SCOPE,
  canReadObjectForPage,
  hasObjectPageReadScope,
  objectPageReadAction,
  readableObjectIds,
  type ExplorerObjectType,
} from '../utils/objectPageScope';
import {
  ADMINISTRATOR_ROLES,
  AUTHORIZATION_ACTIONS,
  authorizationService,
  type AuthorizationAction,
  type AuthorizationActor,
  grantAllows,
  roleCeiling,
  actionCeiling,
  inheritedProjectGrantAllows,
  REPORT_PROJECT_READ_FROM,
  REPORT_PROJECT_READ_SHAPE,
} from './AuthorizationService';
import { inheritedRolesForAction, isObjectRoleSharingEnabled } from '../utils/objectRoleCondition';
import { AccessMapLruCache, buildAccessMapCacheKey } from './AccessMapCache';
import {
  branchKeyOf,
  deriveEdgeTargetKind,
  describeAccessMapBranch,
  describeAccessMapPathHop,
  type AccessMapBranchDTO,
  type AccessMapPathHopDTO,
  type MapAccessSemantic,
  type MapBranchDirection,
} from './AccessMapBranches';
import { authorizationRepository } from './AuthorizationRepository';
import { admitThenPage } from '../utils/admitThenPage';
import { reportReadDatabase, reportVisibilitySql, promotedReportActor } from './ReportVisibility';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { type GrantResourceType } from './GrantService';
import { SELECTOR_FORM_ADMISSIBILITY } from './AccessProfileService';
import {
  accessExplorerService,
  explorerViewer,
  type ActionVerdict,
  type DirectoryRecord,
  type ExplorerType,
  type ExplorerViewer,
} from './AccessExplorerService';
import { principalService } from './PrincipalService';
import { credentialLifecycleService } from './CredentialLifecycleService';
import { directoryCarriageService, type CatalogScope } from './DirectoryCarriageService';
import { accessSourceRow } from './KnowledgeSourceAccess';
import { knowledgeSourceService } from './KnowledgeSourceService';
import { knowledgeAccountPrincipalId } from './KnowledgeArmEvaluator';
import { changeRequestService } from './ChangeRequestService';
import { listQueryableSources } from '../routes/knowledge';
import { toApiPrincipal } from '../routes/principals';
import { TOOL_AREAS, TOOL_AREA_INFO, isToolArea, type ToolArea } from '../utils/toolAreas';
import { BUILTIN_TOOL_HUMAN_METADATA } from '../mcp/toolHumanMetadata';
import { toolRegistryService } from './ToolRegistryService';
import { GRANT_RESOURCE_TYPES, GRANT_VERBS, GrantError, grantService, type GrantVerb } from './GrantService';
import { GroupError } from './GroupService';
import { groupStewardService } from './GroupStewardService';
import { accessProfileService, renderAuthoritySeam } from './AccessProfileService';
import type { AuditActor } from './AuditService';

const STEWARD_GRANT_RESOURCE_TYPES: readonly GrantResourceType[] = ['project', 'skill', 'service', 'tool'];
const STEWARD_GRANT_VERBS: readonly GrantVerb[] = ['read', 'write', 'use', 'invoke'];
import {
  ObjectRoleError,
  authContextOf,
  objectRoleService,
  type ObjectRoleAuthContext,
} from './ObjectRoleService';
import {
  GROUP_EDIT_TIER_ACTIONS,
  GROUP_USE_TIER_ACTIONS,
} from '../utils/groupOwnerCondition';
import {
  allowedRolesForAction,
  isDelegatedObjectRole,
  isObjectAccessType,
  type DelegatedObjectRole,
  type ObjectAccessType,
} from '../utils/objectRoleCondition';
import { isBearerCredentialKind } from '../utils/administratorSession';
import type { SimulationAssumption, SimulationChangeKind } from '../utils/simulationAssumption';
import { toolAudienceAllowedWithAssumption } from '../utils/toolAudienceCondition';

export {
  EXPLORER_OBJECT_TYPES,
  OBJECT_PAGE_READ_SCOPE,
  hasObjectPageReadScope,
  canReadObjectForPage,
  type AccessMapBranchDTO,
  type AccessMapPathHopDTO,
  type MapAccessSemantic,
  type MapBranchDirection,
};

export const ACCESS_MAP_PAGE_LIMIT = 24;
export const ACCESS_MAP_CATEGORY_LIMIT = 100;
export const ACCESS_MAP_CATEGORY_COUNT_CAP = 10_000;
const ACCESS_MAP_COUNT_QUERY_CAP = ACCESS_MAP_CATEGORY_COUNT_CAP + 1;
/** Candidate ids read per batch by the class-seed sample: a fixed cost unit (card bb88d00b). */
const CLASS_SAMPLE_READ_BATCH = ACCESS_MAP_PAGE_LIMIT * 2;
/** The most candidate ids the class-seed sample reads per object type (card bb88d00b round 2). */
const CLASS_SAMPLE_MAX_ROWS = CLASS_SAMPLE_READ_BATCH * 4;
export const SIMULATE_PAGE_LIMIT = 24;
export const MAX_HOPS = 6;
export const MAX_NODES = 150;
export const MAX_EDGES = 400;
export const ACCESS_MAP_PATH_MAX_DEPTH = MAX_HOPS;
export const ACCESS_MAP_PATH_NEIGHBOUR_CAP = 500;
export const ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS = 500;
export const ACCESS_MAP_PATH_LIMIT = 5;
export const ACCESS_MAP_PATH_SOFT_TIME_BUDGET_MS = 3_000;
export const ACCESS_MAP_NO_VISIBLE_CONNECTION_MESSAGE = 'No connection you can see';

const PRINCIPAL_FORWARD_STRUCTURAL_EDGES: ReadonlySet<MapEdgeKind> = new Set([
  'member-of',
  'profile-assignee',
  'minted-under',
  'parent',
  'holds-grant',
  'board-wide',
  'steward-of',
]);

/** Explorer targets whose `mode === 'access'` and symmetric `mode === 'relation'` edges are emitted from both endpoints. */
const SYMMETRIC_EXPLORER_TARGETS: ReadonlySet<MapNodeKind> = new Set([
  'project',
  'phase',
  'task',
  'report',
  'skill',
  'blueprint',
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLANK_SIMULATION_CANDIDATE_ID = '00000000-0000-4000-8000-000000000000';
const HOLDS_NOTHING_ACTOR: AuthorizationActor = {
  principalId: null,
  handle: '',
  role: 'viewer',
  scopes: [],
  authenticated: true,
};

export const NODE_KINDS = [
  'account',
  'connector',
  'agent',
  'grant',
  'warrant',
  'group',
  'access-profile',
  'class',
  'project',
  'phase',
  'task',
  'report',
  'skill',
  'blueprint',
  'personality',
  'service',
  'tool',
  'tool-area',
  'knowledge-source',
  'knowledge-compartment',
  'directory-group-ref',
  'identity-provider',
] as const;

export type MapNodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  'parent',
  'holds-grant',
  'minted-under',
  'member-of',
  'steward-of',
  'owns',
  'object-role',
  'profile-assignee',
  'linked-to',
  'home-group',
  'board-wide',
  'contains',
  'report-of',
  'skill-attached',
  'knowledge-attached',
  'inherits',
  'tool-audience',
] as const;

export type MapEdgeKind = (typeof EDGE_KINDS)[number];

export const KNOWLEDGE_WRITER_RULE_PRECEDENCE = [
  '1:root-login-session:full',
  '2:owner-login-session:compartment-label-only-no-provenance',
  '2b:group-member-or-steward:group-writers-no-provenance',
  '3:non-root-admin-or-bearer-without-ownership-or-membership:concealed',
] as const;

export const ACCESS_MAP_SEMANTICS =
  'Active-only, read-only permission map derived from the live authorization predicate. '
  + 'Every object node and edge enforces its own page read scope (OBJECT_PAGE_READ_SCOPE) plus authorizePoint. '
  + 'Root-only views require a root login session; owner-tier compartment subjects are non-navigable labels only.';

export interface LabelOnlySubjectDTO {
  subjectKindLabel: 'Account' | 'Group';
  label: string;
  operation: 'read' | 'write';
  navigable: false;
}

export interface MapNodeDTO {
  id: string;
  kind: MapNodeKind;
  label: string;
  status: string;
  attrs: Record<string, unknown>;
}

export interface MapEdgeDTO {
  id: string;
  kind: MapEdgeKind;
  from: string;
  to: string;
  attrs: Record<string, unknown>;
  bases?: string[];
}

export interface AccessMapPersonCardDTO {
  id: string;
  kind: 'account' | 'connector' | 'agent';
  label: string;
  sharedGroups: Array<{ id: string; name: string }>;
  mapPath: string;
}

export interface AccessMapCategoryDTO {
  category: MapEdgeKind;
  edgeKind: MapEdgeKind;
  label: string;
  nodeKinds: MapNodeKind[];
  count: number;
  truncatedCount: boolean;
}

export interface WhyNominatingEdge {
  source: string;
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  label: string;
}

export type AccessMapPathMode = 'access' | 'relation';

export interface AccessMapPathItem {
  nodes: MapNodeDTO[];
  edges: MapEdgeDTO[];
  length: number;
  actions?: AuthorizationAction[];
  hops?: AccessMapPathHopDTO[];
}

export interface AccessMapPathResponse {
  from: MapNodeDTO;
  to: MapNodeDTO;
  mode: AccessMapPathMode;
  action: AuthorizationAction | null;
  paths: AccessMapPathItem[];
  message: string | null;
  bounds: {
    maxDepth: number;
    maxNeighboursPerNode: number;
    maxAdmittedExpansions: number;
  };
  projection: 'root' | 'self' | 'directory';
  evaluatedAt: string;
  semantics: string;
}

/**
 * Card b5a1428d (E1169, E1238): the `/access-map/why` bases whose only evidence
 * is a row the viewer may not be admitted to (a Grant, an object role, a
 * Group's authority, a Profile assignment, a Project or bound Task that may be
 * unreadable). For a non-root viewer such a basis is reported for an action
 * ONLY when a nominating edge the viewer may see backs that basis FOR THAT
 * ACTION (the row's own Grant verb, object role or Profile verbs, mapped by the
 * evaluator's own `grantAllows` / `inheritedProjectGrantAllows` /
 * `allowedRolesForAction` / `inheritedRolesForAction`); otherwise it is
 * dropped, and a verdict left with no basis is dropped with it. Adding a row
 * hidden from the viewer therefore never changes the answer (V-63 B1). A basis
 * outside this set is read off the admitted principal or object itself and is
 * never clipped.
 *
 * Card a82bd9df: `role-grant` rests on another Task's role link to a Grant,
 * `project-report-read` on the principal's read of the Report's Project, and
 * `task-evidence-reader` on a role the principal holds on a Task linked to the
 * Report. Each is backed only by a visible row: the role-linked Grant beside a
 * role Task the viewer may read; the Report's Project admitted to the viewer
 * with the principal's read of it, decided on the evaluator's own cut-down
 * Project shape (`REPORT_PROJECT_READ_SHAPE`, no visibility arm), surviving
 * this same clipping; a linked Task the viewer may read that makes the
 * principal an evidence reader (backing only, never displayed).
 */
export interface AccessMapRequirementsOption {
  kind: 'direct-grant' | 'inherited-project-grant' | 'group-membership' | 'role-upgrade' | 'tool-area-audience';
  label: string;
  summary: string;
  canApply: boolean;
  requiresApproval: boolean;
  statusLabel: 'You can do this' | 'Needs approval from the owner';
  affectedCount: number;
  grantVerb?: string;
  targetNodeId?: string;
  groupId?: string;
  groupName?: string;
  alreadyMember?: boolean | null;
  requiredRole?: string;
  requestChangePath: string;
}

export interface AccessMapRequirementsResponse {
  principal: MapNodeDTO;
  object: MapNodeDTO;
  action: AuthorizationAction;
  disclosed: boolean;
  alreadyHolds: boolean | null;
  principalRole: string | null;
  options: AccessMapRequirementsOption[];
  summary: string;
  projection: 'root' | 'self' | 'directory';
  evaluatedAt: string;
  semantics: string;
}

export const WHY_EDGE_EVIDENCED_BASES: ReadonlySet<string> = new Set([
  'grant',
  'inherited-project-grant',
  'object-role',
  'inherited-project-role',
  'inherited-phase-role',
  'group-project-owner',
  'account-group-project-owner',
  'profile',
  'bound-task-context',
  'role-grant',
  'project-report-read',
  'task-evidence-reader',
]);

interface WhyCandidateEdge {
  edge: WhyNominatingEdge;
  /** Which evaluator bases this edge may be listed under (display). */
  matchesBasis: (basis: string) => boolean;
  /** Whether this one visible row backs `basis` for `action` in the evaluator (concealment). */
  backs: (basis: string, action: AuthorizationAction) => boolean;
}

/**
 * The Account-side sources of a delegation chain (`AuthorizationService.sqlCondition`,
 * `chainSources`): each is gated on the `delegation-chain` arm and, for a chained
 * actor, no other arm carries these names. `delegation-chain` is therefore only
 * reported beside one of them that survived clipping (V-63 B1).
 */
const DELEGATION_CHAIN_SOURCE_BASES: ReadonlySet<string> = new Set([
  'account-administrator', 'account-owner', 'account-group-owner', 'account-group-project-owner',
  'object-role', 'inherited-project-role', 'inherited-phase-role',
  'grant', 'profile', 'inherited-project-grant', 'role-grant', 'visibility', 'project-report-read',
]);

const backsNothing = (): boolean => false;
const backsBases = (...bases: string[]) => (basis: string): boolean => bases.includes(basis);
/** A Grant row: its own verb, on its own resource type (exact/wildcard vs the Project inheritance arm). */
function grantRowBacks(verb: string, inherited: boolean) {
  return (basis: string, action: AuthorizationAction): boolean => (inherited
    ? basis === 'inherited-project-grant' && inheritedProjectGrantAllows(verb as GrantVerb, action)
    : basis === 'grant' && grantAllows(verb as GrantVerb, action));
}
/** An object role row: its own role, direct or inherited. */
function roleRowBacks(role: string, basisName: string) {
  return (basis: string, action: AuthorizationAction): boolean => basis === basisName
    && (basisName === 'object-role' ? allowedRolesForAction(action) : inheritedRolesForAction(action))
      .includes(role as never);
}
/** A Profile assignment row: the verbs of the published rule that reached the object. */
function profileRowBacks(verbs: string[]) {
  return (basis: string, action: AuthorizationAction): boolean => basis === 'profile'
    && verbs.some((verb) => grantAllows(verb as GrantVerb, action));
}

/**
 * Card b5a1428d: no basis, verdict, count or order may depend on a row the
 * viewer is not admitted to. A root login session sees every basis; anyone
 * else sees an edge-evidenced basis only beside a visible edge backing it for
 * that action, and an action whose every basis was clipped is not listed at all.
 * Card a82bd9df reuses it for the Project behind `project-report-read`.
 */
function clipWhyVerdicts(
  fullView: boolean,
  selected: ActionVerdict[],
  nominating: WhyCandidateEdge[],
): Array<{ action: AuthorizationAction; allowed: boolean; bases: string[]; nominatedBy: WhyNominatingEdge[] }> {
  return selected.flatMap((v) => {
    const clipped = fullView
      ? v.sources
      : v.sources.filter((basis) => !WHY_EDGE_EVIDENCED_BASES.has(basis)
        || nominating.some((edge) => edge.backs(basis, v.action)));
    const bases = fullView || clipped.some((basis) => DELEGATION_CHAIN_SOURCE_BASES.has(basis))
      ? clipped
      : clipped.filter((basis) => basis !== 'delegation-chain');
    if (!fullView && bases.length === 0) return [];
    return [{
      action: v.action,
      allowed: true,
      bases,
      nominatedBy: nominating.filter((edge) => bases.some((basis) => edge.matchesBasis(basis))).map((e) => e.edge),
    }];
  });
}

export interface MapViewerContext {
  viewer: ExplorerViewer;
  req: AuthRequest;
  directoryRecord: DirectoryRecord;
}

export class AccessMapError extends RequestFaultError {}

/**
 * Access map v2 (E1325, R4): wall-time budgets are all-or-nothing. Past the budget any read
 * answers uniform 504 ACCESS_MAP_TIMEOUT with zero partial page, zero cursor, and zero counts;
 * soft-budget partial pages are removed.
 */
export const ACCESS_MAP_TIME_BUDGET_MS = 20_000;
export const ACCESS_MAP_HARD_TIME_BUDGET_MS = 20_000;
/** Peer confirmations run this many at a time, in sorted order, through the look-ahead row. */
export const ACCESS_MAP_ADMISSION_CHUNK = 6;
/** Batch size for path BFS SQL-admission parity checks; reduces N+1 SQL round-trips while keeping budget checks responsive. */
const ACCESS_MAP_PATH_ADMISSION_CHUNK = 48;
export const ACCESS_MAP_TIMEOUT_CODE = 'ACCESS_MAP_TIMEOUT';
export const ACCESS_MAP_TIMEOUT_MESSAGE =
  'The access map ran out of time on this read before it could show a page. This is a timeout, not a refusal: try again or narrow the edge kinds';

export function accessMapTimeout(): AccessMapError {
  return new AccessMapError(504, ACCESS_MAP_TIMEOUT_CODE, ACCESS_MAP_TIMEOUT_MESSAGE);
}

/**
 * E1233 (row 2): seed search by friendly name. Principals (Accounts, Connectors, Agents) are picked
 * with the shared identity picker; this search covers every other node kind a person can name.
 * Every candidate is admitted through loadAdmittedNode, so the search can never name a node the
 * map itself would conceal from this viewer.
 */
export const ACCESS_MAP_SEARCH_KINDS = [
  'group',
  'project',
  'phase',
  'task',
  'report',
  'skill',
  'blueprint',
  'personality',
  'service',
  'tool',
  'tool-area',
  'access-profile',
  'knowledge-source',
  'identity-provider',
  'class',
] as const satisfies readonly MapNodeKind[];
export type AccessMapSearchKind = (typeof ACCESS_MAP_SEARCH_KINDS)[number];
export const ACCESS_MAP_SEARCH_LIMIT = 24;
const ACCESS_MAP_SEARCH_DEFAULT_LIMIT = 20;
/**
 * Candidates are read per kind in keyset batches of this size (plus one row of look-ahead) and
 * admitted in order until ACCESS_MAP_SEARCH_PER_KIND are shown, the kind is exhausted or the
 * budget ends. No row cap is ever applied BEFORE hiding: a run of concealed matches that sorts
 * ahead of a visible one cannot push it out of the answer (review V-49 B1).
 */
const ACCESS_MAP_SEARCH_BATCH = 8;
const ACCESS_MAP_SEARCH_PER_KIND = 5;

/** One keyset query per searchable SQL kind over (sort_key, id): $1 the ILIKE pattern, $2 the
 *  row cap, $3/$4 the last (sort_key, id) already examined or NULL for the first batch. */
function searchCandidateSql(from: string, where: string, sortCol: string, idCol: string): string {
  return `SELECT ${idCol}::text AS id, ${sortCol}::text AS sort_key FROM ${from}
           WHERE (${where})
             AND ($3::text IS NULL OR (${sortCol}::text, ${idCol}) > ($3::text, $4::uuid))
           ORDER BY ${sortCol}::text, ${idCol} LIMIT $2`;
}

const SEARCH_CANDIDATE_SQL: Partial<Record<AccessMapSearchKind, string>> = {
  group: searchCandidateSql(
    `groups g JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'`,
    `g.name ILIKE $1 OR gp.display_name ILIKE $1`, 'g.name', 'g.id'),
  project: searchCandidateSql('projects', `status = 'active' AND name ILIKE $1`, 'name', 'id'),
  phase: searchCandidateSql(
    `phases ph JOIN projects p ON p.id = ph.project_id AND p.status = 'active'`,
    `ph.status <> 'archived' AND ph.name ILIKE $1`, 'ph.name', 'ph.id'),
  task: searchCandidateSql('tasks', `status <> 'archived' AND title ILIKE $1`, 'title', 'id'),
  report: searchCandidateSql('reports', `deleted_at IS NULL AND status <> 'archived' AND title ILIKE $1`, 'title', 'id'),
  skill: searchCandidateSql('skills', `name ILIKE $1`, 'name', 'id'),
  blueprint: searchCandidateSql('blueprints', `key ILIKE $1`, 'key', 'id'),
  personality: searchCandidateSql('personalities', `retired_at IS NULL AND (name ILIKE $1 OR slug ILIKE $1)`, 'name', 'id'),
  service: searchCandidateSql('services',
    `kind <> 'connector' AND status <> 'retired' AND retired_at IS NULL AND (name ILIKE $1 OR slug ILIKE $1)`, 'name', 'id'),
  tool: searchCandidateSql('services',
    `kind = 'connector' AND status <> 'retired' AND retired_at IS NULL AND (name ILIKE $1 OR slug ILIKE $1)`, 'name', 'id'),
  'access-profile': searchCandidateSql('access_profiles', `published_version_id IS NOT NULL AND name ILIKE $1`, 'name', 'id'),
  'knowledge-source': searchCandidateSql('services s',
    `s.status <> 'retired' AND s.retired_at IS NULL AND (s.name ILIKE $1 OR s.slug ILIKE $1)
       AND EXISTS (SELECT 1 FROM knowledge_source_registrations ksr WHERE ksr.service_id = s.id)`, 's.name', 's.id'),
  'identity-provider': searchCandidateSql('identity_providers', `name ILIKE $1`, 'name', 'id'),
};

function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface NeighboursOptions {
  /** Budget in milliseconds before uniform 504 ACCESS_MAP_TIMEOUT (default ACCESS_MAP_HARD_TIME_BUDGET_MS). */
  budgetMs?: number;
  /** Hard budget in milliseconds before uniform 504 ACCESS_MAP_TIMEOUT (default ACCESS_MAP_HARD_TIME_BUDGET_MS). */
  hardBudgetMs?: number;
  /** Skip in-process cache lookup (tests / fresh verification). */
  bypassCache?: boolean;
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

interface PathMemo {
  mayDisclose: Map<string, Promise<boolean>>;
  warrantVisible: Map<string, Promise<boolean>>;
  groupAuthority: Map<string, Promise<boolean>>;
  groupRoleProfile: Map<string, Promise<boolean>>;
  groupToolArea: Map<string, Promise<boolean>>;
  groupKnowledgeWriters: Map<string, Promise<{ admitted: boolean; showProvenance: boolean }>>;
}

interface PathBulkFilter {
  /** Exact peer UUIDs from oppositeByNode grouped by MapNodeKind for Pass-1 SQL pushdown. */
  targetsByKind: Map<MapNodeKind, string[]>;
  /** True when neither endpoint of path() is a `skill` node. */
  skipSkillAttached: boolean;
  /** Optional Pass-2 selector: when true, only collect deferred bulk arms. */
  onlyBulkArms?: boolean;
}

export function isRootLoginSession(viewer: ExplorerViewer): boolean {
  return viewer.loginSession === true && viewer.root === true;
}

export async function mayDiscloseMapAuthority(viewer: ExplorerViewer, principalId: string): Promise<boolean> {
  if (isRootLoginSession(viewer)) return true;
  const self = viewer.actor.principalId;
  if (!self) return false;
  if (self === principalId) return true;
  return viewer.loginSession && credentialLifecycleService.isDescendant(self, principalId);
}

function parseNodeId(raw: unknown): { kind: MapNodeKind; rawId: string; nodeId: string } {
  if (typeof raw !== 'string') {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'node must be <kind>:<id>');
  }
  const idx = raw.indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'node must be <kind>:<id>');
  }
  const kind = raw.slice(0, idx) as MapNodeKind;
  const idPart = raw.slice(idx + 1);
  if (!(NODE_KINDS as readonly string[]).includes(kind)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unsupported node kind: ${kind}`);
  }
  if (kind === 'class') {
    if (!['root', 'admin', 'authenticated'].includes(idPart)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'class id must be root, admin, or authenticated');
    }
    return { kind, rawId: idPart, nodeId: `class:${idPart}` };
  }
  if (kind === 'tool-area') {
    if (!isToolArea(idPart)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `tool-area id must be one of: ${TOOL_AREAS.join(', ')}`);
    }
    return { kind, rawId: idPart, nodeId: `tool-area:${idPart}` };
  }
  if (!UUID.test(idPart)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `${kind} id must be a full UUID`);
  }
  const norm = idPart.toLowerCase();
  return { kind, rawId: norm, nodeId: `${kind}:${norm}` };
}

function parseLimit(raw: unknown, max: number, defaultLimit = max): number {
  if (raw === undefined) return defaultLimit;
  const str = typeof raw === 'number' ? String(raw) : raw;
  if (typeof str !== 'string' || !/^[0-9]+$/.test(str)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `limit must be an integer between 1 and ${max}`);
  }
  const n = Number(str);
  if (n < 1 || n > max) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `limit must be between 1 and ${max}`);
  }
  return n;
}

function parseDirectionFilter(raw: unknown): MapBranchDirection | null {
  if (raw === undefined || raw === '') return null;
  if (raw === 'in' || raw === 'out') return raw;
  throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'direction must be in or out');
}

function parseTargetKindFilter(raw: unknown): MapNodeKind | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !(NODE_KINDS as readonly string[]).includes(raw)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unsupported targetKind: ${String(raw)}`);
  }
  return raw as MapNodeKind;
}

function parseEdgesFilter(raw: unknown): Set<MapEdgeKind> | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'edges must be a comma-separated list of edge kinds');
  }
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (!(EDGE_KINDS as readonly string[]).includes(part)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unsupported edge kind: ${part}`);
    }
  }
  return new Set(parts as MapEdgeKind[]);
}

function encodeCursor(key: string): string {
  return Buffer.from(JSON.stringify({ after: key }), 'utf8').toString('base64url');
}

function decodeCursor(raw: unknown): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'cursor must be a string');
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.after !== 'string' || parsed.after.length === 0) {
      throw new Error('bad cursor');
    }
    return parsed.after;
  } catch {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Invalid cursor');
  }
}

function rejectUnknownParams(query: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(query)) {
    if (!allowedSet.has(key)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unknown query parameter: ${key}`);
    }
  }
}

function isExplorerObjectKind(kind: MapNodeKind): kind is ExplorerObjectType {
  return (EXPLORER_OBJECT_TYPES as readonly string[]).includes(kind);
}

function principalKindToMapKind(dbKind: string): MapNodeKind {
  if (dbKind === 'human') return 'account';
  if (dbKind === 'service') return 'connector';
  if (dbKind === 'agent') return 'agent';
  return 'group';
}

export class AccessMapService {
  private readonly responseCache = new AccessMapLruCache<any>();

  clearCacheForTests(): void {
    this.responseCache.clear();
  }

  private async readAuthorityEpoch(): Promise<string | null> {
    try {
      const res = await pool.query(
        `SELECT ((SELECT epoch FROM public.authority_epoch WHERE id = TRUE)
                + (SELECT COUNT(*) FROM public.authority_epoch_ticks))::text AS epoch`,
      );
      const row = res?.rows?.[0];
      return row?.epoch !== undefined && row?.epoch !== null ? String(row.epoch) : null;
    } catch (e: any) {
      if (e?.code === '42P01') return null;
      throw e;
    }
  }

  private cacheFlagsDigest(): string {
    const rpa = authorizationService.isReportsProjectAccessEnabled('sqlCondition') ? '1' : '0';
    const ors = isObjectRoleSharingEnabled() ? '1' : '0';
    return `${rpa}:${ors}`;
  }

  /**
   * Re-confirms every shown row and edge on a cached `neighbours` hit by the
   * same gates that admitted it (AM2-2 V-121 B3). Any disagreement drops the
   * cache entry and falls back to fresh computation.
   */
  private async confirmCachedNeighboursHit(
    ctx: MapViewerContext,
    seed: { kind: MapNodeKind; rawId: string; nodeId: string },
    cached: { node: MapNodeDTO; nodes: MapNodeDTO[]; edges: MapEdgeDTO[] },
    overBudget: () => boolean = () => false,
  ): Promise<boolean> {
    if (overBudget()) throw accessMapTimeout();
    const { viewer } = ctx;
    const actor = viewer.actor;
    const freshSeed = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
    if (overBudget()) throw accessMapTimeout();
    if (!freshSeed) return false;

    const confirmNode = async (node: MapNodeDTO): Promise<boolean> => {
      let parsed: { kind: MapNodeKind; rawId: string; nodeId: string };
      try {
        parsed = parseNodeId(node.id);
      } catch {
        return false;
      }
      if (isExplorerObjectKind(parsed.kind)) {
        if (!hasObjectPageReadScope(actor, parsed.kind)) return false;
        if (!(await canReadObjectForPage(actor, parsed.kind, parsed.rawId))) return false;
        if (!(await this.loadActiveObjectRow(parsed.kind, parsed.rawId))) return false;
        if (parsed.kind === 'tool') {
          const vis = await toolRegistryService.visibleConnectorServiceIds(actor, [parsed.rawId]);
          if (!vis.has(parsed.rawId.toLowerCase())) return false;
        }
        return true;
      }
      const admitted = await this.loadAdmittedNode(ctx, parsed.kind, parsed.rawId);
      return admitted !== null;
    };

    const confirmEdge = async (edge: MapEdgeDTO): Promise<boolean> => {
      let f: { kind: MapNodeKind; rawId: string; nodeId: string };
      let t: { kind: MapNodeKind; rawId: string; nodeId: string };
      try {
        f = parseNodeId(edge.from);
        t = parseNodeId(edge.to);
      } catch {
        return false;
      }
      const isPersonKind = (k: MapNodeKind): boolean => k === 'account' || k === 'connector' || k === 'agent';
      switch (edge.kind) {
        case 'member-of': {
          const acc = f.kind === 'account' ? f.rawId : (t.kind === 'account' ? t.rawId : null);
          const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);
          if (!acc || !grp) return false;
          const mRes = await pool.query(
            `SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid LIMIT 1`,
            [grp, acc],
          );
          return mRes.rows.length > 0;
        }
        case 'steward-of': {
          const acc = f.kind === 'account' ? f.rawId : (t.kind === 'account' ? t.rawId : null);
          const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);
          if (!acc || !grp) return false;
          return this.holdsEditTier(grp, acc);
        }
        case 'owns': {
          if (f.kind === 'group') return this.canSeeGroupAuthority(viewer, f.rawId);
          if (isPersonKind(f.kind)) return mayDiscloseMapAuthority(viewer, f.rawId);
          return true;
        }
        case 'holds-grant':
        case 'object-role':
        case 'profile-assignee': {
          for (const side of [f, t]) {
            if (side.kind === 'group' && !(await this.canSeeGroupGrantRoleProfile(viewer, side.rawId))) return false;
            if (isPersonKind(side.kind) && !(await mayDiscloseMapAuthority(viewer, side.rawId))) return false;
          }
          return true;
        }
        case 'tool-audience': {
          const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);
          const area = f.kind === 'tool-area' ? f.rawId : (t.kind === 'tool-area' ? t.rawId : null);
          const tool = f.kind === 'tool' ? f.rawId : (t.kind === 'tool' ? t.rawId : null);
          const acc = f.kind === 'account' ? f.rawId : (t.kind === 'account' ? t.rawId : null);
          if (grp && area) {
            if (!(await this.canSeeGroupToolAreaAudience(viewer, grp))) return false;
            const mem = await pool.query(
              `SELECT 1 FROM tool_area_audience_members WHERE area = $1 AND subject_type = 'group' AND subject_id = $2::uuid LIMIT 1`,
              [area, grp],
            );
            return mem.rows.length > 0;
          }
          if (grp && tool) {
            return this.canSeeGroupAuthority(viewer, grp);
          }
          if (acc && (area || tool)) {
            return mayDiscloseMapAuthority(viewer, acc);
          }
          if ((f.kind === 'class' && f.rawId === 'authenticated' && area) || (t.kind === 'class' && t.rawId === 'authenticated' && area)) {
            const ar = await pool.query(`SELECT audience_mode FROM tool_area_audiences WHERE area = $1 LIMIT 1`, [area]);
            return ar.rows[0]?.audience_mode === 'everyone';
          }
          return true;
        }
        case 'knowledge-attached': {
          if (edge.attrs?.edgeRole === 'knowledge-writer') {
            const grp = f.kind === 'group' ? f.rawId : (t.kind === 'group' ? t.rawId : null);
            if (grp && !(await this.canSeeGroupKnowledgeWriters(ctx, grp)).admitted) return false;
          }
          return true;
        }
        case 'linked-to': {
          if ((f.kind === 'identity-provider' || t.kind === 'identity-provider') && !isRootLoginSession(viewer)) {
            return false;
          }
          return true;
        }
        case 'board-wide': {
          const cls = f.kind === 'class' ? f : (t.kind === 'class' ? t : null);
          const obj = cls === f ? t : f;
          if (cls?.rawId === 'authenticated' && isExplorerObjectKind(obj.kind)) {
            const ok = await this.boardWideAuthenticatedReadableIds([{ type: obj.kind, id: obj.rawId }]);
            return ok.has(obj.nodeId);
          }
          return true;
        }
        default:
          return true;
      }
    };

    for (let i = 0; i < cached.nodes.length; i += ACCESS_MAP_ADMISSION_CHUNK) {
      if (overBudget()) throw accessMapTimeout();
      const checks = await Promise.all(cached.nodes.slice(i, i + ACCESS_MAP_ADMISSION_CHUNK).map(confirmNode));
      if (overBudget()) throw accessMapTimeout();
      if (checks.some((ok) => !ok)) return false;
    }
    for (let i = 0; i < cached.edges.length; i += ACCESS_MAP_ADMISSION_CHUNK) {
      if (overBudget()) throw accessMapTimeout();
      const checks = await Promise.all(cached.edges.slice(i, i + ACCESS_MAP_ADMISSION_CHUNK).map(confirmEdge));
      if (overBudget()) throw accessMapTimeout();
      if (checks.some((ok) => !ok)) return false;
    }
    return true;
  }
  private projectionScopeOf(viewer: ExplorerViewer): CatalogScope {
    return {
      rootSession: isRootLoginSession(viewer),
      stewardSessionPrincipalId: viewer.loginSession ? viewer.actor.principalId ?? null : null,
    };
  }

  private async warrantHolderVisible(viewer: ExplorerViewer, holderPrincipalId: string): Promise<boolean> {
    const self = viewer.actor.principalId;
    if (!viewer.loginSession || !self) return false;
    return !(await credentialLifecycleService.holderConcealedFrom(
      { principalId: self, isRoot: isRootLoginSession(viewer) },
      holderPrincipalId,
    ));
  }

  private async holdsEditTier(groupId: string, accountId: string, queryable: Queryable = pool): Promise<boolean> {
    const res = await queryable.query(
      `SELECT ${groupOwnerCondition({ owner: '$1::uuid', account: '$2', tier: 'edit' })} AS edit_tier`,
      [groupId, accountId],
    );
    return res.rows[0]?.edit_tier === true;
  }

  private async holdsUseTier(groupId: string, accountId: string, queryable: Queryable = pool): Promise<boolean> {
    const res = await queryable.query(
      `SELECT ${groupOwnerCondition({ owner: '$1::uuid', account: '$2', tier: 'use' })} AS use_tier`,
      [groupId, accountId],
    );
    return res.rows[0]?.use_tier === true;
  }

  private async canSeeGroupAuthority(viewer: ExplorerViewer, groupId: string, queryable: Queryable = pool): Promise<boolean> {
    if (isRootLoginSession(viewer)) return true;
    const self = viewer.actor.principalId;
    if (!viewer.loginSession || !self || viewer.actor.delegation) return false;
    return this.holdsEditTier(groupId, self, queryable);
  }

  /**
   * E1271 (AM2-1b): A live member of Group G on a non-delegated login session
   * sees G's holds-grant, object-role and profile-assignee edges towards objects
   * she can read. Bearers and delegated tokens remain unchanged (false).
   */
  private async canSeeGroupGrantRoleProfile(viewer: ExplorerViewer, groupId: string, queryable: Queryable = pool): Promise<boolean> {
    if (isRootLoginSession(viewer)) return true;
    const self = viewer.actor.principalId;
    if (!viewer.loginSession || !self || viewer.actor.delegation) return false;
    return this.holdsUseTier(groupId, self, queryable);
  }

  /**
   * E1272 (AM2-1b): The group <-> restricted tool-area audience edge is drawn
   * only for the Group's live members, stewards/editors, and root login sessions.
   * Bearers do not see the edge, even when their Account is a member.
   */
  private async canSeeGroupToolAreaAudience(viewer: ExplorerViewer, groupId: string, queryable: Queryable = pool): Promise<boolean> {
    if (isRootLoginSession(viewer)) return true;
    const self = viewer.actor.principalId;
    if (!viewer.loginSession || !self || viewer.actor.delegation) return false;
    return this.holdsUseTier(groupId, self, queryable);
  }

  /**
   * E1271 helper: checks whether an Access Profile targets at least one object
   * or type-wide read scope that a non-edit-tier Group member can already read.
   */
  private async profileVisibleViaMemberRules(
    ctx: MapViewerContext,
    profileId: string,
    queryable: Queryable = pool,
  ): Promise<boolean> {
    const { viewer } = ctx;
    const actor = viewer.actor;
    const rules = await queryable.query(
      `SELECT apr.resource_type, apr.selector_form, apr.selector_ids
         FROM access_profiles ap
         JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
        WHERE ap.id = $1::uuid AND ap.published_version_id IS NOT NULL`,
      [profileId],
    );
    for (const rule of rules.rows) {
      const rType = String(rule.resource_type);
      const ids: string[] = Array.isArray(rule.selector_ids)
        ? rule.selector_ids.map(String).filter((id: string) => UUID.test(id))
        : [];
      if (rule.selector_form === 'exact') {
        if (!isExplorerObjectKind(rType as MapNodeKind) || !hasObjectPageReadScope(actor, rType as ExplorerObjectType)) continue;
        if (ids.length === 0) continue;
        const admitted = await readableObjectIds(actor, rType as ExplorerObjectType, ids, queryable);
        if (admitted.size === 0) continue;
        if (rType === 'report') {
          const rVis = promotedReportActor(ctx.req);
          const taskScope = authorizationRepository.listScope(actor, 'task', 'read');
          const p: unknown[] = [[...admitted]];
          const adm = this.sqlAdmittedObjectArm(actor, 'report', 'cand', 'cand.id', p);
          if (!adm.possible) continue;
          const rVisSql = reportVisibilitySql('cand', { taskScope, principalId: rVis.principalId, root: rVis.root }, p, { lifecycle: 'live-only' });
          const rExec = queryable === pool ? reportReadDatabase() : queryable;
          const hit = await rExec.query(
            `SELECT 1 FROM reports cand WHERE cand.id = ANY($1::uuid[]) AND ${adm.sql} AND ${rVisSql} LIMIT 1`,
            p,
          );
          if (hit.rows.length > 0) return true;
          continue;
        }
        for (const oid of admitted) {
          if (await this.loadActiveObjectRow(rType as ExplorerObjectType, oid, queryable)) return true;
        }
      } else if (rule.selector_form === 'all-in-project') {
        if (isExplorerObjectKind(rType as MapNodeKind) && !hasObjectPageReadScope(actor, rType as ExplorerObjectType)) continue;
        if (!hasObjectPageReadScope(actor, 'project') || ids.length === 0) continue;
        const admittedProj = await readableObjectIds(actor, 'project', ids, queryable);
        if (admittedProj.size === 0) continue;
        const hit = await queryable.query(
          `SELECT 1 FROM projects WHERE id = ANY($1::uuid[]) AND status = 'active' LIMIT 1`,
          [[...admittedProj]],
        );
        if (hit.rows.length > 0) return true;
      } else if (rule.selector_form === 'all-of-type' || rule.selector_form === 'all-except') {
        if (isExplorerObjectKind(rType as MapNodeKind) && hasObjectPageReadScope(actor, rType as ExplorerObjectType)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * E1264 (AM2-1b Part I §2.1a): returns the subset of `candidateIds` that are
   * connected to `ctx.viewer`:
   *   1. self and own chain (descendants for login session; delegation chain);
   *   2. co-members / live stewards of a Group where viewer is live member or steward;
   *   3. principals named in an admitted readable Task (owner/shepherd/verifier/
   *      account_owner), Project (owner), or Report (non-erased author_principal_id).
   */
  async filterConnectedPrincipals(
    ctx: MapViewerContext,
    candidateIds: readonly string[],
    queryable: Queryable = pool,
  ): Promise<Set<string>> {
    const unique = [...new Set(candidateIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
    if (unique.length === 0) return new Set();
    const { viewer } = ctx;
    if (isRootLoginSession(viewer)) return new Set(unique);

    const connected = new Set<string>();
    const self = viewer.actor.principalId ? viewer.actor.principalId.toLowerCase() : null;
    if (self && unique.includes(self)) connected.add(self);
    if (viewer.actor.delegation?.links) {
      for (const link of viewer.actor.delegation.links) {
        const lid = link.principalId.toLowerCase();
        if (unique.includes(lid)) connected.add(lid);
      }
    }

    let rem = unique.filter((id) => !connected.has(id));
    if (rem.length > 0 && viewer.loginSession && self) {
      const desc = await queryable.query(
        `WITH RECURSIVE up AS (
           SELECT id, parent_principal_id, id AS leaf_id FROM principals WHERE id = ANY($2::uuid[])
           UNION ALL
           SELECT p.id, p.parent_principal_id, up.leaf_id FROM principals p
             JOIN up ON p.id = up.parent_principal_id
         )
         SELECT DISTINCT leaf_id::text AS pid FROM up WHERE id = $1::uuid AND leaf_id <> $1::uuid`,
        [self, rem],
      );
      for (const r of desc.rows) connected.add(String(r.pid).toLowerCase());
    }

    rem = unique.filter((id) => !connected.has(id));
    if (rem.length > 0 && self) {
      const co = await queryable.query(
        `SELECT DISTINCT c.pid::text AS pid
           FROM (
             SELECT gp.id AS gid
               FROM principals gp
              WHERE gp.kind = 'group' AND gp.status = 'active'
                AND (
                  EXISTS (SELECT 1 FROM group_members gm1 WHERE gm1.group_id = gp.id AND gm1.account_principal_id = $1::uuid)
                  OR ${liveStewardCondition({ group: 'gp.id', account: '$1::uuid', roles: "ARRAY['owner', 'manager']::text[]" })}
                )
           ) my_groups
           JOIN LATERAL (
             SELECT gm2.account_principal_id AS pid
               FROM group_members gm2
              WHERE gm2.group_id = my_groups.gid AND gm2.account_principal_id = ANY($2::uuid[])
             UNION ALL
             SELECT u.pid
               FROM UNNEST($2::uuid[]) AS u(pid)
              WHERE ${liveStewardCondition({ group: 'my_groups.gid', account: 'u.pid', roles: "ARRAY['owner', 'manager']::text[]" })}
           ) c ON TRUE`,
        [self, rem],
      );
      for (const r of co.rows) connected.add(String(r.pid).toLowerCase());
    }

    const actor = viewer.actor;
    rem = unique.filter((id) => !connected.has(id));
    if (rem.length > 0 && hasObjectPageReadScope(actor, 'task')) {
      const p: unknown[] = [rem];
      const adm = this.sqlAdmittedObjectArm(actor, 'task', 'cand', 'cand.id', p);
      if (adm.possible) {
        const tHit = await queryable.query(
          `SELECT u.pid::text AS pid
             FROM UNNEST($1::uuid[]) AS u(pid)
            WHERE EXISTS (SELECT 1 FROM tasks cand WHERE cand.owner_principal_id = u.pid AND ${adm.sql})
               OR EXISTS (SELECT 1 FROM tasks cand WHERE cand.shepherd_principal_id = u.pid AND ${adm.sql})
               OR EXISTS (SELECT 1 FROM tasks cand WHERE cand.verifier_principal_id = u.pid AND ${adm.sql})
               OR EXISTS (SELECT 1 FROM tasks cand WHERE cand.account_owner_principal_id = u.pid AND ${adm.sql})`,
          p,
        );
        for (const r of tHit.rows) connected.add(String(r.pid).toLowerCase());
      }
    }

    rem = unique.filter((id) => !connected.has(id));
    if (rem.length > 0 && hasObjectPageReadScope(actor, 'project')) {
      const p: unknown[] = [rem];
      const adm = this.sqlAdmittedObjectArm(actor, 'project', 'cand', 'cand.id', p);
      if (adm.possible) {
        const pHit = await queryable.query(
          `SELECT u.pid::text AS pid
             FROM UNNEST($1::uuid[]) AS u(pid)
            WHERE EXISTS (SELECT 1 FROM projects cand WHERE cand.owner_principal_id = u.pid AND ${adm.sql})`,
          p,
        );
        for (const r of pHit.rows) connected.add(String(r.pid).toLowerCase());
      }
    }

    rem = unique.filter((id) => !connected.has(id));
    if (rem.length > 0 && hasObjectPageReadScope(actor, 'report')) {
      const rVis = promotedReportActor(ctx.req);
      const taskScope = authorizationRepository.listScope(actor, 'task', 'read');
      const p: unknown[] = [rem];
      const adm = this.sqlAdmittedObjectArm(actor, 'report', 'cand', 'cand.id', p);
      if (adm.possible) {
        const rVisSql = reportVisibilitySql('cand', { taskScope, principalId: rVis.principalId, root: rVis.root }, p, { lifecycle: 'live-only' });
        const rExec = queryable === pool ? reportReadDatabase() : queryable;
        const rHit = await rExec.query(
          `SELECT u.pid::text AS pid
             FROM UNNEST($1::uuid[]) AS u(pid)
            WHERE EXISTS (
              SELECT 1 FROM reports cand
               WHERE cand.author_principal_id = u.pid
                 AND cand.author_actor_id IS NOT NULL
                 AND ${adm.sql}
                 AND ${rVisSql}
            )`,
          p,
        );
        for (const r of rHit.rows) connected.add(String(r.pid).toLowerCase());
      }
    }

    return connected;
  }

  private async canSeeGroupKnowledgeWriters(
    ctx: MapViewerContext,
    groupId: string,
    queryable: Queryable = pool,
  ): Promise<{ admitted: boolean; showProvenance: boolean }> {
    if (isRootLoginSession(ctx.viewer)) {
      return { admitted: true, showProvenance: true };
    }
    const accountId = knowledgeAccountPrincipalId(ctx.req) ?? ctx.viewer.actor.principalId;
    if (!accountId) return { admitted: false, showProvenance: false };
    const isMember = (await queryable.query(
      `SELECT 1 FROM group_members gm
        JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active' AND mp.parent_principal_id IS NULL
        JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
       WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid LIMIT 1`,
      [groupId, accountId],
    )).rows.length > 0;
    if (isMember) return { admitted: true, showProvenance: false };
    if (ctx.viewer.loginSession && !ctx.viewer.actor.delegation) {
      const isSteward = (await queryable.query(
        `SELECT 1 FROM (${liveStewardRows({
          group: '$1::uuid',
          account: '$2::uuid',
          roles: "ARRAY['owner', 'manager']::text[]",
        })}) s LIMIT 1`,
        [groupId, accountId],
      )).rows.length > 0;
      if (isSteward) return { admitted: true, showProvenance: false };
    }
    return { admitted: false, showProvenance: false };
  }

  private async resolveKnowledgeSourceStanding(
    ctx: MapViewerContext,
    sourceId: string,
  ): Promise<{ tier: 'root' | 'owner'; ownedProjectIds: string[] } | null> {
    const { viewer, req } = ctx;
    if (!viewer.loginSession) return null;
    if (!scopesSatisfy(viewer.actor.scopes, 'services:read')) return null;
    const source = await accessSourceRow(sourceId);
    if (!source) return null;
    if (!(await canReadObjectForPage(viewer.actor, 'service', sourceId))) return null;

    if (isRootLoginSession(viewer)) {
      const capable = await knowledgeSourceService.listKnowledgeCapableSources();
      if (!capable.some((c) => !c.inProcess && c.id.toLowerCase() === sourceId)) return null;
      return { tier: 'root', ownedProjectIds: [] };
    }

    const owned = await changeRequestService.ownedProjectIds(viewer.actor);
    if (owned.length === 0) return null;
    const queryable = await listQueryableSources(req);
    if (!queryable.some((c) => !c.inProcess && c.id.toLowerCase() === sourceId)) return null;
    return { tier: 'owner', ownedProjectIds: owned.map((id) => id.toLowerCase()) };
  }

  /**
   * Non-verdict batched `board-wide` class edges (§2.4, E1056 #4).
   * NEVER calls AccessExplorerService.verdict().
   */
  private async boardWideAuthenticatedReadableIds(
    objects: Array<{ type: ExplorerObjectType; id: string }>,
    queryable: Queryable = pool,
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    const byType = new Map<ExplorerObjectType, string[]>();
    for (const obj of objects) {
      byType.set(obj.type, [...(byType.get(obj.type) ?? []), obj.id]);
    }
    const reportsProjectAccess = authorizationService.isReportsProjectAccessEnabled('sqlCondition');
    for (const [type, ids] of byType.entries()) {
      const { from, resource } = authorizationRepository.sqlResource(type as GrantResourceType, { reportsProjectAccess });
      const decision = authorizationService.sqlCondition(HOLDS_NOTHING_ACTOR, 'read', resource, 2, { reportsProjectAccess });
      if (decision.sql === 'FALSE') continue;
      if (decision.sql === 'TRUE') {
        for (const id of ids) readable.add(`${type}:${id}`);
        continue;
      }
      const res = await queryable.query(
        `SELECT DISTINCT ${resource.id}::text AS id
           FROM ${from}
          WHERE ${resource.id} = ANY($1::uuid[])
            AND (${decision.sql})`,
        [ids, ...decision.params],
      );
      for (const row of res.rows) {
        readable.add(`${type}:${String(row.id)}`);
      }
    }
    return readable;
  }

  /**
   * Direct-seed entry gate (§3.3) and NodeDTO loader.
   * Returns `null` when concealed or absent (callers emit identical 404 ACCESS_MAP_NODE_NOT_FOUND).
   */
  async loadAdmittedNode(
    ctx: MapViewerContext,
    kind: MapNodeKind,
    rawId: string,
    queryable: Queryable = pool,
  ): Promise<MapNodeDTO | null> {
    const { viewer } = ctx;

    if (kind === 'class') {
      if (!['root', 'admin', 'authenticated'].includes(rawId)) return null;
      const labels: Record<string, string> = {
        root: 'Root scope',
        admin: 'Administrators',
        authenticated: 'All authenticated callers',
      };
      return {
        id: `class:${rawId}`,
        kind: 'class',
        label: labels[rawId],
        status: 'active',
        attrs: {
          classKey: rawId,
          ...(rawId === 'admin' ? { roles: [...ADMINISTRATOR_ROLES].sort() } : {}),
        },
      };
    }

    if (kind === 'account' || kind === 'connector' || kind === 'agent') {
      const listed = await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: [rawId] });
      if (listed.length !== 1) return null;
      const p = listed[0];
      if (p.status !== 'active') return null;
      const expectedDbKind = kind === 'account' ? 'human' : kind === 'connector' ? 'service' : 'agent';
      if (p.kind !== expectedDbKind) return null;
      if (kind === 'account' && p.parentPrincipalId) return null;
      if (!isRootLoginSession(viewer)) {
        const connected = await this.filterConnectedPrincipals(ctx, [p.id], queryable);
        if (!connected.has(p.id.toLowerCase())) return null;
      }
      const disclose = await mayDiscloseMapAuthority(viewer, p.id);
      const showBoundTask = Boolean(
        disclose
        && p.boundTaskId
        && (await canReadObjectForPage(viewer.actor, 'task', p.boundTaskId, queryable)),
      );
      const warrantRow = (await queryable.query(
        'SELECT minted_under_warrant_id::text AS wid FROM principals WHERE id = $1::uuid LIMIT 1',
        [p.id],
      )).rows[0];
      const rawWarrantId = warrantRow?.wid ? String(warrantRow.wid) : null;
      const showWarrant = Boolean(
        rawWarrantId
        && (await this.warrantHolderVisible(viewer, p.id)),
      );
      const api = toApiPrincipal(p);
      return {
        id: `${kind}:${p.id}`,
        kind,
        label: p.displayName || p.handle,
        status: p.status,
        attrs: {
          ...api,
          boundTaskId: showBoundTask ? p.boundTaskId : null,
          mintedUnderWarrantId: showWarrant ? rawWarrantId : null,
          authorityDisclosed: disclose,
        },
      };
    }

    if (kind === 'group') {
      const rows = await this.loadActiveGroupRows(queryable, [rawId]);
      const row = rows[0];
      if (!row) return null;
      const rootSession = isRootLoginSession(viewer);
      return {
        id: `group:${row.id}`,
        kind: 'group',
        label: String(row.name),
        status: String(row.status),
        attrs: {
          name: String(row.name),
          featured: row.featured === true,
          ownershipStatus: 'enabled',
          ...(rootSession ? {
            identityProviderId: row.identity_provider_id ?? null,
            externalGroupRef: row.external_group_ref ?? null,
          } : {}),
        },
      };
    }

    if (kind === 'tool-area') {
      if (!isToolArea(rawId)) return null;
      const info = TOOL_AREA_INFO.find((entry) => entry.area === rawId);
      if (!info) return null;
      const aud = (await queryable.query(
        `SELECT audience_mode FROM tool_area_audiences WHERE area = $1 LIMIT 1`,
        [rawId],
      )).rows[0];
      const audienceMode = aud?.audience_mode === 'restricted' ? 'restricted' : 'everyone';
      const toolCount = Object.values(BUILTIN_TOOL_HUMAN_METADATA).filter((m) => m.area === rawId).length;
      return {
        id: `tool-area:${rawId}`,
        kind: 'tool-area',
        label: `Tools: ${info.title}`,
        status: 'active',
        attrs: {
          area: rawId,
          title: info.title,
          explanation: info.explanation,
          audienceMode,
          toolCount,
        },
      };
    }

    if (isExplorerObjectKind(kind)) {
      const row = await this.loadActiveObjectRow(kind, rawId, queryable);
      if (!row) return null;
      if (kind === 'tool') {
        const visible = await toolRegistryService.visibleConnectorServiceIds(viewer.actor, [rawId], queryable);
        if (!visible.has(rawId.toLowerCase())) return null;
      }
      if (!(await canReadObjectForPage(viewer.actor, kind, rawId, queryable))) return null;
      const attrs = { ...row.attrs, requiredReadScope: OBJECT_PAGE_READ_SCOPE[kind] } as Record<string, unknown>;
      if (kind === 'task' && typeof attrs.phaseId === 'string') {
        const phRes = await queryable.query(`SELECT restricted_access FROM phases WHERE id = $1::uuid LIMIT 1`, [attrs.phaseId]);
        if (phRes.rows[0]?.restricted_access === true && !(await canReadObjectForPage(viewer.actor, 'phase', attrs.phaseId, queryable))) {
          attrs.phaseId = null;
        }
      }
      return {
        id: `${kind}:${rawId}`,
        kind,
        label: row.label,
        status: row.status,
        attrs,
      };
    }

    if (kind === 'grant') {
      const res = await queryable.query(
        `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id,
                g.resource_type, g.resource_id::text AS resource_id, g.verb, g.expires_at, g.origin
           FROM grants g
          WHERE g.id = $1::uuid
            AND (g.expires_at IS NULL OR g.expires_at > NOW())
          LIMIT 1`,
        [rawId],
      );
      const g = res.rows[0];
      if (!g) return null;
      const granteeOk = g.grantee_type === 'principal'
        ? await mayDiscloseMapAuthority(viewer, g.grantee_id)
        : (g.grantee_type === 'group' ? await this.canSeeGroupGrantRoleProfile(viewer, g.grantee_id, queryable) : false);
      if (!granteeOk) return null;
      const rType = String(g.resource_type);
      if (!isExplorerObjectKind(rType as MapNodeKind) || !hasObjectPageReadScope(viewer.actor, rType as ExplorerObjectType)) {
        return null;
      }
      if (g.resource_id) {
        if (!(await canReadObjectForPage(viewer.actor, rType as ExplorerObjectType, g.resource_id, queryable))) {
          return null;
        }
        if (!(await this.loadActiveObjectRow(rType as ExplorerObjectType, g.resource_id, queryable))) {
          return null;
        }
      }
      return {
        id: `grant:${g.id}`,
        kind: 'grant',
        label: `${g.verb} on ${g.resource_type}${g.resource_id ? '' : ' (all)'}`,
        status: 'active',
        attrs: {
          granteeType: g.grantee_type,
          granteeId: g.grantee_id,
          resourceType: g.resource_type,
          resourceId: g.resource_id ?? null,
          verb: g.verb,
          expiresAt: g.expires_at ? new Date(g.expires_at).toISOString() : null,
          origin: g.origin ?? 'manual',
        },
      };
    }

    if (kind === 'warrant') {
      const res = await queryable.query(
        `SELECT w.id::text AS id, w.name, w.status, w.holder_principal_id::text AS holder_principal_id, w.expires_at
           FROM warrants w
          WHERE w.id = $1::uuid
            AND w.status = 'active'
            AND (w.expires_at IS NULL OR w.expires_at > NOW())
          LIMIT 1`,
        [rawId],
      );
      const w = res.rows[0];
      if (!w) return null;
      if (!(await this.warrantHolderVisible(viewer, w.holder_principal_id))) return null;
      return {
        id: `warrant:${w.id}`,
        kind: 'warrant',
        label: String(w.name),
        status: 'active',
        attrs: {
          holderPrincipalId: w.holder_principal_id,
          expiresAt: w.expires_at ? new Date(w.expires_at).toISOString() : null,
        },
      };
    }

    if (kind === 'access-profile') {
      const res = await queryable.query(
        `SELECT ap.id::text AS id, ap.name, ap.published_version_id::text AS published_version_id
           FROM access_profiles ap
          WHERE ap.id = $1::uuid AND ap.published_version_id IS NOT NULL LIMIT 1`,
        [rawId],
      );
      const ap = res.rows[0];
      if (!ap) return null;
      if (!isRootLoginSession(viewer)) {
        const assigns = await queryable.query(
          `SELECT assignee_type, assignee_id::text AS assignee_id FROM access_profile_assignments WHERE profile_id = $1::uuid`,
          [rawId],
        );
        let anyVisible = false;
        for (const row of assigns.rows) {
          if (row.assignee_type === 'principal' && (await mayDiscloseMapAuthority(viewer, row.assignee_id))) {
            anyVisible = true;
            break;
          }
          if (row.assignee_type === 'group') {
            if (await this.canSeeGroupAuthority(viewer, row.assignee_id, queryable)) {
              anyVisible = true;
              break;
            }
            if ((await this.canSeeGroupGrantRoleProfile(viewer, row.assignee_id, queryable))
              && (await this.profileVisibleViaMemberRules(ctx, rawId, queryable))) {
              anyVisible = true;
              break;
            }
          }
        }
        if (!anyVisible) return null;
      }
      return {
        id: `access-profile:${ap.id}`,
        kind: 'access-profile',
        label: String(ap.name),
        status: 'active',
        attrs: { publishedVersionId: ap.published_version_id },
      };
    }

    if (kind === 'knowledge-source') {
      const standing = await this.resolveKnowledgeSourceStanding(ctx, rawId);
      if (!standing) return null;
      const source = await accessSourceRow(rawId, queryable);
      if (!source) return null;
      return {
        id: `knowledge-source:${source.id}`,
        kind: 'knowledge-source',
        label: source.name,
        status: 'active',
        attrs: { slug: source.slug, viewerTier: standing.tier },
      };
    }

    if (kind === 'knowledge-compartment') {
      if (!viewer.loginSession) return null;
      if (!scopesSatisfy(viewer.actor.scopes, 'services:read')) return null;
      const proj = await queryable.query(
        `SELECT p.id::text AS id, p.name, p.status FROM projects p WHERE p.id = $1::uuid AND p.status = 'active' LIMIT 1`,
        [rawId],
      );
      const pRow = proj.rows[0];
      if (!pRow) return null;
      const hasCompartment = (await queryable.query(
        `SELECT 1 FROM knowledge_compartment_grants kcg WHERE kcg.project_id = $1::uuid AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW()) LIMIT 1`,
        [rawId],
      )).rows.length > 0;
      if (!hasCompartment) return null;
      const rootSession = isRootLoginSession(viewer);
      if (!rootSession) {
        const owned = await changeRequestService.ownedProjectIds(viewer.actor);
        if (!owned.some((id) => id.toLowerCase() === rawId)) return null;
      }
      return {
        id: `knowledge-compartment:${rawId}`,
        kind: 'knowledge-compartment',
        label: `Compartment: ${pRow.name}`,
        status: 'active',
        attrs: {
          projectId: rawId,
          projectName: String(pRow.name),
          tier: rootSession ? 'root' : 'owner',
        },
      };
    }

    if (kind === 'directory-group-ref') {
      const ref = await directoryCarriageService.getReference(rawId, this.projectionScopeOf(viewer));
      if (!ref) return null;
      const rootSession = isRootLoginSession(viewer);
      return {
        id: `directory-group-ref:${ref.id}`,
        kind: 'directory-group-ref',
        label: ref.displayName || ref.externalGroupRef,
        status: 'active',
        attrs: {
          externalGroupRef: ref.externalGroupRef,
          displayName: ref.displayName,
          memberCount: ref.memberCount,
          sources: ref.sources,
          boundGroupId: ref.boundGroupId,
          ...(rootSession ? { identityProviderId: ref.identityProviderId } : {}),
        },
      };
    }

    if (kind === 'identity-provider') {
      if (!isRootLoginSession(viewer)) return null;
      const res = await queryable.query(
        `SELECT id::text AS id, name, issuer, status FROM identity_providers WHERE id = $1::uuid LIMIT 1`,
        [rawId],
      );
      const idp = res.rows[0];
      if (!idp) return null;
      return {
        id: `identity-provider:${idp.id}`,
        kind: 'identity-provider',
        label: String(idp.name),
        status: String(idp.status ?? 'active'),
        attrs: { issuer: String(idp.issuer), status: String(idp.status ?? 'active') },
      };
    }

    return null;
  }

  private async loadActiveObjectRow(
    type: ExplorerObjectType,
    id: string,
    queryable: Queryable = pool,
  ): Promise<{ label: string; status: string; attrs: Record<string, unknown> } | null> {
    const rows = await this.loadActiveObjectRowsBatch(type, [id], queryable);
    return rows.get(id.toLowerCase()) ?? null;
  }

  private async loadActiveObjectRowsBatch(
    type: ExplorerObjectType,
    ids: ReadonlyArray<string>,
    queryable: Queryable = pool,
  ): Promise<Map<string, { label: string; status: string; attrs: Record<string, unknown> }>> {
    const uniqueIds = [...new Set(ids.map((id) => id.toLowerCase()))];
    const out = new Map<string, { label: string; status: string; attrs: Record<string, unknown> }>();
    if (uniqueIds.length === 0) return out;
    switch (type) {
      case 'project': {
        const res = await queryable.query(
          `SELECT id::text AS id, name, status, visibility, owner_principal_id::text AS owner_id FROM projects WHERE id = ANY($1::uuid[]) AND status = 'active'`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.name), status: String(r.status), attrs: { visibility: r.visibility, ownerId: r.owner_id ?? null } });
        }
        return out;
      }
      case 'phase': {
        const res = await queryable.query(
          `SELECT ph.id::text AS id, ph.name, ph.status, ph.project_id::text AS project_id, ph.restricted_access
             FROM phases ph JOIN projects p ON p.id = ph.project_id
            WHERE ph.id = ANY($1::uuid[]) AND ph.status <> 'archived' AND p.status = 'active'`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.name), status: String(r.status), attrs: { projectId: r.project_id, restrictedAccess: r.restricted_access === true } });
        }
        return out;
      }
      case 'task': {
        const res = await queryable.query(
          `SELECT id::text AS id, title, status, visibility, project_id::text AS project_id, phase_id::text AS phase_id, restricted_access
             FROM tasks WHERE id = ANY($1::uuid[]) AND status <> 'archived'`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.title), status: String(r.status), attrs: { visibility: r.visibility, projectId: r.project_id ?? null, phaseId: r.phase_id ?? null, restrictedAccess: r.restricted_access === true } });
        }
        return out;
      }
      case 'report': {
        const res = await queryable.query(
          `SELECT id::text AS id, title, status, visibility, project_id::text AS project_id
             FROM reports WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND status <> 'archived'`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.title), status: String(r.status), attrs: { visibility: r.visibility, projectId: r.project_id ?? null } });
        }
        return out;
      }
      case 'skill': {
        const res = await queryable.query(
          `SELECT id::text AS id, name, owner_principal_id::text AS owner_id, current_published_version_id::text AS published_version_id
             FROM skills WHERE id = ANY($1::uuid[])`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.name), status: 'active', attrs: { ownerId: r.owner_id ?? null, publishedVersionId: r.published_version_id ?? null } });
        }
        return out;
      }
      case 'blueprint': {
        const res = await queryable.query(
          `SELECT id::text AS id, key, owner_principal_id::text AS owner_id, published_version_id::text AS published_version_id
             FROM blueprints WHERE id = ANY($1::uuid[])`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.key), status: 'active', attrs: { key: r.key, ownerId: r.owner_id ?? null, publishedVersionId: r.published_version_id ?? null } });
        }
        return out;
      }
      case 'personality': {
        const res = await queryable.query(
          `SELECT id::text AS id, name, slug FROM personalities WHERE id = ANY($1::uuid[]) AND retired_at IS NULL`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.name), status: 'active', attrs: { slug: r.slug } });
        }
        return out;
      }
      case 'service': {
        const res = await queryable.query(
          `SELECT id::text AS id, name, slug, status, kind FROM services WHERE id = ANY($1::uuid[]) AND status <> 'retired' AND retired_at IS NULL`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.name), status: String(r.status), attrs: { slug: r.slug, serviceKind: r.kind } });
        }
        return out;
      }
      case 'tool': {
        const res = await queryable.query(
          `SELECT se.id::text AS id, se.name, se.slug, se.status, se.kind, COALESCE(cts.is_enabled, FALSE) AS is_enabled, COALESCE(cts.audience_mode, 'restricted') AS audience_mode FROM services se LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id WHERE se.id = ANY($1::uuid[]) AND se.kind = 'connector' AND se.status <> 'retired' AND se.retired_at IS NULL`,
          [uniqueIds],
        );
        for (const r of res.rows) {
          out.set(String(r.id).toLowerCase(), { label: String(r.name), status: String(r.status), attrs: { slug: r.slug, serviceKind: r.kind, isEnabled: Boolean(r.is_enabled), audienceMode: r.audience_mode === 'everyone' ? 'everyone' : 'restricted', area: 'rest' } });
        }
        return out;
      }
    }
  }

  /**
   * GET /access-map/neighbours — bounded 1-hop outward/inward expansion.
   * ZERO calls to verdict(). Cursor counted strictly AFTER concealment & page-scope filtering.
   */
  private raiseParityFault(kind: string, detail: string): never {
    const err = new Error(`Access map parity fault on ${kind}: ${detail}`);
    logCaughtFailure('[Access Map Parity Fault]', err);
    throw accessMapTimeout();
  }

  private async confirmAndLoadSqlAdmittedObject(
    ctx: MapViewerContext,
    peerKind: ExplorerObjectType,
    peerRawId: string,
  ): Promise<MapNodeDTO> {
    const { viewer } = ctx;
    if (!hasObjectPageReadScope(viewer.actor, peerKind)) {
      this.raiseParityFault(peerKind, 'page-scope-missing');
    }
    const action = objectPageReadAction(viewer.actor, peerKind);
    const point = await authorizationRepository.authorizePoint(
      viewer.actor,
      peerKind as GrantResourceType,
      peerRawId,
      action,
    );
    if (!point.allowed) {
      this.raiseParityFault(peerKind, `authorizePoint(${action}) denied SQL-admitted row`);
    }
    const row = await this.loadActiveObjectRow(peerKind, peerRawId);
    if (!row) {
      this.raiseParityFault(peerKind, 'active row missing after SQL admission');
    }
    if (peerKind === 'blueprint' && action === 'use' && !row.attrs.publishedVersionId) {
      this.raiseParityFault(peerKind, 'unpublished blueprint admitted under use scope');
    }
    if (peerKind === 'tool') {
      const visible = await toolRegistryService.visibleConnectorServiceIds(viewer.actor, [peerRawId]);
      if (!visible.has(peerRawId.toLowerCase())) {
        this.raiseParityFault(peerKind, 'tool hidden by visibleConnectorServiceIds after SQL admission');
      }
    }
    const attrs = { ...row.attrs, requiredReadScope: OBJECT_PAGE_READ_SCOPE[peerKind] } as Record<string, unknown>;
    if (peerKind === 'task' && typeof attrs.phaseId === 'string') {
      const phRes = await pool.query(`SELECT restricted_access FROM phases WHERE id = $1::uuid LIMIT 1`, [attrs.phaseId]);
      if (phRes.rows[0]?.restricted_access === true && !(await canReadObjectForPage(viewer.actor, 'phase', attrs.phaseId))) {
        attrs.phaseId = null;
      }
    }
    return {
      id: `${peerKind}:${peerRawId}`,
      kind: peerKind,
      label: row.label,
      status: row.status,
      attrs,
    };
  }

  private async confirmAndLoadSqlAdmittedObjectBatch(
    ctx: MapViewerContext,
    items: ReadonlyArray<{ kind: ExplorerObjectType; rawId: string }>,
  ): Promise<Map<string, MapNodeDTO>> {
    const out = new Map<string, MapNodeDTO>();
    if (items.length === 0) return out;
    if (
      items.length === 1
      || this.confirmAndLoadSqlAdmittedObject !== AccessMapService.prototype.confirmAndLoadSqlAdmittedObject
    ) {
      const nodes = await Promise.all(
        items.map((item) => this.confirmAndLoadSqlAdmittedObject(ctx, item.kind, item.rawId)),
      );
      for (const n of nodes) out.set(n.id, n);
      return out;
    }

    const { viewer } = ctx;
    const byKind = new Map<ExplorerObjectType, Map<string, string>>();
    for (const item of items) {
      let group = byKind.get(item.kind);
      if (!group) {
        group = new Map();
        byKind.set(item.kind, group);
      }
      const lower = item.rawId.toLowerCase();
      if (!group.has(lower)) group.set(lower, item.rawId);
    }

    await Promise.all([...byKind.entries()].map(async ([peerKind, idMap]) => {
      if (!hasObjectPageReadScope(viewer.actor, peerKind)) {
        this.raiseParityFault(peerKind, 'page-scope-missing');
      }
      const uniqueIds = [...idMap.values()];
      const action = objectPageReadAction(viewer.actor, peerKind);
      const allowedRaw = await authorizationRepository.authorizedIds(
        viewer.actor,
        peerKind as GrantResourceType,
        uniqueIds,
        action,
      );
      const allowedLower = new Set([...allowedRaw].map((id) => id.toLowerCase()));
      for (const rawId of uniqueIds) {
        if (!allowedLower.has(rawId.toLowerCase())) {
          this.raiseParityFault(peerKind, `authorizePoint(${action}) denied SQL-admitted row`);
        }
      }
      const rows = await this.loadActiveObjectRowsBatch(peerKind, uniqueIds);
      for (const rawId of uniqueIds) {
        if (!rows.has(rawId.toLowerCase())) {
          this.raiseParityFault(peerKind, 'active row missing after SQL admission');
        }
      }
      if (peerKind === 'blueprint' && action === 'use') {
        for (const row of rows.values()) {
          if (!row.attrs.publishedVersionId) {
            this.raiseParityFault(peerKind, 'unpublished blueprint admitted under use scope');
          }
        }
      }
      if (peerKind === 'tool') {
        const visible = await toolRegistryService.visibleConnectorServiceIds(viewer.actor, uniqueIds);
        for (const rawId of uniqueIds) {
          if (!visible.has(rawId.toLowerCase())) {
            this.raiseParityFault(peerKind, 'tool hidden by visibleConnectorServiceIds after SQL admission');
          }
        }
      }

      const restrictedReadablePhases = new Map<string, boolean>();
      if (peerKind === 'task') {
        const phaseIds = [...new Set(
          [...rows.values()]
            .map((r) => (typeof r.attrs.phaseId === 'string' ? r.attrs.phaseId : null))
            .filter((pid): pid is string => pid !== null),
        )];
        if (phaseIds.length > 0) {
          const phRes = await pool.query(
            `SELECT id::text AS id, restricted_access FROM phases WHERE id = ANY($1::uuid[])`,
            [phaseIds],
          );
          const restrictedPhaseIds = phRes.rows
            .filter((r) => r.restricted_access === true)
            .map((r) => String(r.id));
          if (restrictedPhaseIds.length > 0) {
            const readability = await Promise.all(
              restrictedPhaseIds.map(async (pid) => [pid.toLowerCase(), await canReadObjectForPage(viewer.actor, 'phase', pid)] as const),
            );
            for (const [pid, ok] of readability) restrictedReadablePhases.set(pid, ok);
          }
        }
      }

      for (const rawId of uniqueIds) {
        const row = rows.get(rawId.toLowerCase())!;
        const attrs = { ...row.attrs, requiredReadScope: OBJECT_PAGE_READ_SCOPE[peerKind] } as Record<string, unknown>;
        if (peerKind === 'task' && typeof attrs.phaseId === 'string') {
          if (restrictedReadablePhases.get(attrs.phaseId.toLowerCase()) === false) {
            attrs.phaseId = null;
          }
        }
        const nodeId = `${peerKind}:${rawId}`;
        out.set(nodeId, {
          id: nodeId,
          kind: peerKind,
          label: row.label,
          status: row.status,
          attrs,
        });
      }
    }));

    return out;
  }

  private createPathMemo(): PathMemo {
    return {
      mayDisclose: new Map(),
      warrantVisible: new Map(),
      groupAuthority: new Map(),
      groupRoleProfile: new Map(),
      groupToolArea: new Map(),
      groupKnowledgeWriters: new Map(),
    };
  }

  private async memoMayDisclose(viewer: ExplorerViewer, principalId: string, memo?: PathMemo): Promise<boolean> {
    if (!memo) return mayDiscloseMapAuthority(viewer, principalId);
    const k = principalId.toLowerCase();
    let hit = memo.mayDisclose.get(k);
    if (!hit) {
      hit = mayDiscloseMapAuthority(viewer, principalId);
      memo.mayDisclose.set(k, hit);
    }
    return hit;
  }

  private async memoWarrantHolderVisible(viewer: ExplorerViewer, holderId: string, memo?: PathMemo): Promise<boolean> {
    if (!memo) return this.warrantHolderVisible(viewer, holderId);
    const k = holderId.toLowerCase();
    let hit = memo.warrantVisible.get(k);
    if (!hit) {
      hit = this.warrantHolderVisible(viewer, holderId);
      memo.warrantVisible.set(k, hit);
    }
    return hit;
  }

  private async memoGroupAuthority(viewer: ExplorerViewer, groupId: string, memo?: PathMemo): Promise<boolean> {
    if (!memo) return this.canSeeGroupAuthority(viewer, groupId);
    const k = groupId.toLowerCase();
    let hit = memo.groupAuthority.get(k);
    if (!hit) {
      hit = this.canSeeGroupAuthority(viewer, groupId);
      memo.groupAuthority.set(k, hit);
    }
    return hit;
  }

  private async memoGroupRoleProfile(viewer: ExplorerViewer, groupId: string, memo?: PathMemo): Promise<boolean> {
    if (!memo) return this.canSeeGroupGrantRoleProfile(viewer, groupId);
    const k = groupId.toLowerCase();
    let hit = memo.groupRoleProfile.get(k);
    if (!hit) {
      hit = this.canSeeGroupGrantRoleProfile(viewer, groupId);
      memo.groupRoleProfile.set(k, hit);
    }
    return hit;
  }

  private async memoGroupToolArea(viewer: ExplorerViewer, groupId: string, memo?: PathMemo): Promise<boolean> {
    if (!memo) return this.canSeeGroupToolAreaAudience(viewer, groupId);
    const k = groupId.toLowerCase();
    let hit = memo.groupToolArea.get(k);
    if (!hit) {
      hit = this.canSeeGroupToolAreaAudience(viewer, groupId);
      memo.groupToolArea.set(k, hit);
    }
    return hit;
  }

  private async memoGroupKnowledgeWriters(
    ctx: MapViewerContext,
    groupId: string,
    memo?: PathMemo,
  ): Promise<{ admitted: boolean; showProvenance: boolean }> {
    if (!memo) return this.canSeeGroupKnowledgeWriters(ctx, groupId);
    const k = groupId.toLowerCase();
    let hit = memo.groupKnowledgeWriters.get(k);
    if (!hit) {
      hit = this.canSeeGroupKnowledgeWriters(ctx, groupId);
      memo.groupKnowledgeWriters.set(k, hit);
    }
    return hit;
  }

  /**
   * Batched admission loader for non-SQL path candidates (`group`, `grant`, `warrant`,
   * `account`, `connector`, `agent`), preserving identical admission and concealment
   * rules to `loadAdmittedNode` while eliminating per-node SQL round-trips.
   */
  private async loadActiveGroupRows(queryable: Queryable, groupIds: string[]): Promise<any[]> {
    if (groupIds.length === 0) return [];
    const res = await queryable.query(
      `SELECT g.id::text AS id, g.name, g.featured, g.identity_provider_id::text AS identity_provider_id,
              g.external_group_ref, gp.status
         FROM groups g
         JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'
        WHERE g.id = ANY($1::uuid[])`,
      [groupIds],
    );
    return res.rows;
  }

  private async loadAdmittedPathPeersBatch(
    ctx: MapViewerContext,
    items: ReadonlyArray<{ kind: MapNodeKind; rawId: string }>,
    memo: PathMemo,
  ): Promise<Map<string, MapNodeDTO | null>> {
    const out = new Map<string, MapNodeDTO | null>();
    if (items.length === 0) return out;
    if (this.loadAdmittedNode !== AccessMapService.prototype.loadAdmittedNode) {
      await Promise.all(items.map(async (item) => {
        out.set(`${item.kind}:${item.rawId}`, await this.loadAdmittedNode(ctx, item.kind, item.rawId));
      }));
      return out;
    }

    const { viewer } = ctx;
    const byKind = new Map<MapNodeKind, string[]>();
    for (const item of items) {
      const list = byKind.get(item.kind);
      if (list) {
        if (!list.includes(item.rawId)) list.push(item.rawId);
      } else {
        byKind.set(item.kind, [item.rawId]);
      }
    }

    const tasks: Array<Promise<void>> = [];

    const groupIds = byKind.get('group');
    if (groupIds && groupIds.length > 0) {
      tasks.push((async () => {
        for (const gid of groupIds) out.set(`group:${gid}`, null);
        const rows = await this.loadActiveGroupRows(pool, groupIds);
        const rootSession = isRootLoginSession(viewer);
        for (const row of rows) {
          const id = String(row.id);
          out.set(`group:${id}`, {
            id: `group:${id}`,
            kind: 'group',
            label: String(row.name),
            status: String(row.status),
            attrs: {
              name: String(row.name),
              featured: row.featured === true,
              ownershipStatus: 'enabled',
              ...(rootSession ? {
                identityProviderId: row.identity_provider_id ?? null,
                externalGroupRef: row.external_group_ref ?? null,
              } : {}),
            },
          });
        }
      })());
    }

    const warrantIds = byKind.get('warrant');
    if (warrantIds && warrantIds.length > 0) {
      tasks.push((async () => {
        for (const wid of warrantIds) out.set(`warrant:${wid}`, null);
        const res = await pool.query(
          `SELECT w.id::text AS id, w.name, w.status, w.holder_principal_id::text AS holder_principal_id, w.expires_at
             FROM warrants w
            WHERE w.id = ANY($1::uuid[])
              AND w.status = 'active'
              AND (w.expires_at IS NULL OR w.expires_at > NOW())`,
          [warrantIds],
        );
        await Promise.all(res.rows.map(async (w) => {
          const id = String(w.id);
          if (!(await this.memoWarrantHolderVisible(viewer, String(w.holder_principal_id), memo))) return;
          out.set(`warrant:${id}`, {
            id: `warrant:${id}`,
            kind: 'warrant',
            label: String(w.name),
            status: 'active',
            attrs: {
              holderPrincipalId: w.holder_principal_id,
              expiresAt: w.expires_at ? new Date(w.expires_at).toISOString() : null,
            },
          });
        }));
      })());
    }

    const grantIds = byKind.get('grant');
    if (grantIds && grantIds.length > 0) {
      tasks.push((async () => {
        for (const gid of grantIds) out.set(`grant:${gid}`, null);
        const res = await pool.query(
          `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id,
                  g.resource_type, g.resource_id::text AS resource_id, g.verb, g.expires_at, g.origin
             FROM grants g
            WHERE g.id = ANY($1::uuid[])
              AND (g.expires_at IS NULL OR g.expires_at > NOW())`,
          [grantIds],
        );
        if (res.rows.length === 0) return;
        const candidateGrants: Array<typeof res.rows[number]> = [];
        await Promise.all(res.rows.map(async (g) => {
          const granteeOk = g.grantee_type === 'principal'
            ? await this.memoMayDisclose(viewer, String(g.grantee_id), memo)
            : (g.grantee_type === 'group' ? await this.memoGroupRoleProfile(viewer, String(g.grantee_id), memo) : false);
          if (!granteeOk) return;
          const rType = String(g.resource_type);
          if (!isExplorerObjectKind(rType as MapNodeKind) || !hasObjectPageReadScope(viewer.actor, rType as ExplorerObjectType)) {
            return;
          }
          candidateGrants.push(g);
        }));
        const targetsByType = new Map<ExplorerObjectType, string[]>();
        for (const g of candidateGrants) {
          if (!g.resource_id) continue;
          const rType = String(g.resource_type) as ExplorerObjectType;
          const arr = targetsByType.get(rType);
          if (arr) {
            if (!arr.includes(String(g.resource_id))) arr.push(String(g.resource_id));
          } else {
            targetsByType.set(rType, [String(g.resource_id)]);
          }
        }
        const admittedTargets = new Map<string, Set<string>>();
        await Promise.all([...targetsByType.entries()].map(async ([rType, rIds]) => {
          const [allowedRaw, activeRows] = await Promise.all([
            authorizationRepository.authorizedIds(viewer.actor, rType as GrantResourceType, rIds, objectPageReadAction(viewer.actor, rType)),
            this.loadActiveObjectRowsBatch(rType, rIds),
          ]);
          const allowedLower = new Set([...allowedRaw].map((x) => x.toLowerCase()));
          const okIds = new Set<string>();
          for (const rid of rIds) {
            const lower = rid.toLowerCase();
            if (allowedLower.has(lower) && activeRows.has(lower)) okIds.add(lower);
          }
          admittedTargets.set(rType, okIds);
        }));
        for (const g of candidateGrants) {
          const rType = String(g.resource_type);
          if (g.resource_id) {
            const ok = admittedTargets.get(rType)?.has(String(g.resource_id).toLowerCase()) ?? false;
            if (!ok) continue;
          }
          const id = String(g.id);
          out.set(`grant:${id}`, {
            id: `grant:${id}`,
            kind: 'grant',
            label: `${g.verb} on ${g.resource_type}${g.resource_id ? '' : ' (all)'}`,
            status: 'active',
            attrs: {
              granteeType: g.grantee_type,
              granteeId: g.grantee_id,
              resourceType: g.resource_type,
              resourceId: g.resource_id ?? null,
              verb: g.verb,
              expiresAt: g.expires_at ? new Date(g.expires_at).toISOString() : null,
              origin: g.origin ?? 'manual',
            },
          });
        }
      })());
    }

    const principalPairs: Array<{ kind: 'account' | 'connector' | 'agent'; rawId: string }> = [];
    const fallbackItems: Array<{ kind: MapNodeKind; rawId: string }> = [];
    for (const item of items) {
      if (['group', 'warrant', 'grant'].includes(item.kind)) continue;
      if (['account', 'connector', 'agent'].includes(item.kind)) {
        principalPairs.push({ kind: item.kind as 'account' | 'connector' | 'agent', rawId: item.rawId });
      } else {
        fallbackItems.push(item);
      }
    }

    if (principalPairs.length > 0) {
      tasks.push((async () => {
        for (const p of principalPairs) out.set(`${p.kind}:${p.rawId}`, null);
        const rawIds = [...new Set(principalPairs.map((p) => p.rawId))];
        const [listed, warrantRes] = await Promise.all([
          principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: rawIds }),
          pool.query('SELECT id::text AS id, minted_under_warrant_id::text AS wid FROM principals WHERE id = ANY($1::uuid[])', [rawIds]),
        ]);
        const byId = new Map(listed.map((p) => [p.id.toLowerCase(), p]));
        const widById = new Map(warrantRes.rows.map((r) => [String(r.id).toLowerCase(), r.wid ? String(r.wid) : null]));
        const activeMatchedIds: string[] = [];
        for (const pair of principalPairs) {
          const p = byId.get(pair.rawId.toLowerCase());
          if (!p || p.status !== 'active') continue;
          const expectedDbKind = pair.kind === 'account' ? 'human' : pair.kind === 'connector' ? 'service' : 'agent';
          if (p.kind !== expectedDbKind) continue;
          if (pair.kind === 'account' && p.parentPrincipalId) continue;
          activeMatchedIds.push(p.id);
        }
        const connected = isRootLoginSession(viewer) || activeMatchedIds.length === 0
          ? new Set(activeMatchedIds.map((id) => id.toLowerCase()))
          : await this.filterConnectedPrincipals(ctx, activeMatchedIds);
        await Promise.all(principalPairs.map(async (pair) => {
          const p = byId.get(pair.rawId.toLowerCase());
          if (!p || p.status !== 'active') return;
          const expectedDbKind = pair.kind === 'account' ? 'human' : pair.kind === 'connector' ? 'service' : 'agent';
          if (p.kind !== expectedDbKind) return;
          if (pair.kind === 'account' && p.parentPrincipalId) return;
          if (!connected.has(p.id.toLowerCase())) return;
          const disclose = await this.memoMayDisclose(viewer, p.id, memo);
          const rawWarrantId = widById.get(p.id.toLowerCase()) ?? null;
          const [showBoundTask, showWarrant] = await Promise.all([
            disclose && p.boundTaskId ? canReadObjectForPage(viewer.actor, 'task', p.boundTaskId) : Promise.resolve(false),
            rawWarrantId ? this.memoWarrantHolderVisible(viewer, p.id, memo) : Promise.resolve(false),
          ]);
          const api = toApiPrincipal(p);
          out.set(`${pair.kind}:${pair.rawId}`, {
            id: `${pair.kind}:${p.id}`,
            kind: pair.kind,
            label: p.displayName || p.handle,
            status: p.status,
            attrs: {
              ...api,
              boundTaskId: showBoundTask ? p.boundTaskId : null,
              mintedUnderWarrantId: showWarrant ? rawWarrantId : null,
              authorityDisclosed: disclose,
            },
          });
        }));
      })());
    }

    if (fallbackItems.length > 0) {
      tasks.push(Promise.all(fallbackItems.map(async (item) => {
        out.set(`${item.kind}:${item.rawId}`, await this.loadAdmittedNode(ctx, item.kind, item.rawId));
      })).then(() => undefined));
    }

    await Promise.all(tasks);
    return out;
  }

  private sqlActiveObjectFilter(type: ExplorerObjectType, alias: string, action: AuthorizationAction): string {
    switch (type) {
      case 'project':
        return `${alias}.status = 'active'`;
      case 'phase':
        return `${alias}.status <> 'archived' AND EXISTS (SELECT 1 FROM projects ${alias}_proj WHERE ${alias}_proj.id = ${alias}.project_id AND ${alias}_proj.status = 'active')`;
      case 'task':
        return `${alias}.status <> 'archived'`;
      case 'report':
        return `${alias}.deleted_at IS NULL AND ${alias}.status <> 'archived'`;
      case 'skill':
        return 'TRUE';
      case 'blueprint':
        return action === 'use' ? `${alias}.published_version_id IS NOT NULL` : 'TRUE';
      case 'personality':
        return `${alias}.retired_at IS NULL`;
      case 'service':
        return `${alias}.status <> 'retired' AND ${alias}.retired_at IS NULL`;
      case 'tool':
        return `${alias}.kind = 'connector' AND ${alias}.status <> 'retired' AND ${alias}.retired_at IS NULL`;
    }
  }

  private sqlConnectorVisibilityTierPredicate(
    actor: AuthorizationActor,
    alias: string,
    idExpr: string,
    params: unknown[],
  ): string {
    const blanketAdmin = authorizationService.authorizeResource(
      actor,
      'read',
      { type: 'service', id: BLANK_SIMULATION_CANDIDATE_ID },
      [],
    ).allowed;
    if (blanketAdmin) return 'TRUE';
    const actorPrincipal = actor.principalId ? actor.principalId.toLowerCase() : null;
    if (!actorPrincipal) {
      return `${alias}.visibility_tier = 'unrestricted'`;
    }
    const chain = new Set<string>([actorPrincipal]);
    if (actor.delegation?.links) {
      for (const link of actor.delegation.links) {
        if (link.principalId) chain.add(link.principalId.toLowerCase());
      }
    }
    params.push([...chain]);
    const listIdx = `$${params.length}`;
    params.push(actorPrincipal);
    const actorIdx = `$${params.length}`;
    return `(
      ${alias}.visibility_tier = 'unrestricted'
      OR ${alias}.created_by_principal_id = ANY(${listIdx}::text[])
      OR ${alias}.principal_id = ANY(${listIdx}::uuid[])
      OR EXISTS (
        SELECT 1 FROM connector_tool_settings cts_v
         WHERE cts_v.service_id = ${idExpr}
           AND (
             cts_v.owner_principal_id = ANY(${listIdx}::uuid[])
             OR (cts_v.owner_principal_id IS NOT NULL AND ${groupOwnerCondition({ owner: 'cts_v.owner_principal_id', account: actorIdx, tier: 'use' })})
           )
      )
      OR EXISTS (
        SELECT 1 FROM grants g_v
         WHERE g_v.resource_id = ${idExpr}
           AND g_v.resource_type IN ('tool', 'service')
           AND (g_v.expires_at IS NULL OR g_v.expires_at > NOW())
           AND (
             (g_v.grantee_type = 'principal' AND g_v.grantee_id = ANY(${listIdx}::uuid[]))
             OR (g_v.grantee_type = 'group' AND EXISTS (
               SELECT 1 FROM group_members gm_v
                WHERE gm_v.group_id = g_v.grantee_id AND gm_v.account_principal_id = ${actorIdx}::uuid
             ))
           )
      )
      OR EXISTS (
        SELECT 1 FROM tasks t_v
         WHERE t_v.execution_service_id = ${idExpr}
           AND (
             t_v.owner_principal_id = ANY(${listIdx}::uuid[])
             OR t_v.shepherd_principal_id = ANY(${listIdx}::uuid[])
             OR t_v.verifier_principal_id = ANY(${listIdx}::uuid[])
             OR t_v.account_owner_principal_id = ANY(${listIdx}::uuid[])
           )
      )
    )`;
  }

  private sqlAdmittedObjectArm(
    actor: AuthorizationActor,
    type: ExplorerObjectType,
    alias: string,
    idExpr: string,
    params: unknown[],
  ): { possible: boolean; sql: string } {
    if (!hasObjectPageReadScope(actor, type)) return { possible: false, sql: 'FALSE' };
    const action = objectPageReadAction(actor, type);
    const scope = authorizationRepository.listScope(actor, type as GrantResourceType, action);
    const cond = scope.render(params.length + 1);
    params.push(...cond.params);
    let sql = `(${this.sqlActiveObjectFilter(type, alias, action)} AND ${idExpr} IN (SELECT ${scope.id} FROM ${scope.from} WHERE ${cond.sql}))`;
    if (type === 'tool') {
      if (!hasObjectPageReadScope(actor, 'service')) return { possible: false, sql: 'FALSE' };
      const svcScope = authorizationRepository.listScope(actor, 'service', 'read');
      const svcCond = svcScope.render(params.length + 1);
      params.push(...svcCond.params);
      const tierSql = this.sqlConnectorVisibilityTierPredicate(actor, alias, idExpr, params);
      sql = `(${sql} AND ${idExpr} IN (SELECT ${svcScope.id} FROM ${svcScope.from} WHERE ${svcCond.sql}) AND ${tierSql})`;
    }
    return { possible: true, sql };
  }

  private sqlExecutorFor(arms: string[]): Queryable {
    const touchesReports = arms.some((a) => /\breports\b/.test(a));
    return touchesReports ? reportReadDatabase() : pool;
  }

  private async countSqlEdgeUnion(arms: string[], params: unknown[]): Promise<{ count: number; truncatedCount: boolean }> {
    if (arms.length === 0) return { count: 0, truncatedCount: false };
    const unionSql = arms.join(' UNION ALL ');
    const res = await this.sqlExecutorFor(arms).query(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql} LIMIT ${ACCESS_MAP_COUNT_QUERY_CAP}) edge_count_sub`,
      params,
    );
    const cnt = Number(res.rows[0]?.cnt ?? 0);
    return {
      count: Math.min(cnt, ACCESS_MAP_CATEGORY_COUNT_CAP),
      truncatedCount: cnt > ACCESS_MAP_CATEGORY_COUNT_CAP,
    };
  }

  private async pageSqlEdgeUnion(
    arms: string[],
    params: unknown[],
    afterKey: string | null,
    rowLimit: number,
  ): Promise<Array<{ edge: MapEdgeDTO; peerKind: MapNodeKind; peerRawId: string; sqlAdmitted: boolean }>> {
    if (arms.length === 0 || rowLimit <= 0) return [];
    const unionSql = arms.join(' UNION ALL ');
    const queryParams = [...params, afterKey, rowLimit];
    const afterIdx = params.length + 1;
    const limitIdx = params.length + 2;
    const keyExpr = `(edge_sub.edge_kind || '|' || edge_sub.edge_from || '|' || edge_sub.edge_to || '|' || edge_sub.edge_id)`;
    const res = await this.sqlExecutorFor(arms).query(
      `SELECT edge_id, edge_kind, edge_from, edge_to, peer_kind, peer_id, attrs, bases
         FROM (${unionSql}) edge_sub
        WHERE ($${afterIdx}::text IS NULL OR ${keyExpr} COLLATE "C" > $${afterIdx} COLLATE "C")
        ORDER BY ${keyExpr} COLLATE "C" ASC
        LIMIT $${limitIdx}`,
      queryParams,
    );
    return res.rows.map((r) => {
      const attrs = (r.attrs && typeof r.attrs === 'object' ? r.attrs : {}) as Record<string, unknown>;
      const bases = Array.isArray(r.bases) ? r.bases.map(String) : undefined;
      const edge: MapEdgeDTO = {
        id: String(r.edge_id),
        kind: String(r.edge_kind) as MapEdgeKind,
        from: String(r.edge_from),
        to: String(r.edge_to),
        attrs,
        ...(bases ? { bases } : {}),
      };
      return {
        edge,
        peerKind: String(r.peer_kind) as MapNodeKind,
        peerRawId: String(r.peer_id),
        sqlAdmitted: true,
      };
    });
  }

  private async countTaggedSqlArms(
    taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }>,
    params: unknown[],
  ): Promise<{
    count: number;
    truncatedCount: boolean;
    byBranch: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; count: number; truncatedCount: boolean }>;
  }> {
    if (taggedArms.length === 0) return { count: 0, truncatedCount: false, byBranch: [] };
    const grouped = new Map<string, { peerKind: MapNodeKind; direction: MapBranchDirection; arms: string[] }>();
    for (const arm of taggedArms) {
      const k = `${arm.direction}:${arm.peerKind}`;
      const existing = grouped.get(k);
      if (existing) existing.arms.push(arm.sql);
      else grouped.set(k, { peerKind: arm.peerKind, direction: arm.direction, arms: [arm.sql] });
    }
    const entries = [...grouped.values()];
    // Each branch group references only a subset of the shared positional parameters; PostgreSQL
    // rejects unused or untyped gaps, so renumber every group's `$N` references onto a compact list.
    const compactGroup = (arms: string[]): { arms: string[]; params: unknown[] } => {
      const remap = new Map<number, number>();
      const compactParams: unknown[] = [];
      const rewritten = arms.map((sql) => sql.replace(/\$(\d+)(?!\d)/g, (_m, digits: string) => {
        const original = Number(digits);
        let next = remap.get(original);
        if (next === undefined) {
          compactParams.push(params[original - 1]);
          next = compactParams.length;
          remap.set(original, next);
        }
        return `$${next}`;
      }));
      return { arms: rewritten, params: compactParams };
    };
    const results = await Promise.all(entries.map((entry) => {
      const compact = compactGroup(entry.arms);
      return this.countSqlEdgeUnion(compact.arms, compact.params);
    }));
    let rawTotal = 0;
    let anyTrunc = false;
    const byBranch: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; count: number; truncatedCount: boolean }> = [];
    entries.forEach((entry, idx) => {
      const r = results[idx];
      rawTotal += r.count;
      if (r.truncatedCount) anyTrunc = true;
      if (r.count > 0) {
        byBranch.push({
          peerKind: entry.peerKind,
          direction: entry.direction,
          count: r.count,
          truncatedCount: r.truncatedCount,
        });
      }
    });
    return {
      count: Math.min(rawTotal, ACCESS_MAP_CATEGORY_COUNT_CAP),
      truncatedCount: anyTrunc || rawTotal > ACCESS_MAP_CATEGORY_COUNT_CAP,
      byBranch,
    };
  }

  private ownedObjectArmSpecs(
    actor: AuthorizationActor,
    ownerNodeId: string,
    ownerId: string,
    targetFilter: MapNodeKind | null = null,
    directionFilter: MapBranchDirection | null = null,
    pathBulkFilter?: PathBulkFilter,
    isPrincipalSeed = false,
  ): { hasAnyScope: boolean; arms: string[]; taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }>; params: unknown[] } {
    const params: unknown[] = [ownerNodeId, ownerId];
    const arms: string[] = [];
    const taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }> = [];
    const specs: Array<{ type: ExplorerObjectType; from: string; ownerCol: string; candId: string }> = [
      { type: 'project', from: 'projects cand', ownerCol: 'cand.owner_principal_id', candId: 'cand.id' },
      { type: 'task', from: 'tasks cand', ownerCol: 'cand.account_owner_principal_id', candId: 'cand.id' },
      { type: 'report', from: 'reports cand', ownerCol: 'cand.account_owner_principal_id', candId: 'cand.id' },
      { type: 'skill', from: 'skills cand', ownerCol: 'cand.owner_principal_id', candId: 'cand.id' },
      { type: 'blueprint', from: 'blueprints cand', ownerCol: 'cand.owner_principal_id', candId: 'cand.id' },
      { type: 'tool', from: 'connector_tool_settings cts JOIN services cand ON cand.id = cts.service_id', ownerCol: 'cts.owner_principal_id', candId: 'cand.id' },
    ];
    let hasAnyScope = false;
    if (directionFilter === 'in') {
      return { hasAnyScope: specs.some((s) => hasObjectPageReadScope(actor, s.type)), arms, taggedArms, params };
    }
    for (const s of specs) {
      if (!hasObjectPageReadScope(actor, s.type)) continue;
      hasAnyScope = true;
      if (targetFilter && s.type !== targetFilter) continue;
      const isBulkSpec = isPrincipalSeed && (s.type === 'task' || s.type === 'report');
      let extraBulkWhere = '';
      if (pathBulkFilter) {
        if (pathBulkFilter.onlyBulkArms) {
          if (!isBulkSpec) continue;
        } else if (isBulkSpec) {
          const allowedIds = pathBulkFilter.targetsByKind.get(s.type);
          if (!allowedIds || allowedIds.length === 0) continue;
          params.push(allowedIds);
          extraBulkWhere = ` AND ${s.candId} = ANY($${params.length}::uuid[])`;
        }
      }
      const adm = this.sqlAdmittedObjectArm(actor, s.type, 'cand', s.candId, params);
      if (!adm.possible) continue;
      const sql = `SELECT ('owns:' || $1::text || '->${s.type}:' || ${s.candId}::text)::text AS edge_id,
                'owns'::text AS edge_kind,
                $1::text AS edge_from,
                ('${s.type}:' || ${s.candId}::text)::text AS edge_to,
                '${s.type}'::text AS peer_kind,
                ${s.candId}::text AS peer_id,
                '{}'::jsonb AS attrs,
                '["owner"]'::jsonb AS bases
           FROM ${s.from}
          WHERE ${s.ownerCol} = $2::uuid AND ${adm.sql}${extraBulkWhere}`;
      arms.push(sql);
      taggedArms.push({ peerKind: s.type, direction: 'out', sql });
    }
    return { hasAnyScope, arms, taggedArms, params };
  }

  private subjectObjectRoleArmSpecs(
    actor: AuthorizationActor,
    subjectType: 'account' | 'group',
    subjectNodeId: string,
    subjectId: string,
    disclosed: boolean,
    targetFilter: MapNodeKind | null = null,
    directionFilter: MapBranchDirection | null = null,
  ): { hasAnyScope: boolean; arms: string[]; taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }>; params: unknown[] } {
    const params: unknown[] = [subjectNodeId, subjectId];
    const arms: string[] = [];
    const taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }> = [];
    const roleTypes: ExplorerObjectType[] = ['project', 'phase', 'task', 'report', 'skill', 'blueprint'];
    const tables: Record<string, string> = {
      project: 'projects cand',
      phase: 'phases cand',
      task: 'tasks cand',
      report: 'reports cand',
      skill: 'skills cand',
      blueprint: 'blueprints cand',
    };
    let hasAnyScope = false;
    if (directionFilter === 'in') {
      return { hasAnyScope: roleTypes.some((oType) => hasObjectPageReadScope(actor, oType)), arms, taggedArms, params };
    }
    for (const oType of roleTypes) {
      if (!hasObjectPageReadScope(actor, oType)) continue;
      hasAnyScope = true;
      if (!disclosed) continue;
      if (targetFilter && oType !== targetFilter) continue;
      const adm = this.sqlAdmittedObjectArm(actor, oType, 'cand', 'cand.id', params);
      if (!adm.possible) continue;
      const sql = `SELECT ('object-role:' || $1::text || '->${oType}:' || org.object_id::text || ':' || org.id::text)::text AS edge_id,
                'object-role'::text AS edge_kind,
                $1::text AS edge_from,
                ('${oType}:' || org.object_id::text)::text AS edge_to,
                '${oType}'::text AS peer_kind,
                org.object_id::text AS peer_id,
                jsonb_build_object('role', org.role) AS attrs,
                '["object-role"]'::jsonb AS bases
           FROM object_role_grants org
           JOIN ${tables[oType]} ON cand.id = org.object_id
          WHERE org.subject_type = '${subjectType}'
            AND org.subject_id = $2::uuid
            AND org.object_type = '${oType}'
            AND (org.expires_at IS NULL OR org.expires_at > NOW())
            AND ${adm.sql}`;
      arms.push(sql);
      taggedArms.push({ peerKind: oType, direction: 'out', sql });
    }
    return { hasAnyScope, arms, taggedArms, params };
  }

  private objectCategoryArmSpecs(
    actor: AuthorizationActor,
    seedType: ExplorerObjectType,
    seedNodeId: string,
    objectId: string,
    edgeKind: MapEdgeKind,
    targetFilter: MapNodeKind | null = null,
    directionFilter: MapBranchDirection | null = null,
    pathBulkFilter?: PathBulkFilter,
  ): { hasAnyScope: boolean; arms: string[]; taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }>; params: unknown[] } {
    const params: unknown[] = [seedNodeId, objectId];
    const arms: string[] = [];
    const taggedArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }> = [];
    let hasAnyScope = false;
    const addArm = (peerType: ExplorerObjectType, fromClause: string, whereSql: string, edgeIdSql: string, fromSql: string, toSql: string) => {
      if (!hasObjectPageReadScope(actor, peerType)) return;
      hasAnyScope = true;
      const dir: MapBranchDirection = fromSql === '$1::text' ? 'out' : 'in';
      if (targetFilter && peerType !== targetFilter) return;
      if (directionFilter && dir !== directionFilter) return;
      const isBulkCategoryArm =
        dir === 'out'
        && (seedType === 'project' || seedType === 'phase' || seedType === 'task')
        && (
          edgeKind === 'contains'
          || edgeKind === 'report-of'
          || (edgeKind === 'skill-attached' && Boolean(pathBulkFilter?.skipSkillAttached))
        );
      let extraBulkWhere = '';
      if (pathBulkFilter) {
        if (pathBulkFilter.onlyBulkArms) {
          if (!isBulkCategoryArm) return;
        } else if (isBulkCategoryArm) {
          const allowedIds = pathBulkFilter.targetsByKind.get(peerType);
          if (!allowedIds || allowedIds.length === 0) return;
          params.push(allowedIds);
          extraBulkWhere = ` AND cand.id = ANY($${params.length}::uuid[])`;
        }
      }
      const adm = this.sqlAdmittedObjectArm(actor, peerType, 'cand', 'cand.id', params);
      if (!adm.possible) return;
      const sql = `SELECT (${edgeIdSql})::text AS edge_id,
                '${edgeKind}'::text AS edge_kind,
                (${fromSql})::text AS edge_from,
                (${toSql})::text AS edge_to,
                '${peerType}'::text AS peer_kind,
                cand.id::text AS peer_id,
                '{}'::jsonb AS attrs,
                NULL::jsonb AS bases
           FROM ${fromClause}
          WHERE ${whereSql} AND ${adm.sql}${extraBulkWhere}`;
      arms.push(sql);
      taggedArms.push({ peerKind: peerType, direction: dir, sql });
    };

    if (seedType === 'project') {
      if (edgeKind === 'contains') {
        addArm('phase', 'phases cand', 'cand.project_id = $2::uuid', `'contains:' || $1::text || '->phase:' || cand.id::text`, '$1::text', `'phase:' || cand.id::text`);
        addArm('task', 'tasks cand', 'cand.project_id = $2::uuid', `'contains:' || $1::text || '->task:' || cand.id::text`, '$1::text', `'task:' || cand.id::text`);
      } else if (edgeKind === 'report-of') {
        addArm('report', 'reports cand', 'cand.project_id = $2::uuid', `'report-of:' || $1::text || '->report:' || cand.id::text`, '$1::text', `'report:' || cand.id::text`);
      } else if (edgeKind === 'skill-attached') {
        addArm('skill', 'project_skills ps JOIN skills cand ON cand.id = ps.skill_id', 'ps.project_id = $2::uuid', `'skill-attached:' || $1::text || '->skill:' || cand.id::text`, '$1::text', `'skill:' || cand.id::text`);
      }
    } else if (seedType === 'phase') {
      if (edgeKind === 'contains') {
        addArm('project', 'phases ph_seed JOIN projects cand ON cand.id = ph_seed.project_id', 'ph_seed.id = $2::uuid', `'contains:project:' || cand.id::text || '->' || $1::text`, `'project:' || cand.id::text`, '$1::text');
        addArm('task', 'tasks cand', 'cand.phase_id = $2::uuid', `'contains:' || $1::text || '->task:' || cand.id::text`, '$1::text', `'task:' || cand.id::text`);
      } else if (edgeKind === 'inherits') {
        addArm('project', 'phases ph_seed JOIN projects cand ON cand.id = ph_seed.project_id', 'ph_seed.id = $2::uuid AND ph_seed.restricted_access IS NOT TRUE', `'inherits:project:' || cand.id::text || '->' || $1::text`, `'project:' || cand.id::text`, '$1::text');
      }
    } else if (seedType === 'task') {
      if (edgeKind === 'contains') {
        addArm('phase', 'tasks t_seed JOIN phases cand ON cand.id = t_seed.phase_id', 't_seed.id = $2::uuid', `'contains:phase:' || cand.id::text || '->' || $1::text`, `'phase:' || cand.id::text`, '$1::text');
        addArm('project', 'tasks t_seed JOIN projects cand ON cand.id = t_seed.project_id', 't_seed.id = $2::uuid', `'contains:project:' || cand.id::text || '->' || $1::text`, `'project:' || cand.id::text`, '$1::text');
      } else if (edgeKind === 'inherits') {
        addArm(
          'project',
          'tasks t_seed LEFT JOIN phases ph_seed ON ph_seed.id = t_seed.phase_id JOIN projects cand ON cand.id = t_seed.project_id',
          't_seed.id = $2::uuid AND t_seed.restricted_access IS NOT TRUE AND COALESCE(ph_seed.restricted_access, FALSE) IS NOT TRUE',
          `'inherits:project:' || cand.id::text || '->' || $1::text`,
          `'project:' || cand.id::text`,
          '$1::text',
        );
        addArm(
          'phase',
          'tasks t_seed JOIN phases cand ON cand.id = t_seed.phase_id',
          't_seed.id = $2::uuid AND t_seed.restricted_access IS NOT TRUE AND cand.restricted_access IS TRUE',
          `'inherits:phase:' || cand.id::text || '->' || $1::text`,
          `'phase:' || cand.id::text`,
          '$1::text',
        );
      } else if (edgeKind === 'report-of') {
        addArm(
          'report',
          'reports cand',
          `(cand.source_task_id = $2::uuid OR $2::uuid = ANY(COALESCE(cand.task_ids, ARRAY[]::uuid[])) OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $2::uuid AND tr.kind = 'report' AND tr.target_id = cand.id AND tr.unlinked_at IS NULL))`,
          `'report-of:' || $1::text || '->report:' || cand.id::text`,
          '$1::text',
          `'report:' || cand.id::text`,
        );
      }
    } else if (seedType === 'report') {
      if (edgeKind === 'report-of') {
        addArm('project', 'reports r_seed JOIN projects cand ON cand.id = r_seed.project_id', 'r_seed.id = $2::uuid', `'report-of:project:' || cand.id::text || '->' || $1::text`, `'project:' || cand.id::text`, '$1::text');
        const linkedReportsFrom =
          '(SELECT ' +
          `r.source_task_id AS tid FROM reports r WHERE r.id = $2::uuid AND r.source_task_id IS NOT NULL ` +
          `UNION SELECT UNNEST(COALESCE(r.task_ids, ARRAY[]::uuid[])) AS tid FROM reports r WHERE r.id = $2::uuid ` +
          `UNION SELECT tr.task_id AS tid FROM task_references tr WHERE tr.kind = 'report' AND tr.target_id = $2::uuid AND tr.unlinked_at IS NULL) linked_t JOIN tasks cand ON cand.id = linked_t.tid`;
        addArm(
          'task',
          `${linkedReportsFrom}`,
          'TRUE',
          `'report-of:task:' || cand.id::text || '->' || $1::text`,
          `'task:' || cand.id::text`,
          '$1::text',
        );
      }
    } else if (seedType === 'skill') {
      if (edgeKind === 'skill-attached') {
        addArm('project', 'project_skills ps JOIN projects cand ON cand.id = ps.project_id', 'ps.skill_id = $2::uuid', `'skill-attached:project:' || cand.id::text || '->' || $1::text`, `'project:' || cand.id::text`, '$1::text');
      }
    }
    return { hasAnyScope, arms, taggedArms, params };
  }

  async categories(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    options: NeighboursOptions = {},
  ): Promise<{
    node: MapNodeDTO;
    categories: AccessMapCategoryDTO[];
    branches: AccessMapBranchDTO[];
    projection: 'root' | 'self' | 'directory';
    evaluatedAt: string;
    semantics: string;
  }> {
    rejectUnknownParams(rawQuery, ['node']);
    const seed = parseNodeId(rawQuery.node);
    const epoch = options.bypassCache ? null : await this.readAuthorityEpoch();
    const cacheKey = epoch !== null
      ? buildAccessMapCacheKey({
        endpoint: 'categories',
        epoch,
        viewer: ctx.viewer,
        flags: this.cacheFlagsDigest(),
        seedNodeId: seed.nodeId,
        seedKind: seed.kind,
        queryPart: '',
      })
      : null;
    if (cacheKey) {
      const cached = this.responseCache.get(cacheKey);
      if (cached) {
        const freshSeed = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
        if (freshSeed) {
          return { ...cached, node: freshSeed };
        }
        this.responseCache.delete(cacheKey);
      }
    }
    const seedNode = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
    if (!seedNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }

    const startedAt = Date.now();
    const hardDeadline = startedAt + (options.hardBudgetMs ?? options.budgetMs ?? ACCESS_MAP_HARD_TIME_BUDGET_MS);
    const overBudget = (): boolean => Date.now() > hardDeadline;
    if (overBudget()) throw accessMapTimeout();

    const { viewer } = ctx;
    const actor = viewer.actor;
    const reportsProjectReadEnabled = authorizationService.isReportsProjectAccessEnabled('sqlCondition');
    const categories: AccessMapCategoryDTO[] = [];
    const branches: AccessMapBranchDTO[] = [];
    const pushCategory = (
      edgeKind: MapEdgeKind,
      label: string,
      nodeKinds: MapNodeKind[],
      count: number,
      truncatedCount = false,
    ) => {
      categories.push({ category: edgeKind, edgeKind, label, nodeKinds, count, truncatedCount });
    };
    const pushBranch = (
      direction: MapBranchDirection,
      edgeKind: MapEdgeKind,
      targetKind: MapNodeKind,
      count: number,
      truncatedCount = false,
    ) => {
      if (count <= 0) return;
      const meta = describeAccessMapBranch(seed.kind, direction, edgeKind, targetKind, { reportsProjectReadEnabled });
      branches.push({
        key: branchKeyOf(seed.nodeId, direction, edgeKind, targetKind),
        direction,
        edgeKind,
        targetKind,
        label: meta.label,
        description: meta.description,
        count,
        truncatedCount,
        accessSemantic: meta.accessSemantic,
      });
    };

    const countGrantRowsForScope = async (
      whereSql: string,
      params: unknown[],
    ): Promise<{ hasAnyScope: boolean; count: number; truncatedCount: boolean }> => {
      const heldTypes = EXPLORER_OBJECT_TYPES.filter((t) => hasObjectPageReadScope(actor, t));
      if (heldTypes.length === 0) {
        return { hasAnyScope: false, count: 0, truncatedCount: false };
      }
      const p = [...params];
      const exactArms: string[] = [];
      for (const rType of heldTypes) {
        const adm = this.sqlAdmittedObjectArm(actor, rType, 'cand', 'cand.id', p);
        if (!adm.possible) continue;
        const tbl = rType === 'project' ? 'projects'
          : rType === 'phase' ? 'phases'
          : rType === 'task' ? 'tasks'
          : rType === 'report' ? 'reports'
          : rType === 'skill' ? 'skills'
          : rType === 'blueprint' ? 'blueprints'
          : rType === 'personality' ? 'personalities'
          : 'services';
        exactArms.push(
          `SELECT g.id::text AS edge_id FROM grants g JOIN ${tbl} cand ON cand.id = g.resource_id
            WHERE (${whereSql}) AND (g.expires_at IS NULL OR g.expires_at > NOW())
              AND g.resource_type = '${rType}' AND g.resource_id IS NOT NULL AND ${adm.sql}`,
        );
      }
      p.push([...heldTypes]);
      const typesIdx = `$${p.length}`;
      const wildcardArm = `SELECT g.id::text AS edge_id FROM grants g
        WHERE (${whereSql}) AND (g.expires_at IS NULL OR g.expires_at > NOW())
          AND g.resource_id IS NULL AND g.resource_type = ANY(${typesIdx}::text[])`;
      const allArms = [wildcardArm, ...exactArms];
      const res = await (heldTypes.includes('report') ? reportReadDatabase() : pool).query(
        `SELECT COUNT(*)::int AS cnt FROM (${allArms.join(' UNION ALL ')} LIMIT ${ACCESS_MAP_COUNT_QUERY_CAP}) gc`,
        p,
      );
      const cnt = Number(res.rows[0]?.cnt ?? 0);
      return {
        hasAnyScope: true,
        count: Math.min(cnt, ACCESS_MAP_CATEGORY_COUNT_CAP),
        truncatedCount: cnt > ACCESS_MAP_CATEGORY_COUNT_CAP,
      };
    };

    const countToolAudienceTools = async (
      fromWhereSql: string,
      params: unknown[],
    ): Promise<{ hasScope: boolean; count: number; truncatedCount: boolean }> => {
      if (!hasObjectPageReadScope(actor, 'tool')) return { hasScope: false, count: 0, truncatedCount: false };
      const p = [...params];
      const adm = this.sqlAdmittedObjectArm(actor, 'tool', 'se', 'se.id', p);
      if (!adm.possible) return { hasScope: false, count: 0, truncatedCount: false };
      const res = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM (
           SELECT se.id FROM ${fromWhereSql} AND ${adm.sql} LIMIT ${ACCESS_MAP_COUNT_QUERY_CAP}
         ) tc`,
        p,
      );
      const cnt = Number(res.rows[0]?.cnt ?? 0);
      return {
        hasScope: true,
        count: Math.min(cnt, ACCESS_MAP_CATEGORY_COUNT_CAP),
        truncatedCount: cnt > ACCESS_MAP_CATEGORY_COUNT_CAP,
      };
    };

    const countVisibleProfilesForPrincipalOrGroup = async (
      assigneeType: 'principal' | 'group',
      assigneeId: string,
    ): Promise<number> => {
      const assigns = await pool.query(
        `SELECT DISTINCT ap.id::text AS profile_id
           FROM access_profile_assignments apa
           JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
          WHERE apa.assignee_type = $1 AND apa.assignee_id = $2::uuid`,
        [assigneeType, assigneeId],
      );
      let cnt = 0;
      for (const row of assigns.rows) {
        if (await this.loadAdmittedNode(ctx, 'access-profile', String(row.profile_id))) cnt += 1;
      }
      return cnt;
    };

    const countCollectBranches = async (edgeKind: MapEdgeKind): Promise<{
      total: number;
      groups: Array<{ direction: MapBranchDirection; targetKind: MapNodeKind; count: number }>;
    }> => {
      let total = 0;
      const groupCounts = new Map<string, { direction: MapBranchDirection; targetKind: MapNodeKind; count: number }>();
      const bump = (direction: MapBranchDirection, targetKind: MapNodeKind) => {
        total += 1;
        const gk = `${direction}:${targetKind}`;
        const existing = groupCounts.get(gk);
        if (existing) existing.count += 1;
        else groupCounts.set(gk, { direction, targetKind, count: 1 });
      };
      const pending: Array<{ kind: MapNodeKind; rawId: string; sqlAdmitted?: boolean; direction: MapBranchDirection; targetKind: MapNodeKind }> = [];
      const seen = new Set<string>();
      await this.collectNeighbours(
        ctx,
        seed,
        seedNode,
        (k) => k === edgeKind,
        async (edge, peerKind, peerRawId, sqlAdmitted = false) => {
          if (edge.kind !== edgeKind || seen.has(edge.id)) return;
          seen.add(edge.id);
          const direction: MapBranchDirection = edge.from === seed.nodeId ? 'out' : 'in';
          const targetKind = deriveEdgeTargetKind(edge, seed.nodeId) ?? peerKind;
          pending.push({ kind: peerKind, rawId: peerRawId, sqlAdmitted, direction, targetKind });
        },
        (edge) => {
          if (edge.kind !== edgeKind || seen.has(edge.id)) return;
          seen.add(edge.id);
          const direction: MapBranchDirection = edge.from === seed.nodeId ? 'out' : 'in';
          const targetKind = deriveEdgeTargetKind(edge, seed.nodeId);
          if (targetKind) bump(direction, targetKind);
          else total += 1;
        },
      );
      for (let i = 0; i < pending.length; i += ACCESS_MAP_ADMISSION_CHUNK) {
        if (overBudget()) throw accessMapTimeout();
        const batch = pending.slice(i, i + ACCESS_MAP_ADMISSION_CHUNK);
        const loaded = await Promise.all(batch.map(async (p) => {
          if (p.sqlAdmitted && isExplorerObjectKind(p.kind)) {
            return this.confirmAndLoadSqlAdmittedObject(ctx, p.kind, p.rawId);
          }
          return this.loadAdmittedNode(ctx, p.kind, p.rawId);
        }));
        loaded.forEach((node, idx) => {
          if (node) {
            const item = batch[idx];
            bump(item.direction, item.targetKind);
          }
        });
      }
      return { total, groups: [...groupCounts.values()] };
    };
    const pushCollectedCategory = async (edgeKind: MapEdgeKind, label: string, nodeKinds: MapNodeKind[]) => {
      const res = await countCollectBranches(edgeKind);
      pushCategory(edgeKind, label, nodeKinds, res.total);
      for (const g of res.groups) {
        pushBranch(g.direction, edgeKind, g.targetKind, g.count);
      }
    };

    if (seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent') {
      const pid = seed.rawId;
      const disclose = await mayDiscloseMapAuthority(viewer, pid);

      await pushCollectedCategory('parent', 'Credentials & Parent', ['account', 'connector', 'agent']);
      if (overBudget()) throw accessMapTimeout();

      if (disclose) {
        const gRes = await countGrantRowsForScope(`g.grantee_type = 'principal' AND g.grantee_id = $1::uuid`, [pid]);
        if (gRes.hasAnyScope) {
          pushCategory('holds-grant', 'Grants', ['grant'], gRes.count, gRes.truncatedCount);
          pushBranch('out', 'holds-grant', 'grant', gRes.count, gRes.truncatedCount);
        }
      } else if (EXPLORER_OBJECT_TYPES.some((t) => hasObjectPageReadScope(actor, t))) {
        pushCategory('holds-grant', 'Grants', ['grant'], 0);
      }
      if (overBudget()) throw accessMapTimeout();

      if (await this.warrantHolderVisible(viewer, pid)) {
        await pushCollectedCategory('minted-under', 'Warrants', ['warrant']);
      } else {
        pushCategory('minted-under', 'Warrants', ['warrant'], 0);
      }
      if (overBudget()) throw accessMapTimeout();

      if (seed.kind === 'account') {
        const mems = (await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM group_members gm
             JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
            WHERE gm.account_principal_id = $1::uuid`,
          [pid],
        )).rows[0];
        const memCount = Number(mems?.cnt ?? 0);
        pushCategory('member-of', 'Groups', ['group'], memCount);
        pushBranch('out', 'member-of', 'group', memCount);

        const stews = (await pool.query(
          `SELECT COUNT(*)::int AS cnt
             FROM (${liveStewardRows({ group: null, account: '$1::uuid', roles: "ARRAY['owner', 'manager']::text[]" })}) s
             JOIN principals gp ON gp.id = s.group_id AND gp.kind = 'group' AND gp.status = 'active'`,
          [pid],
        )).rows[0];
        const stewCount = Number(stews?.cnt ?? 0);
        pushCategory('steward-of', 'Stewards', ['group'], stewCount);
        pushBranch('out', 'steward-of', 'group', stewCount);

        const hg = (await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM account_home_groups ahg
             JOIN principals gp ON gp.id = ahg.group_id AND gp.kind = 'group' AND gp.status = 'active'
            WHERE ahg.account_principal_id = $1::uuid`,
          [pid],
        )).rows[0];
        const hgCount = Number(hg?.cnt ?? 0);
        pushCategory('home-group', 'Home Group', ['group'], hgCount);
        pushBranch('out', 'home-group', 'group', hgCount);
        if (overBudget()) throw accessMapTimeout();

        const ownedSpec = this.ownedObjectArmSpecs(actor, seed.nodeId, pid);
        if (ownedSpec.hasAnyScope) {
          const ownedCnt = await this.countTaggedSqlArms(ownedSpec.taggedArms, ownedSpec.params);
          pushCategory('owns', 'Owns', ['project', 'task', 'report', 'skill', 'blueprint', 'tool'], ownedCnt.count, ownedCnt.truncatedCount);
          for (const b of ownedCnt.byBranch) {
            pushBranch(b.direction, 'owns', b.peerKind, b.count, b.truncatedCount);
          }
        }
        if (overBudget()) throw accessMapTimeout();

        if (disclose) {
          const areaCnt = Number((await pool.query(
            `SELECT COUNT(*)::int AS cnt FROM tool_area_audiences taa
              WHERE taa.audience_mode = 'everyone'
                 OR EXISTS (
                   SELECT 1 FROM tool_area_audience_members m
                    WHERE m.area = taa.area
                      AND ((m.subject_type = 'account' AND m.subject_id = $1::uuid)
                        OR (m.subject_type = 'group' AND EXISTS (
                          SELECT 1 FROM group_members gm
                            JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                           WHERE gm.group_id = m.subject_id AND gm.account_principal_id = $1::uuid
                        )))
                 )`,
            [pid],
          )).rows[0]?.cnt ?? 0);
          const toolCnt = await countToolAudienceTools(
            `services se LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
              WHERE (
                COALESCE(cts.audience_mode, 'restricted') = 'everyone'
                OR cts.owner_principal_id = $1::uuid
                OR (cts.owner_principal_id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                   WHERE gm.group_id = cts.owner_principal_id AND gm.account_principal_id = $1::uuid
                ))
                OR EXISTS (
                  SELECT 1 FROM connector_tool_shares s WHERE s.service_id = se.id
                    AND ((s.subject_type = 'account' AND s.subject_id = $1::uuid)
                      OR (s.subject_type = 'group' AND EXISTS (
                        SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                         WHERE gm.group_id = s.subject_id AND gm.account_principal_id = $1::uuid
                      )))
                )
              )`,
            [pid],
          );
          const totalAud = Math.min(areaCnt + toolCnt.count, ACCESS_MAP_CATEGORY_COUNT_CAP);
          pushCategory('tool-audience', 'Tool Audience', toolCnt.hasScope ? ['tool-area', 'tool'] : ['tool-area'], totalAud, toolCnt.truncatedCount);
          pushBranch('out', 'tool-audience', 'tool-area', Math.min(areaCnt, ACCESS_MAP_CATEGORY_COUNT_CAP), areaCnt > ACCESS_MAP_CATEGORY_COUNT_CAP);
          if (toolCnt.hasScope) {
            pushBranch('out', 'tool-audience', 'tool', toolCnt.count, toolCnt.truncatedCount);
          }
        } else {
          pushCategory('tool-audience', 'Tool Audience', hasObjectPageReadScope(actor, 'tool') ? ['tool-area', 'tool'] : ['tool-area'], 0);
        }
        if (overBudget()) throw accessMapTimeout();

        const roleSpec = this.subjectObjectRoleArmSpecs(actor, 'account', seed.nodeId, pid, disclose);
        if (roleSpec.hasAnyScope) {
          const roleCnt = await this.countTaggedSqlArms(roleSpec.taggedArms, roleSpec.params);
          pushCategory('object-role', 'Roles', ['project', 'phase', 'task', 'report', 'skill', 'blueprint'], roleCnt.count, roleCnt.truncatedCount);
          for (const b of roleCnt.byBranch) {
            pushBranch(b.direction, 'object-role', b.peerKind, b.count, b.truncatedCount);
          }
        }
        if (overBudget()) throw accessMapTimeout();

        await pushCollectedCategory('knowledge-attached', 'Knowledge', ['group']);
      }

      if (seed.kind === 'agent' && hasObjectPageReadScope(actor, 'task')) {
        let boundCount = 0;
        if (typeof seedNode.attrs.boundTaskId === 'string') {
          const p: unknown[] = [seedNode.attrs.boundTaskId];
          const adm = this.sqlAdmittedObjectArm(actor, 'task', 'cand', 'cand.id', p);
          if (adm.possible) {
            const c = await this.countSqlEdgeUnion(
              [`SELECT cand.id::text AS edge_id FROM tasks cand WHERE cand.id = $1::uuid AND ${adm.sql}`],
              p,
            );
            boundCount = c.count;
          }
        }
        pushCategory('inherits', 'Inherits', ['task'], boundCount);
        pushBranch('out', 'inherits', 'task', boundCount);
      }

      const profCount = disclose ? await countVisibleProfilesForPrincipalOrGroup('principal', pid) : 0;
      pushCategory('profile-assignee', 'Access Profiles', ['access-profile'], profCount);
      pushBranch('out', 'profile-assignee', 'access-profile', profCount);
    } else if (seed.kind === 'group') {
      const gid = seed.rawId;
      const canAuth = await this.canSeeGroupAuthority(viewer, gid);
      const canMemberAuth = canAuth || (await this.canSeeGroupGrantRoleProfile(viewer, gid));
      const canArea = await this.canSeeGroupToolAreaAudience(viewer, gid);

      // R2 + E1264: count ONLY visible connected members via principalService.listPrincipals, never groups.member_count
      const rawMembers = await pool.query(
        `SELECT gm.account_principal_id::text AS account_id FROM group_members gm
           JOIN principals p ON p.id = gm.account_principal_id AND p.status = 'active'
          WHERE gm.group_id = $1::uuid`,
        [gid],
      );
      const memIds = rawMembers.rows.map((r) => String(r.account_id));
      const visMembers = memIds.length > 0
        ? await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: memIds })
        : [];
      const connectedMembers = isRootLoginSession(viewer)
        ? visMembers
        : await (async () => {
          const allowed = await this.filterConnectedPrincipals(ctx, visMembers.map((p) => p.id));
          return visMembers.filter((p) => allowed.has(p.id.toLowerCase()));
        })();
      pushCategory('member-of', 'Members', ['account'], connectedMembers.length);
      pushBranch('in', 'member-of', 'account', connectedMembers.length);
      if (overBudget()) throw accessMapTimeout();

      const rawStews = await pool.query(
        `SELECT gm.account_principal_id::text AS account_id FROM group_members gm
           JOIN principals p ON p.id = gm.account_principal_id AND p.status = 'active'
           JOIN LATERAL (${liveStewardRows({ group: '$1::uuid', account: 'p.id', roles: "ARRAY['owner', 'manager']::text[]" })}) sr ON TRUE
          WHERE gm.group_id = $1::uuid`,
        [gid],
      );
      const stewIds = rawStews.rows.map((r) => String(r.account_id));
      const visStews = stewIds.length > 0
        ? await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: stewIds })
        : [];
      const connectedStews = isRootLoginSession(viewer)
        ? visStews
        : await (async () => {
          const allowed = await this.filterConnectedPrincipals(ctx, visStews.map((p) => p.id));
          return visStews.filter((p) => allowed.has(p.id.toLowerCase()));
        })();
      pushCategory('steward-of', 'Stewards', ['account'], connectedStews.length);
      pushBranch('in', 'steward-of', 'account', connectedStews.length);
      if (overBudget()) throw accessMapTimeout();

      const ownedSpec = this.ownedObjectArmSpecs(actor, seed.nodeId, gid);
      if (ownedSpec.hasAnyScope) {
        const ownedCnt = await this.countTaggedSqlArms(ownedSpec.taggedArms, ownedSpec.params);
        pushCategory('owns', 'Owns', ['project', 'task', 'report', 'skill', 'blueprint', 'tool'], ownedCnt.count, ownedCnt.truncatedCount);
        for (const b of ownedCnt.byBranch) {
          pushBranch(b.direction, 'owns', b.peerKind, b.count, b.truncatedCount);
        }
      }
      if (overBudget()) throw accessMapTimeout();

      if (canAuth || canArea) {
        const areaCnt = canArea
          ? Number((await pool.query(
            `SELECT COUNT(*)::int AS cnt FROM tool_area_audience_members WHERE subject_type = 'group' AND subject_id = $1::uuid`,
            [gid],
          )).rows[0]?.cnt ?? 0)
          : 0;
        const toolCnt = canAuth
          ? await countToolAudienceTools(
            `services se LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
              WHERE (cts.owner_principal_id = $1::uuid OR EXISTS (
                SELECT 1 FROM connector_tool_shares s WHERE s.service_id = se.id AND s.subject_type = 'group' AND s.subject_id = $1::uuid
              ))`,
            [gid],
          )
          : { hasScope: hasObjectPageReadScope(actor, 'tool'), count: 0, truncatedCount: false };
        pushCategory('tool-audience', 'Tool Audience', toolCnt.hasScope ? ['tool-area', 'tool'] : ['tool-area'], Math.min(areaCnt + toolCnt.count, ACCESS_MAP_CATEGORY_COUNT_CAP), toolCnt.truncatedCount);
        pushBranch('out', 'tool-audience', 'tool-area', Math.min(areaCnt, ACCESS_MAP_CATEGORY_COUNT_CAP), areaCnt > ACCESS_MAP_CATEGORY_COUNT_CAP);
        if (toolCnt.hasScope) {
          pushBranch('out', 'tool-audience', 'tool', toolCnt.count, toolCnt.truncatedCount);
        }
      } else {
        pushCategory('tool-audience', 'Tool Audience', hasObjectPageReadScope(actor, 'tool') ? ['tool-area', 'tool'] : ['tool-area'], 0);
      }

      if (canMemberAuth) {
        const gRes = await countGrantRowsForScope(`g.grantee_type = 'group' AND g.grantee_id = $1::uuid`, [gid]);
        if (gRes.hasAnyScope) {
          pushCategory('holds-grant', 'Grants', ['grant'], gRes.count, gRes.truncatedCount);
          pushBranch('out', 'holds-grant', 'grant', gRes.count, gRes.truncatedCount);
        }
      } else if (EXPLORER_OBJECT_TYPES.some((t) => hasObjectPageReadScope(actor, t))) {
        pushCategory('holds-grant', 'Grants', ['grant'], 0);
      }
      if (overBudget()) throw accessMapTimeout();

      const roleSpec = this.subjectObjectRoleArmSpecs(actor, 'group', seed.nodeId, gid, canMemberAuth);
      if (roleSpec.hasAnyScope) {
        const roleCnt = await this.countTaggedSqlArms(roleSpec.taggedArms, roleSpec.params);
        pushCategory('object-role', 'Roles', ['project', 'phase', 'task', 'report', 'skill', 'blueprint'], roleCnt.count, roleCnt.truncatedCount);
        for (const b of roleCnt.byBranch) {
          pushBranch(b.direction, 'object-role', b.peerKind, b.count, b.truncatedCount);
        }
      }
      if (overBudget()) throw accessMapTimeout();

      const groupProfCount = canAuth
        ? await countVisibleProfilesForPrincipalOrGroup('group', gid)
        : canMemberAuth
          ? await (async () => {
            const assigns = await pool.query(
              `SELECT DISTINCT ap.id::text AS profile_id
                 FROM access_profile_assignments apa
                 JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
                WHERE apa.assignee_type = 'group' AND apa.assignee_id = $1::uuid`,
              [gid],
            );
            let c = 0;
            for (const r of assigns.rows) {
              const pid = String(r.profile_id);
              if ((await this.loadAdmittedNode(ctx, 'access-profile', pid)) && (await this.profileVisibleViaMemberRules(ctx, pid))) {
                c += 1;
              }
            }
            return c;
          })()
          : 0;
      pushCategory('profile-assignee', 'Access Profiles', ['access-profile'], groupProfCount);
      pushBranch('out', 'profile-assignee', 'access-profile', groupProfCount);
      await pushCollectedCategory('linked-to', 'Directory Links', isRootLoginSession(viewer) ? ['directory-group-ref', 'identity-provider'] : ['directory-group-ref']);
      await pushCollectedCategory('knowledge-attached', 'Knowledge', ['account', 'knowledge-source']);
    } else if (isExplorerObjectKind(seed.kind)) {
      const oType = seed.kind;
      const oid = seed.rawId;

      const authReadable = await this.boardWideAuthenticatedReadableIds([{ type: oType, id: oid }]);
      const bwObjCount = authReadable.has(`${oType}:${oid}`) ? 3 : 2;
      pushCategory('board-wide', 'Board-wide Access', ['class'], bwObjCount);
      pushBranch('in', 'board-wide', 'class', bwObjCount);
      if (overBudget()) throw accessMapTimeout();

      if (['project', 'task', 'report', 'skill', 'blueprint', 'tool'].includes(oType)) {
        await pushCollectedCategory('owns', 'Owns', ['account', 'group', 'connector', 'agent']);
      }
      if (overBudget()) throw accessMapTimeout();

      if (hasObjectPageReadScope(actor, oType)) {
        await pushCollectedCategory('holds-grant', 'Grants', ['grant']);
      }
      if (overBudget()) throw accessMapTimeout();

      if (['project', 'phase', 'task', 'report', 'skill', 'blueprint'].includes(oType)) {
        await pushCollectedCategory('object-role', 'Roles', ['account', 'group']);
      }
      if (overBudget()) throw accessMapTimeout();

      await pushCollectedCategory('profile-assignee', 'Access Profiles', ['access-profile']);
      if (['project', 'phase', 'task'].includes(oType)) {
        await pushCollectedCategory('minted-under', 'Warrants', ['warrant']);
      }
      if (overBudget()) throw accessMapTimeout();

      const sqlCats: Array<{ kind: MapEdgeKind; label: string; nodeKinds: MapNodeKind[] }> = [];
      if (oType === 'project') {
        sqlCats.push({ kind: 'contains', label: 'Phases & Tasks', nodeKinds: ['phase', 'task'] });
        sqlCats.push({ kind: 'report-of', label: 'Reports', nodeKinds: ['report'] });
        sqlCats.push({ kind: 'skill-attached', label: 'Skills', nodeKinds: ['skill'] });
      } else if (oType === 'phase') {
        sqlCats.push({ kind: 'contains', label: 'Project & Tasks', nodeKinds: ['project', 'task'] });
        sqlCats.push({ kind: 'inherits', label: 'Inherits', nodeKinds: ['project'] });
      } else if (oType === 'task') {
        sqlCats.push({ kind: 'contains', label: 'Project & Phase', nodeKinds: ['phase', 'project'] });
        sqlCats.push({ kind: 'report-of', label: 'Reports', nodeKinds: ['report'] });
      } else if (oType === 'report') {
        sqlCats.push({ kind: 'report-of', label: 'Project & Tasks', nodeKinds: ['project', 'task'] });
      } else if (oType === 'skill') {
        sqlCats.push({ kind: 'skill-attached', label: 'Projects', nodeKinds: ['project'] });
      }
      for (const sc of sqlCats) {
        const spec = this.objectCategoryArmSpecs(actor, oType, seed.nodeId, oid, sc.kind);
        if (!spec.hasAnyScope) continue;
        const cnt = await this.countTaggedSqlArms(spec.taggedArms, spec.params);
        pushCategory(sc.kind, sc.label, sc.nodeKinds, cnt.count, cnt.truncatedCount);
        for (const b of cnt.byBranch) {
          pushBranch(b.direction, sc.kind, b.peerKind, b.count, b.truncatedCount);
        }
        if (overBudget()) throw accessMapTimeout();
      }
      if (oType === 'task') {
        const inhSpec = this.objectCategoryArmSpecs(actor, 'task', seed.nodeId, oid, 'inherits');
        let inhCnt = 0;
        let inhTrunc = false;
        if (inhSpec.hasAnyScope) {
          const r = await this.countTaggedSqlArms(inhSpec.taggedArms, inhSpec.params);
          inhCnt += r.count;
          inhTrunc = r.truncatedCount;
          for (const b of r.byBranch) {
            pushBranch(b.direction, 'inherits', b.peerKind, b.count, b.truncatedCount);
          }
        }
        if (hasObjectPageReadScope(actor, 'task')) {
          const agents = await pool.query(
            `SELECT id::text AS id FROM principals
              WHERE kind = 'agent' AND status = 'active' AND legacy_identity = FALSE AND bound_task_id = $1::uuid`,
            [oid],
          );
          let agentInhCnt = 0;
          for (const a of agents.rows) {
            if ((await mayDiscloseMapAuthority(viewer, String(a.id))) && (await this.loadAdmittedNode(ctx, 'agent', String(a.id)))) {
              agentInhCnt += 1;
            }
          }
          inhCnt += agentInhCnt;
          pushBranch('in', 'inherits', 'agent', agentInhCnt);
        }
        if (inhSpec.hasAnyScope || hasObjectPageReadScope(actor, 'task')) {
          pushCategory('inherits', 'Inherits', ['project', 'phase', 'agent'], Math.min(inhCnt, ACCESS_MAP_CATEGORY_COUNT_CAP), inhTrunc);
        }
      }
      if (oType === 'tool') {
        await pushCollectedCategory('tool-audience', 'Tool Audience', ['class', 'account', 'group']);
      }
    } else if (seed.kind === 'class') {
      const cKey = seed.rawId as 'root' | 'admin' | 'authenticated';
      if (cKey === 'authenticated') {
        const areaCnt = Number((await pool.query(`SELECT COUNT(*)::int AS cnt FROM tool_area_audiences WHERE audience_mode = 'everyone'`)).rows[0]?.cnt ?? 0);
        const toolCnt = await countToolAudienceTools(
          `services se JOIN connector_tool_settings cts ON cts.service_id = se.id WHERE cts.audience_mode = 'everyone'`,
          [],
        );
        pushCategory('tool-audience', 'Tool Audience', toolCnt.hasScope ? ['tool-area', 'tool'] : ['tool-area'], Math.min(areaCnt + toolCnt.count, ACCESS_MAP_CATEGORY_COUNT_CAP), toolCnt.truncatedCount);
        pushBranch('out', 'tool-audience', 'tool-area', Math.min(areaCnt, ACCESS_MAP_CATEGORY_COUNT_CAP), areaCnt > ACCESS_MAP_CATEGORY_COUNT_CAP);
        if (toolCnt.hasScope) {
          pushBranch('out', 'tool-audience', 'tool', toolCnt.count, toolCnt.truncatedCount);
        }
      }
      const heldTypes = EXPLORER_OBJECT_TYPES.filter((t) => hasObjectPageReadScope(actor, t));
      if (heldTypes.length > 0) {
        const p: unknown[] = [];
        const taggedBwArms: Array<{ peerKind: MapNodeKind; direction: MapBranchDirection; sql: string }> = [];
        for (const t of heldTypes) {
          const adm = this.sqlAdmittedObjectArm(actor, t, 'cand', 'cand.id', p);
          if (!adm.possible) continue;
          const tbl = t === 'project' ? 'projects cand'
            : t === 'phase' ? 'phases cand'
            : t === 'task' ? 'tasks cand'
            : t === 'report' ? 'reports cand'
            : t === 'skill' ? 'skills cand'
            : t === 'blueprint' ? 'blueprints cand'
            : t === 'personality' ? 'personalities cand'
            : 'services cand';
          let bwSql = 'TRUE';
          if (cKey === 'authenticated') {
            const { from, resource } = authorizationRepository.sqlResource(t as GrantResourceType, { reportsProjectAccess: reportsProjectReadEnabled });
            const decision = authorizationService.sqlCondition(HOLDS_NOTHING_ACTOR, 'read', resource, p.length + 1, { reportsProjectAccess: reportsProjectReadEnabled });
            if (decision.sql === 'FALSE') continue;
            if (decision.sql !== 'TRUE') {
              p.push(...decision.params);
              bwSql = `cand.id IN (SELECT ${resource.id} FROM ${from} WHERE (${decision.sql}))`;
            }
          }
          taggedBwArms.push({
            peerKind: t,
            direction: 'out',
            sql: `SELECT ('${t}:' || cand.id::text)::text AS edge_id FROM ${tbl} WHERE ${adm.sql} AND ${bwSql}`,
          });
        }
        const bwCnt = await this.countTaggedSqlArms(taggedBwArms, p);
        pushCategory('board-wide', 'Board-wide Access', [...heldTypes], bwCnt.count, bwCnt.truncatedCount);
        for (const b of bwCnt.byBranch) {
          pushBranch(b.direction, 'board-wide', b.peerKind, b.count, b.truncatedCount);
        }
      }
    } else if (seed.kind === 'grant') {
      await pushCollectedCategory('holds-grant', 'Grants', ['account', 'connector', 'agent', 'group', ...EXPLORER_OBJECT_TYPES]);
    } else if (seed.kind === 'warrant') {
      await pushCollectedCategory('minted-under', 'Warrants', ['account', 'connector', 'agent', 'project', 'phase', 'task']);
    } else if (seed.kind === 'access-profile') {
      await pushCollectedCategory('profile-assignee', 'Access Profiles', ['account', 'connector', 'agent', 'group', ...EXPLORER_OBJECT_TYPES]);
    } else if (seed.kind === 'directory-group-ref' || seed.kind === 'identity-provider') {
      await pushCollectedCategory('linked-to', 'Directory Links', ['group', 'directory-group-ref', 'identity-provider']);
    } else if (seed.kind === 'knowledge-source' || seed.kind === 'knowledge-compartment') {
      await pushCollectedCategory('knowledge-attached', 'Knowledge', ['knowledge-source', 'knowledge-compartment', 'group', 'account']);
    } else if (seed.kind === 'tool-area') {
      await pushCollectedCategory('tool-audience', 'Tool Audience', ['class', 'account', 'group']);
    }

    const projection: 'root' | 'self' | 'directory' = isRootLoginSession(viewer)
      ? 'root'
      : ((seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent')
          && (await mayDiscloseMapAuthority(viewer, seed.rawId)))
        ? 'self'
        : 'directory';

    const out = {
      node: seedNode,
      categories,
      branches,
      projection,
      evaluatedAt: new Date().toISOString(),
      semantics: ACCESS_MAP_SEMANTICS,
    };
    if (cacheKey) this.responseCache.set(cacheKey, out);
    return out;
  }

  async neighbours(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    options: NeighboursOptions = {},
  ): Promise<{
    node: MapNodeDTO;
    nodes: MapNodeDTO[];
    edges: MapEdgeDTO[];
    nextCursor: string | null;
    projection: 'root' | 'self' | 'directory';
    evaluatedAt: string;
    semantics: string;
  }> {
    rejectUnknownParams(rawQuery, ['node', 'edges', 'direction', 'targetKind', 'cursor', 'limit', 'activeOnly']);
    if (rawQuery.activeOnly !== undefined && rawQuery.activeOnly !== 'true' && rawQuery.activeOnly !== true) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'activeOnly must be true (inactive rows are deferred)');
    }
    const seed = parseNodeId(rawQuery.node);
    const edgeFilter = parseEdgesFilter(rawQuery.edges);
    const directionFilter = parseDirectionFilter(rawQuery.direction);
    const targetKindFilter = parseTargetKindFilter(rawQuery.targetKind);
    const maxLimit = edgeFilter && edgeFilter.size === 1 ? ACCESS_MAP_CATEGORY_LIMIT : ACCESS_MAP_PAGE_LIMIT;
    const limit = parseLimit(rawQuery.limit, maxLimit, ACCESS_MAP_PAGE_LIMIT);
    const afterKey = decodeCursor(rawQuery.cursor);
    const startedAt = Date.now();
    // R4: all-or-nothing budget (no soft-budget partial page cut).
    const hardDeadline = startedAt + (options.hardBudgetMs ?? options.budgetMs ?? ACCESS_MAP_HARD_TIME_BUDGET_MS);
    const overBudget = (): boolean => Date.now() > hardDeadline;

    const epoch = options.bypassCache ? null : await this.readAuthorityEpoch();
    const edgePart = edgeFilter ? [...edgeFilter].sort().join(',') : '*';
    const cacheKey = epoch !== null
      ? buildAccessMapCacheKey({
        endpoint: 'neighbours',
        epoch,
        viewer: ctx.viewer,
        flags: this.cacheFlagsDigest(),
        seedNodeId: seed.nodeId,
        seedKind: seed.kind,
        queryPart: `${edgePart}|d=${directionFilter ?? '*'}|t=${targetKindFilter ?? '*'}|${afterKey ?? ''}|${limit}`,
      })
      : null;
    if (cacheKey) {
      const cached = this.responseCache.get(cacheKey);
      if (cached) {
        if (await this.confirmCachedNeighboursHit(ctx, seed, cached, overBudget)) {
          return cached;
        }
        this.responseCache.delete(cacheKey);
      }
    }

    const seedNode = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
    if (!seedNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }

    type Candidate = {
      edge: MapEdgeDTO;
      key: string;
      peer: MapNodeDTO | null;
      pending: { kind: MapNodeKind; rawId: string } | null;
      admitted: boolean;
      sqlAdmitted?: boolean;
    };
    const keyOf = (edge: MapEdgeDTO): string => `${edge.kind}|${edge.from}|${edge.to}|${edge.id}`;
    const candidates: Candidate[] = [];
    const want = (kind: MapEdgeKind): boolean => !edgeFilter || edgeFilter.has(kind);

    const matchesDirectionAndTarget = (edge: MapEdgeDTO, peerKind: MapNodeKind | null): boolean => {
      if (directionFilter === 'in' && edge.to !== seed.nodeId) return false;
      if (directionFilter === 'out' && edge.from !== seed.nodeId) return false;
      if (targetKindFilter) {
        const derived = deriveEdgeTargetKind(edge, seed.nodeId) ?? peerKind;
        if (derived !== targetKindFilter) return false;
      }
      return true;
    };

    const pushEdgeWithEndpoint = async (
      edge: MapEdgeDTO,
      peerKind: MapNodeKind,
      peerRawId: string,
      sqlAdmitted = false,
    ): Promise<void> => {
      if (!want(edge.kind)) return;
      if (!matchesDirectionAndTarget(edge, peerKind)) return;
      if (overBudget()) throw accessMapTimeout();
      candidates.push({
        edge,
        key: keyOf(edge),
        peer: null,
        pending: { kind: peerKind, rawId: peerRawId },
        admitted: false,
        sqlAdmitted,
      });
    };

    const pushStandaloneEdge = (edge: MapEdgeDTO, peer: MapNodeDTO | null = null): void => {
      if (!want(edge.kind)) return;
      if (!matchesDirectionAndTarget(edge, peer?.kind ?? null)) return;
      candidates.push({ edge, key: keyOf(edge), peer, pending: null, admitted: true });
    };

    await this.collectNeighbours(ctx, seed, seedNode, want, pushEdgeWithEndpoint, pushStandaloneEdge, {
      afterKey,
      windowLimit: limit + 1,
      direction: directionFilter,
      targetKind: targetKindFilter,
    });
    if (overBudget()) throw accessMapTimeout();

    candidates.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const remaining = afterKey ? candidates.filter((entry) => entry.key > afterKey) : candidates;

    // R4 + §4.1: confirm every returned row (up to limit + 1, look-ahead included) with authorizePoint.
    // A parity fault fails the whole answer uniformly (504 ACCESS_MAP_TIMEOUT) + raises an operator alert.
    const page: Candidate[] = [];
    const seenEdgeIds = new Set<string>();
    let hasMore = false;
    let examined = 0;
    walk: while (examined < remaining.length) {
      if (overBudget()) throw accessMapTimeout();
      const chunk = remaining.slice(examined, examined + ACCESS_MAP_ADMISSION_CHUNK);
      await Promise.all(chunk.map(async (entry) => {
        if (!entry.pending) return;
        if (entry.sqlAdmitted && isExplorerObjectKind(entry.pending.kind)) {
          entry.peer = await this.confirmAndLoadSqlAdmittedObject(ctx, entry.pending.kind, entry.pending.rawId);
          entry.admitted = true;
          return;
        }
        entry.peer = await this.loadAdmittedNode(ctx, entry.pending.kind, entry.pending.rawId);
        entry.admitted = entry.peer !== null;
      }));
      for (const entry of chunk) {
        if (entry.admitted && !seenEdgeIds.has(entry.edge.id)) {
          if (page.length >= limit) {
            hasMore = true;
            break walk;
          }
          seenEdgeIds.add(entry.edge.id);
          page.push(entry);
        }
        examined += 1;
      }
    }

    const last = page[page.length - 1];
    const nextCursor: string | null = hasMore && last ? encodeCursor(last.key) : null;

    const nodeMap = new Map<string, MapNodeDTO>();
    for (const item of page) {
      if (item.peer && item.peer.id !== seedNode.id) {
        nodeMap.set(item.peer.id, item.peer);
      }
    }

    const projection: 'root' | 'self' | 'directory' = isRootLoginSession(ctx.viewer)
      ? 'root'
      : ((seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent')
          && (await mayDiscloseMapAuthority(ctx.viewer, seed.rawId)))
        ? 'self'
        : 'directory';

    const out = {
      node: seedNode,
      nodes: [...nodeMap.values()],
      edges: page.map((item) => item.edge),
      nextCursor,
      projection,
      evaluatedAt: new Date().toISOString(),
      semantics: ACCESS_MAP_SEMANTICS,
    };
    if (cacheKey) this.responseCache.set(cacheKey, out);
    return out;
  }

  /**
   * GET /access-map/search — seed search by friendly name across the non-principal node kinds.
   * Each candidate goes through loadAdmittedNode (page-read scope, authorizePoint and every
   * concealment rule of the map), so a name the viewer cannot read is never returned.
   */
  async search(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    options: { hardBudgetMs?: number } = {},
  ): Promise<{ nodes: MapNodeDTO[]; truncated: boolean; semantics: string }> {
    rejectUnknownParams(rawQuery, ['q', 'kinds', 'limit']);
    const q = typeof rawQuery.q === 'string' ? rawQuery.q.trim() : '';
    if (q.length < 2 || q.length > 100) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'q must be 2 to 100 characters');
    }
    const limit = rawQuery.limit === undefined
      ? ACCESS_MAP_SEARCH_DEFAULT_LIMIT
      : parseLimit(rawQuery.limit, ACCESS_MAP_SEARCH_LIMIT);
    let kinds: readonly AccessMapSearchKind[] = ACCESS_MAP_SEARCH_KINDS;
    if (rawQuery.kinds !== undefined) {
      if (typeof rawQuery.kinds !== 'string' || rawQuery.kinds.trim() === '') {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'kinds must be a comma-separated list');
      }
      const wanted = rawQuery.kinds.split(',').map((k) => k.trim());
      for (const k of wanted) {
        if (!(ACCESS_MAP_SEARCH_KINDS as readonly string[]).includes(k)) {
          throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unknown search kind: ${k}`);
        }
      }
      kinds = ACCESS_MAP_SEARCH_KINDS.filter((k) => wanted.includes(k));
    }

    const needle = q.toLowerCase();
    const pattern = `%${escapeLikePattern(q)}%`;
    const hardDeadline = Date.now() + (options.hardBudgetMs ?? ACCESS_MAP_HARD_TIME_BUDGET_MS);
    const overBudget = (): boolean => Date.now() > hardDeadline;
    const nodes: MapNodeDTO[] = [];
    let truncated = false;

    for (const kind of kinds) {
      if (truncated) break;
      if (overBudget()) throw accessMapTimeout();
      let admittedForKind = 0;
      const kindFull = (): boolean => admittedForKind >= ACCESS_MAP_SEARCH_PER_KIND || nodes.length >= limit;
      // E1233 / V-56 / AM2-0: once a kind or request limit is full, keep admitting candidates
      // until an extra admitted row is seen (truncated = true) or the kind is exhausted (false).
      // Budget exhaustion throws 504 ACCESS_MAP_TIMEOUT instead of setting truncated.
      const examineCandidate = async (rawId: string): Promise<'added' | 'hidden' | 'truncated'> => {
        if (overBudget()) throw accessMapTimeout();
        const node = await this.loadAdmittedNode(ctx, kind, rawId);
        if (!node) return 'hidden';
        // Class nodes have fixed ids; they match on their label only.
        if (kind === 'class' && !node.label.toLowerCase().includes(needle) && !rawId.includes(needle)) return 'hidden';
        if (kindFull()) return 'truncated';
        nodes.push(node);
        admittedForKind += 1;
        return 'added';
      };

      if (kind === 'tool-area' || kind === 'class') {
        const fixedIds = kind === 'tool-area'
          ? TOOL_AREA_INFO.filter((info) => info.area.includes(needle) || info.title.toLowerCase().includes(needle)).map((info) => info.area)
          : ['root', 'admin', 'authenticated'];
        for (const rawId of fixedIds) {
          if ((await examineCandidate(rawId)) === 'truncated') {
            truncated = true;
            break;
          }
        }
        continue;
      }

      // Keyset batches over (sort_key, id); admission decides both what is shown and whether an
      // extra admitted row exists past the cap.
      const sql = SEARCH_CANDIDATE_SQL[kind]!;
      let after: { sortKey: string; id: string } | null = null;
      for (;;) {
        if (overBudget()) throw accessMapTimeout();
        const rows = (await pool.query(sql, [
          pattern,
          ACCESS_MAP_SEARCH_BATCH + 1,
          after ? after.sortKey : null,
          after ? after.id : null,
        ])).rows as Array<{ id: string; sort_key: string }>;
        const batch = rows.slice(0, ACCESS_MAP_SEARCH_BATCH);
        const moreAfterBatch = rows.length > ACCESS_MAP_SEARCH_BATCH;
        let stoppedEarly = false;
        for (const row of batch) {
          const outcome = await examineCandidate(String(row.id));
          after = { sortKey: String(row.sort_key), id: String(row.id) };
          if (outcome === 'truncated') {
            truncated = true;
            stoppedEarly = true;
            break;
          }
        }
        if (stoppedEarly || !moreAfterBatch) break;
      }
    }
    return { nodes, truncated, semantics: ACCESS_MAP_SEMANTICS };
  }

  private async collectNeighbours(
    ctx: MapViewerContext,
    seed: { kind: MapNodeKind; rawId: string; nodeId: string },
    seedNode: MapNodeDTO,
    want: (k: MapEdgeKind) => boolean,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted?: boolean) => Promise<void>,
    pushStandalone: (edge: MapEdgeDTO, peer?: MapNodeDTO | null) => void,
    pageHint: {
      afterKey: string | null;
      windowLimit: number;
      direction?: MapBranchDirection | null;
      targetKind?: MapNodeKind | null;
      pathMemo?: PathMemo;
      pathBulkFilter?: PathBulkFilter;
    } = { afterKey: null, windowLimit: ACCESS_MAP_CATEGORY_LIMIT + 1 },
  ): Promise<void> {
    const { viewer } = ctx;
    const wantDir = (d: MapBranchDirection): boolean => !pageHint.direction || pageHint.direction === d;
    const pathMemo = pageHint.pathMemo;
    const onlyBulk = Boolean(pageHint.pathBulkFilter?.onlyBulkArms);
    if (onlyBulk && !['account', 'connector', 'agent'].includes(seed.kind) && !isExplorerObjectKind(seed.kind)) {
      return;
    }

    // 1. Principal seeds: account | connector | agent
    if (seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent') {
      const pid = seed.rawId;
      if (onlyBulk) {
        if (want('owns') && wantDir('out')) {
          await this.collectOwnedObjects(viewer.actor, seed.nodeId, pid, pushWithEndpoint, pageHint);
        }
        return;
      }
      const [disclose, warrantVis] = await Promise.all([
        this.memoMayDisclose(viewer, pid, pathMemo),
        want('minted-under') && wantDir('out') ? this.memoWarrantHolderVisible(viewer, pid, pathMemo) : Promise.resolve(false),
      ]);
      const principalTasks: Array<Promise<void>> = [];

      if (want('parent')) {
        if (wantDir('out')) {
          principalTasks.push((async () => {
            const children = await principalService.listPrincipals(viewer.manage === true, undefined, { parentPrincipalId: pid });
            for (const child of children) {
              if (child.status !== 'active') continue;
              const childKind = principalKindToMapKind(child.kind);
              await pushWithEndpoint(
                { id: `parent:${seed.nodeId}->${childKind}:${child.id}`, kind: 'parent', from: seed.nodeId, to: `${childKind}:${child.id}`, attrs: {} },
                childKind,
                child.id,
              );
            }
          })());
        }
        const parentId = typeof seedNode.attrs.parentPrincipalId === 'string' ? seedNode.attrs.parentPrincipalId : null;
        if (parentId && wantDir('in')) {
          principalTasks.push((async () => {
            const parentRows = await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: [parentId] });
            if (parentRows[0] && parentRows[0].status === 'active') {
              const pKind = principalKindToMapKind(parentRows[0].kind);
              await pushWithEndpoint(
                { id: `parent:${pKind}:${parentId}->${seed.nodeId}`, kind: 'parent', from: `${pKind}:${parentId}`, to: seed.nodeId, attrs: {} },
                pKind,
                parentId,
              );
            }
          })());
        }
      }

      if (want('holds-grant') && wantDir('out') && disclose) {
        principalTasks.push((async () => {
          const grants = await pool.query(
            `SELECT id::text AS id, resource_type, resource_id::text AS resource_id, verb
               FROM grants
              WHERE grantee_type = 'principal' AND grantee_id = $1::uuid
                AND (expires_at IS NULL OR expires_at > NOW())`,
            [pid],
          );
          for (const g of grants.rows) {
            await pushWithEndpoint(
              {
                id: `holds-grant:${seed.nodeId}->grant:${g.id}`,
                kind: 'holds-grant',
                from: seed.nodeId,
                to: `grant:${g.id}`,
                attrs: { resourceType: g.resource_type, resourceId: g.resource_id ?? null, verb: g.verb },
              },
              'grant',
              String(g.id),
            );
          }
        })());
      }

      if (want('minted-under') && wantDir('out') && warrantVis) {
        if (seed.kind === 'agent' && typeof seedNode.attrs.mintedUnderWarrantId === 'string') {
          const wid = seedNode.attrs.mintedUnderWarrantId;
          principalTasks.push(pushWithEndpoint(
            { id: `minted-under:${seed.nodeId}->warrant:${wid}`, kind: 'minted-under', from: seed.nodeId, to: `warrant:${wid}`, attrs: {} },
            'warrant',
            wid,
          ));
        }
        principalTasks.push((async () => {
          const heldWarrants = await pool.query(
            `SELECT id::text AS id FROM warrants
              WHERE holder_principal_id = $1::uuid AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW())`,
            [pid],
          );
          for (const w of heldWarrants.rows) {
            await pushWithEndpoint(
              { id: `minted-under:${seed.nodeId}->warrant:${w.id}`, kind: 'minted-under', from: seed.nodeId, to: `warrant:${w.id}`, attrs: { role: 'holder' } },
              'warrant',
              String(w.id),
            );
          }
        })());
      }

      if (seed.kind === 'account') {
        if (want('member-of') && wantDir('out')) {
          principalTasks.push((async () => {
            const mems = await pool.query(
              `SELECT gm.group_id::text AS group_id, gm.source
                 FROM group_members gm
                 JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                WHERE gm.account_principal_id = $1::uuid`,
              [pid],
            );
            for (const m of mems.rows) {
              await pushWithEndpoint(
                { id: `member-of:${seed.nodeId}->group:${m.group_id}`, kind: 'member-of', from: seed.nodeId, to: `group:${m.group_id}`, attrs: { source: m.source } },
                'group',
                String(m.group_id),
              );
            }
          })());
        }
        if (want('steward-of') && wantDir('out')) {
          principalTasks.push((async () => {
            const stews = await pool.query(
              `SELECT s.group_id::text AS group_id, s.role
                 FROM (${liveStewardRows({ group: null, account: '$1::uuid', roles: "ARRAY['owner', 'manager']::text[]" })}) s
                 JOIN principals gp ON gp.id = s.group_id AND gp.kind = 'group' AND gp.status = 'active'`,
              [pid],
            );
            for (const s of stews.rows) {
              await pushWithEndpoint(
                { id: `steward-of:${seed.nodeId}->group:${s.group_id}`, kind: 'steward-of', from: seed.nodeId, to: `group:${s.group_id}`, attrs: { role: s.role } },
                'group',
                String(s.group_id),
              );
            }
          })());
        }
        if (want('home-group') && wantDir('out')) {
          principalTasks.push((async () => {
            const hg = await pool.query(
              `SELECT ahg.group_id::text AS home_group_id
                 FROM account_home_groups ahg
                 JOIN principals gp ON gp.id = ahg.group_id AND gp.kind = 'group' AND gp.status = 'active'
                WHERE ahg.account_principal_id = $1::uuid`,
              [pid],
            );
            if (hg.rows[0]?.home_group_id) {
              const gid = String(hg.rows[0].home_group_id);
              await pushWithEndpoint(
                { id: `home-group:${seed.nodeId}->group:${gid}`, kind: 'home-group', from: seed.nodeId, to: `group:${gid}`, attrs: {} },
                'group',
                gid,
              );
            }
          })());
        }
        if (want('owns') && wantDir('out')) {
          principalTasks.push(this.collectOwnedObjects(viewer.actor, seed.nodeId, pid, pushWithEndpoint, pageHint));
        }
        if (want('tool-audience') && wantDir('out') && disclose) {
          principalTasks.push(this.collectToolAudienceForAccount(viewer.actor, seed.nodeId, pid, pushWithEndpoint, pageHint));
        }
        if (want('object-role') && wantDir('out') && disclose) {
          const roleSpec = this.subjectObjectRoleArmSpecs(
            viewer.actor,
            'account',
            seed.nodeId,
            pid,
            disclose,
            pageHint.targetKind ?? null,
            pageHint.direction ?? null,
          );
          if (roleSpec.arms.length > 0) {
            principalTasks.push((async () => {
              const roleRows = await this.pageSqlEdgeUnion(roleSpec.arms, roleSpec.params, pageHint.afterKey, pageHint.windowLimit);
              for (const row of roleRows) {
                await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
              }
            })());
          }
        }
        if (want('knowledge-attached') && wantDir('out')) {
          principalTasks.push((async () => {
            // Group knowledge writers where viewer is root session or active member/live steward of that Group
            const gkw = await pool.query(
              `SELECT gkw.group_id::text AS group_id, gkw.granted_by::text AS granted_by, gkw.reason
                 FROM group_knowledge_writers gkw
                 JOIN principals gp ON gp.id = gkw.group_id AND gp.kind = 'group' AND gp.status = 'active'
                WHERE gkw.account_id = $1::uuid AND (gkw.expires_at IS NULL OR gkw.expires_at > NOW())`,
              [pid],
            );
            for (const row of gkw.rows) {
              const access = await this.memoGroupKnowledgeWriters(ctx, String(row.group_id), pathMemo);
              if (!access.admitted) continue;
              await pushWithEndpoint(
                {
                  id: `knowledge-attached:group-writer:${seed.nodeId}->group:${row.group_id}`,
                  kind: 'knowledge-attached',
                  from: seed.nodeId,
                  to: `group:${row.group_id}`,
                  attrs: {
                    edgeRole: 'knowledge-writer',
                    ...(access.showProvenance ? { grantedBy: row.granted_by ?? null, reason: row.reason } : {}),
                  },
                },
                'group',
                String(row.group_id),
              );
            }
          })());
        }
      }

      if (wantDir('out')) {
        if (seed.kind === 'agent' && want('inherits') && typeof seedNode.attrs.boundTaskId === 'string') {
          const boundTaskId = seedNode.attrs.boundTaskId;
          if (hasObjectPageReadScope(viewer.actor, 'task')) {
            principalTasks.push(pushWithEndpoint(
              { id: `inherits:${seed.nodeId}->task:${boundTaskId}`, kind: 'inherits', from: seed.nodeId, to: `task:${boundTaskId}`, attrs: { role: 'bound-task-context' }, bases: ['bound-task-context'] },
              'task',
              boundTaskId,
            ));
          }
        }
      }

      if (want('profile-assignee') && wantDir('out') && disclose) {
        principalTasks.push((async () => {
          const assigns = await pool.query(
            `SELECT apa.id::text AS assignment_id, ap.id::text AS profile_id
               FROM access_profile_assignments apa
               JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
              WHERE apa.assignee_type = 'principal' AND apa.assignee_id = $1::uuid`,
            [pid],
          );
          for (const a of assigns.rows) {
            await pushWithEndpoint(
              { id: `profile-assignee:${seed.nodeId}->access-profile:${a.profile_id}`, kind: 'profile-assignee', from: seed.nodeId, to: `access-profile:${a.profile_id}`, attrs: { assignmentId: a.assignment_id } },
              'access-profile',
              String(a.profile_id),
            );
          }
        })());
      }
      await Promise.all(principalTasks);
      return;
    }

    // 2. Group seed
    if (seed.kind === 'group') {
      const gid = seed.rawId;
      const [canAuth, canRoleProf, canArea] = await Promise.all([
        this.memoGroupAuthority(viewer, gid, pathMemo),
        this.memoGroupRoleProfile(viewer, gid, pathMemo),
        want('tool-audience') && wantDir('out') ? this.memoGroupToolArea(viewer, gid, pathMemo) : Promise.resolve(false),
      ]);
      const canMemberAuth = canAuth || canRoleProf;
      const groupTasks: Array<Promise<void>> = [];

      if (want('member-of') && wantDir('in')) {
        groupTasks.push((async () => {
          const members = await pool.query(
            `SELECT gm.account_principal_id::text AS account_id, gm.source
               FROM group_members gm
               JOIN principals p ON p.id = gm.account_principal_id AND p.status = 'active'
              WHERE gm.group_id = $1::uuid`,
            [gid],
          );
          const ids = members.rows.map((r) => String(r.account_id));
          if (ids.length > 0) {
            const visiblePrincipals = await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: ids });
            const visibleSet = new Set(visiblePrincipals.map((p) => p.id));
            for (const m of members.rows) {
              if (!visibleSet.has(String(m.account_id))) continue;
              await pushWithEndpoint(
                { id: `member-of:account:${m.account_id}->${seed.nodeId}`, kind: 'member-of', from: `account:${m.account_id}`, to: seed.nodeId, attrs: { source: m.source } },
                'account',
                String(m.account_id),
              );
            }
          }
        })());
      }

      if (want('steward-of') && wantDir('in')) {
        groupTasks.push((async () => {
          const stews = await pool.query(
            `SELECT gm.account_principal_id::text AS account_id, sr.role
               FROM group_members gm
               JOIN principals p ON p.id = gm.account_principal_id AND p.status = 'active'
               JOIN LATERAL (${liveStewardRows({ group: '$1::uuid', account: 'p.id', roles: "ARRAY['owner', 'manager']::text[]" })}) sr ON TRUE
              WHERE gm.group_id = $1::uuid`,
            [gid],
          );
          const ids = stews.rows.map((r) => String(r.account_id));
          if (ids.length > 0) {
            const visibleSet = new Set((await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: ids })).map((p) => p.id));
            for (const s of stews.rows) {
              if (!visibleSet.has(String(s.account_id))) continue;
              await pushWithEndpoint(
                { id: `steward-of:account:${s.account_id}->${seed.nodeId}`, kind: 'steward-of', from: `account:${s.account_id}`, to: seed.nodeId, attrs: { role: s.role } },
                'account',
                String(s.account_id),
              );
            }
          }
        })());
      }

      if (want('owns') && wantDir('out')) {
        groupTasks.push(this.collectOwnedObjects(viewer.actor, seed.nodeId, gid, pushWithEndpoint, pageHint));
      }
      if (want('tool-audience') && wantDir('out') && (canAuth || canArea)) {
        groupTasks.push(this.collectToolAudienceForGroup(ctx, seed.nodeId, gid, pushWithEndpoint, pageHint, canArea, canAuth));
      }

      if (want('holds-grant') && wantDir('out') && canMemberAuth) {
        groupTasks.push((async () => {
          const grants = await pool.query(
            `SELECT id::text AS id, resource_type, resource_id::text AS resource_id, verb
               FROM grants
              WHERE grantee_type = 'group' AND grantee_id = $1::uuid
                AND (expires_at IS NULL OR expires_at > NOW())`,
            [gid],
          );
          for (const g of grants.rows) {
            await pushWithEndpoint(
              { id: `holds-grant:${seed.nodeId}->grant:${g.id}`, kind: 'holds-grant', from: seed.nodeId, to: `grant:${g.id}`, attrs: { resourceType: g.resource_type, resourceId: g.resource_id ?? null, verb: g.verb } },
              'grant',
              String(g.id),
            );
          }
        })());
      }

      if (want('object-role') && wantDir('out') && canMemberAuth) {
        const roleSpec = this.subjectObjectRoleArmSpecs(
          viewer.actor,
          'group',
          seed.nodeId,
          gid,
          canMemberAuth,
          pageHint.targetKind ?? null,
          pageHint.direction ?? null,
        );
        if (roleSpec.arms.length > 0) {
          groupTasks.push((async () => {
            const roleRows = await this.pageSqlEdgeUnion(roleSpec.arms, roleSpec.params, pageHint.afterKey, pageHint.windowLimit);
            for (const row of roleRows) {
              await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
            }
          })());
        }
      }

      if (want('profile-assignee') && wantDir('out') && canMemberAuth) {
        groupTasks.push((async () => {
          const assigns = await pool.query(
            `SELECT apa.id::text AS assignment_id, ap.id::text AS profile_id
               FROM access_profile_assignments apa
               JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
              WHERE apa.assignee_type = 'group' AND apa.assignee_id = $1::uuid`,
            [gid],
          );
          for (const a of assigns.rows) {
            if (!canAuth && !(await this.profileVisibleViaMemberRules(ctx, String(a.profile_id)))) continue;
            await pushWithEndpoint(
              { id: `profile-assignee:${seed.nodeId}->access-profile:${a.profile_id}`, kind: 'profile-assignee', from: seed.nodeId, to: `access-profile:${a.profile_id}`, attrs: { assignmentId: a.assignment_id } },
              'access-profile',
              String(a.profile_id),
            );
          }
        })());
      }

      if (want('linked-to') && wantDir('out')) {
        groupTasks.push((async () => {
          // Mirror directory-group-references rule strictly through DirectoryCarriageService
          const refs = await directoryCarriageService.listReferences(this.projectionScopeOf(viewer));
          for (const ref of refs) {
            if (ref.boundGroupId?.toLowerCase() === gid) {
              await pushWithEndpoint(
                { id: `linked-to:${seed.nodeId}->directory-group-ref:${ref.id}`, kind: 'linked-to', from: seed.nodeId, to: `directory-group-ref:${ref.id}`, attrs: {} },
                'directory-group-ref',
                ref.id,
              );
            }
          }
          // identity-provider strictly isRootLoginSession ONLY
          if (isRootLoginSession(viewer) && typeof seedNode.attrs.identityProviderId === 'string') {
            const idpId = seedNode.attrs.identityProviderId;
            await pushWithEndpoint(
              { id: `linked-to:${seed.nodeId}->identity-provider:${idpId}`, kind: 'linked-to', from: seed.nodeId, to: `identity-provider:${idpId}`, attrs: { externalGroupRef: seedNode.attrs.externalGroupRef ?? null } },
              'identity-provider',
              idpId,
            );
          }
        })());
      }

      if (want('knowledge-attached')) {
        // group_knowledge_writers
        if (wantDir('in')) {
          groupTasks.push((async () => {
            const kwAccess = await this.memoGroupKnowledgeWriters(ctx, gid, pathMemo);
            if (kwAccess.admitted) {
              const writers = await pool.query(
                `SELECT gkw.account_id::text AS account_id, gkw.granted_by::text AS granted_by, gkw.reason
                   FROM group_knowledge_writers gkw
                   JOIN group_members gm ON gm.group_id = gkw.group_id AND gm.account_principal_id = gkw.account_id
                   JOIN principals p ON p.id = gkw.account_id AND p.kind = 'human' AND p.status = 'active' AND p.parent_principal_id IS NULL
                  WHERE gkw.group_id = $1::uuid AND (gkw.expires_at IS NULL OR gkw.expires_at > NOW())`,
                [gid],
              );
              for (const w of writers.rows) {
                await pushWithEndpoint(
                  {
                    id: `knowledge-attached:group-writer:account:${w.account_id}->${seed.nodeId}`,
                    kind: 'knowledge-attached',
                    from: `account:${w.account_id}`,
                    to: seed.nodeId,
                    attrs: {
                      edgeRole: 'knowledge-writer',
                      ...(kwAccess.showProvenance ? { grantedBy: w.granted_by ?? null, reason: w.reason } : {}),
                    },
                  },
                  'account',
                  String(w.account_id),
                );
              }
            }
          })());
        }
        // knowledge_public_group_writers -> knowledge-source
        if (wantDir('out')) {
          groupTasks.push((async () => {
            const pubSources = await pool.query(
              `SELECT gw.source_id::text AS source_id, gw.added_by::text AS added_by, gw.approval_id::text AS approval_id, gw.reason
                 FROM knowledge_public_group_writers gw
                WHERE gw.group_id = $1::uuid AND (gw.expires_at IS NULL OR gw.expires_at > NOW())`,
              [gid],
            );
            for (const s of pubSources.rows) {
              const standing = await this.resolveKnowledgeSourceStanding(ctx, String(s.source_id));
              if (!standing) continue;
              await pushWithEndpoint(
                {
                  id: `knowledge-attached:public-group-writer:${seed.nodeId}->knowledge-source:${s.source_id}`,
                  kind: 'knowledge-attached',
                  from: seed.nodeId,
                  to: `knowledge-source:${s.source_id}`,
                  attrs: {
                    edgeRole: 'knowledge-writer',
                    ...(standing.tier === 'root' ? { addedBy: s.added_by ?? null, approvalId: s.approval_id ?? null, reason: s.reason } : {}),
                  },
                },
                'knowledge-source',
                String(s.source_id),
              );
            }
          })());
        }
      }
      await Promise.all(groupTasks);
      return;
    }

    // 3. Grant seed
    if (seed.kind === 'grant') {
      const gRes = await pool.query(
        `SELECT id::text AS id, grantee_type, grantee_id::text AS grantee_id, resource_type, resource_id::text AS resource_id, verb
           FROM grants WHERE id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
        [seed.rawId],
      );
      const g = gRes.rows[0];
      if (!g) return;
      if (want('holds-grant')) {
        if (wantDir('in')) {
          if (g.grantee_type === 'group') {
            await pushWithEndpoint(
              { id: `holds-grant:group:${g.grantee_id}->${seed.nodeId}`, kind: 'holds-grant', from: `group:${g.grantee_id}`, to: seed.nodeId, attrs: { verb: g.verb } },
              'group',
              String(g.grantee_id),
            );
          } else if (g.grantee_type === 'principal') {
            const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [g.grantee_id])).rows[0];
            if (pRow) {
              const pKind = principalKindToMapKind(String(pRow.kind));
              await pushWithEndpoint(
                { id: `holds-grant:${pKind}:${g.grantee_id}->${seed.nodeId}`, kind: 'holds-grant', from: `${pKind}:${g.grantee_id}`, to: seed.nodeId, attrs: { verb: g.verb } },
                pKind,
                String(g.grantee_id),
              );
            }
          }
        }
        if (wantDir('out') && g.resource_id && isExplorerObjectKind(String(g.resource_type) as MapNodeKind)) {
          const rType = String(g.resource_type) as ExplorerObjectType;
          await pushWithEndpoint(
            { id: `holds-grant:${seed.nodeId}->${rType}:${g.resource_id}`, kind: 'holds-grant', from: seed.nodeId, to: `${rType}:${g.resource_id}`, attrs: { verb: g.verb } },
            rType,
            String(g.resource_id),
          );
        }
      }
      return;
    }

    // 4. Warrant seed
    if (seed.kind === 'warrant') {
      const wRes = await pool.query(
        `SELECT id::text AS id, holder_principal_id::text AS holder_id FROM warrants WHERE id = $1::uuid AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
        [seed.rawId],
      );
      const w = wRes.rows[0];
      if (!w) return;
      if (want('minted-under')) {
        if (wantDir('in')) {
          const holderRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [w.holder_id])).rows[0];
          if (holderRow) {
            const hKind = principalKindToMapKind(String(holderRow.kind));
            await pushWithEndpoint(
              { id: `minted-under:${hKind}:${w.holder_id}->${seed.nodeId}`, kind: 'minted-under', from: `${hKind}:${w.holder_id}`, to: seed.nodeId, attrs: { role: 'holder' } },
              hKind,
              String(w.holder_id),
            );
          }
          const agents = await pool.query(
            `SELECT id::text AS id FROM principals WHERE minted_under_warrant_id = $1::uuid AND status = 'active'`,
            [seed.rawId],
          );
          for (const a of agents.rows) {
            await pushWithEndpoint(
              { id: `minted-under:agent:${a.id}->${seed.nodeId}`, kind: 'minted-under', from: `agent:${a.id}`, to: seed.nodeId, attrs: { role: 'minted' } },
              'agent',
              String(a.id),
            );
          }
        }
        if (wantDir('out')) {
          const anchors = await pool.query(
            `SELECT anchor_type, anchor_id::text AS anchor_id FROM warrant_anchors WHERE warrant_id = $1::uuid`,
            [seed.rawId],
          );
          for (const anc of anchors.rows) {
            const aType = String(anc.anchor_type) as ExplorerObjectType;
            await pushWithEndpoint(
              { id: `minted-under:${seed.nodeId}->${aType}:${anc.anchor_id}`, kind: 'minted-under', from: seed.nodeId, to: `${aType}:${anc.anchor_id}`, attrs: { role: 'anchor' } },
              aType,
              String(anc.anchor_id),
            );
          }
        }
      }
      return;
    }

    // 5. Access-Profile seed
    if (seed.kind === 'access-profile') {
      if (want('profile-assignee')) {
        if (wantDir('in')) {
          const assigns = await pool.query(
            `SELECT apa.id::text AS assignment_id, apa.assignee_type, apa.assignee_id::text AS assignee_id
               FROM access_profile_assignments apa WHERE apa.profile_id = $1::uuid`,
            [seed.rawId],
          );
          for (const a of assigns.rows) {
            if (a.assignee_type === 'group') {
              const editOk = await this.canSeeGroupAuthority(viewer, String(a.assignee_id));
              const memOk = editOk || ((await this.canSeeGroupGrantRoleProfile(viewer, String(a.assignee_id))) && (await this.profileVisibleViaMemberRules(ctx, seed.rawId)));
              if (!memOk) continue;
              await pushWithEndpoint(
                { id: `profile-assignee:group:${a.assignee_id}->${seed.nodeId}`, kind: 'profile-assignee', from: `group:${a.assignee_id}`, to: seed.nodeId, attrs: { assignmentId: a.assignment_id } },
                'group',
                String(a.assignee_id),
              );
            } else {
              if (!(await mayDiscloseMapAuthority(viewer, String(a.assignee_id)))) continue;
              const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [a.assignee_id])).rows[0];
              if (!pRow) continue;
              const pKind = principalKindToMapKind(String(pRow.kind));
              await pushWithEndpoint(
                { id: `profile-assignee:${pKind}:${a.assignee_id}->${seed.nodeId}`, kind: 'profile-assignee', from: `${pKind}:${a.assignee_id}`, to: seed.nodeId, attrs: { assignmentId: a.assignment_id } },
                pKind,
                String(a.assignee_id),
              );
            }
          }
        }
        if (wantDir('out')) {
          const rules = await pool.query(
            `SELECT apr.resource_type, apr.selector_form, apr.selector_ids, apr.verbs
               FROM access_profiles ap
               JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
              WHERE ap.id = $1::uuid AND ap.published_version_id IS NOT NULL`,
            [seed.rawId],
          );
          for (const rule of rules.rows) {
            const rType = String(rule.resource_type);
            const ids: string[] = Array.isArray(rule.selector_ids) ? rule.selector_ids.map(String) : [];
            if (rule.selector_form === 'exact' && isExplorerObjectKind(rType as MapNodeKind)) {
              for (const tid of ids) {
                await pushWithEndpoint(
                  { id: `profile-assignee:${seed.nodeId}->${rType}:${tid}`, kind: 'profile-assignee', from: seed.nodeId, to: `${rType}:${tid}`, attrs: { selectorForm: 'exact', verbs: rule.verbs } },
                  rType as ExplorerObjectType,
                  tid,
                );
              }
            } else if (rule.selector_form === 'all-in-project') {
              if (isExplorerObjectKind(rType as MapNodeKind) && !hasObjectPageReadScope(viewer.actor, rType as ExplorerObjectType)) {
                continue;
              }
              for (const pid of ids) {
                await pushWithEndpoint(
                  { id: `profile-assignee:${seed.nodeId}->project:${pid}`, kind: 'profile-assignee', from: seed.nodeId, to: `project:${pid}`, attrs: { selectorForm: 'all-in-project', targetResourceType: rType, verbs: rule.verbs } },
                  'project',
                  pid,
                );
              }
            }
          }
        }
      }
      return;
    }

    // 6. directory-group-ref seed
    if (seed.kind === 'directory-group-ref') {
      if (want('linked-to')) {
        if (wantDir('in') && typeof seedNode.attrs.boundGroupId === 'string') {
          const gid = seedNode.attrs.boundGroupId;
          await pushWithEndpoint(
            { id: `linked-to:group:${gid}->${seed.nodeId}`, kind: 'linked-to', from: `group:${gid}`, to: seed.nodeId, attrs: {} },
            'group',
            gid,
          );
        }
        if (wantDir('out') && isRootLoginSession(viewer) && typeof seedNode.attrs.identityProviderId === 'string') {
          const idpId = seedNode.attrs.identityProviderId;
          await pushWithEndpoint(
            { id: `linked-to:${seed.nodeId}->identity-provider:${idpId}`, kind: 'linked-to', from: seed.nodeId, to: `identity-provider:${idpId}`, attrs: {} },
            'identity-provider',
            idpId,
          );
        }
      }
      return;
    }

    // 7. identity-provider seed (isRootLoginSession ONLY)
    if (seed.kind === 'identity-provider') {
      if (!isRootLoginSession(viewer)) return;
      if (want('linked-to') && wantDir('in')) {
        const refs = await directoryCarriageService.listReferences(this.projectionScopeOf(viewer));
        for (const ref of refs) {
          if (ref.identityProviderId.toLowerCase() === seed.rawId) {
            await pushWithEndpoint(
              { id: `linked-to:directory-group-ref:${ref.id}->${seed.nodeId}`, kind: 'linked-to', from: `directory-group-ref:${ref.id}`, to: seed.nodeId, attrs: {} },
              'directory-group-ref',
              ref.id,
            );
          }
        }
        const boundGroups = await pool.query(
          `SELECT g.id::text AS id, g.external_group_ref FROM groups g JOIN principals gp ON gp.id = g.id AND gp.status = 'active'
            WHERE g.identity_provider_id = $1::uuid`,
          [seed.rawId],
        );
        for (const bg of boundGroups.rows) {
          await pushWithEndpoint(
            { id: `linked-to:group:${bg.id}->${seed.nodeId}`, kind: 'linked-to', from: `group:${bg.id}`, to: seed.nodeId, attrs: { externalGroupRef: bg.external_group_ref ?? null } },
            'group',
            String(bg.id),
          );
        }
      }
      return;
    }

    // 8. knowledge-source seed
    if (seed.kind === 'knowledge-source') {
      const standing = await this.resolveKnowledgeSourceStanding(ctx, seed.rawId);
      if (!standing) return;
      if (want('knowledge-attached')) {
        if (wantDir('out')) {
          const compSql = standing.tier === 'root'
            ? `SELECT DISTINCT kcg.project_id::text AS project_id FROM knowledge_compartment_grants kcg WHERE kcg.source_id = $1::uuid AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW())`
            : `SELECT DISTINCT kcg.project_id::text AS project_id FROM knowledge_compartment_grants kcg WHERE kcg.source_id = $1::uuid AND kcg.project_id = ANY($2::uuid[]) AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW())`;
          const compParams = standing.tier === 'root' ? [seed.rawId] : [seed.rawId, standing.ownedProjectIds];
          const comps = await pool.query(compSql, compParams);
          for (const c of comps.rows) {
            await pushWithEndpoint(
              { id: `knowledge-attached:${seed.nodeId}->knowledge-compartment:${c.project_id}`, kind: 'knowledge-attached', from: seed.nodeId, to: `knowledge-compartment:${c.project_id}`, attrs: { edgeRole: 'compartment' } },
              'knowledge-compartment',
              String(c.project_id),
            );
          }
        }
        // Public group writers & shared writers (provenance restricted to root login session)
        if (wantDir('in')) {
          const groupWriters = await pool.query(
            `SELECT gw.group_id::text AS group_id, gw.added_by::text AS added_by, gw.approval_id::text AS approval_id, gw.reason
               FROM knowledge_public_group_writers gw
              WHERE gw.source_id = $1::uuid AND (gw.expires_at IS NULL OR gw.expires_at > NOW())`,
            [seed.rawId],
          );
          for (const gw of groupWriters.rows) {
            await pushWithEndpoint(
              {
                id: `knowledge-attached:public-group-writer:group:${gw.group_id}->${seed.nodeId}`,
                kind: 'knowledge-attached',
                from: `group:${gw.group_id}`,
                to: seed.nodeId,
                attrs: {
                  edgeRole: 'knowledge-writer',
                  ...(standing.tier === 'root' ? { addedBy: gw.added_by ?? null, approvalId: gw.approval_id ?? null, reason: gw.reason } : {}),
                },
              },
              'group',
              String(gw.group_id),
            );
          }
          const sharedWriters = await pool.query(
            `SELECT w.account_id::text AS account_id, w.added_by::text AS added_by, w.approval_id::text AS approval_id, w.reason
               FROM knowledge_shared_writers w
              WHERE w.source_id = $1::uuid AND (w.expires_at IS NULL OR w.expires_at > NOW())`,
            [seed.rawId],
          );
          for (const sw of sharedWriters.rows) {
            await pushWithEndpoint(
              {
                id: `knowledge-attached:shared-writer:account:${sw.account_id}->${seed.nodeId}`,
                kind: 'knowledge-attached',
                from: `account:${sw.account_id}`,
                to: seed.nodeId,
                attrs: {
                  edgeRole: 'knowledge-writer',
                  ...(standing.tier === 'root' ? { addedBy: sw.added_by ?? null, approvalId: sw.approval_id ?? null, reason: sw.reason } : {}),
                },
              },
              'account',
              String(sw.account_id),
            );
          }
        }
      }
      return;
    }

    // 9. knowledge-compartment seed (Condition 5: label-only subjects for owner)
    if (seed.kind === 'knowledge-compartment') {
      const rootSession = isRootLoginSession(viewer);
      const pid = seed.rawId;
      if (want('knowledge-attached')) {
        const grants = await pool.query(
          `SELECT kcg.id::text AS id, kcg.source_id::text AS source_id, kcg.subject_type, kcg.subject_id::text AS subject_id,
                  kcg.operation, kcg.added_by, kcg.approval_id::text AS approval_id,
                  p.display_name AS user_display_name, p.handle AS user_handle, g.name AS group_name
             FROM knowledge_compartment_grants kcg
             LEFT JOIN principals p ON kcg.subject_type = 'user' AND p.id = kcg.subject_id
             LEFT JOIN groups g ON kcg.subject_type = 'group' AND g.id = kcg.subject_id
            WHERE kcg.project_id = $1::uuid AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW())`,
          [pid],
        );
        const seenSources = new Set<string>();
        for (const row of grants.rows) {
          const sid = String(row.source_id);
          if (wantDir('in') && !seenSources.has(sid)) {
            seenSources.add(sid);
            await pushWithEndpoint(
              { id: `knowledge-attached:knowledge-source:${sid}->${seed.nodeId}`, kind: 'knowledge-attached', from: `knowledge-source:${sid}`, to: seed.nodeId, attrs: { edgeRole: 'compartment' } },
              'knowledge-source',
              sid,
            );
          }
          if (!wantDir('out')) continue;
          const op: 'read' | 'write' = row.operation === 'write' ? 'write' : 'read';
          if (rootSession) {
            const subKind: MapNodeKind = row.subject_type === 'group' ? 'group' : 'account';
            await pushWithEndpoint(
              {
                id: `knowledge-attached:${seed.nodeId}->${subKind}:${row.subject_id}:${op}`,
                kind: 'knowledge-attached',
                from: seed.nodeId,
                to: `${subKind}:${row.subject_id}`,
                attrs: { edgeRole: 'compartment-grant', operation: op, navigable: true, addedBy: row.added_by, approvalId: row.approval_id ?? null },
              },
              subKind,
              String(row.subject_id),
            );
          } else {
            // Condition 5: non-navigable label-only entry — ZERO principalId, groupId, handle, email, addedBy, approvalId, personalConsents
            const subjectKindLabel: 'Account' | 'Group' = row.subject_type === 'group' ? 'Group' : 'Account';
            const label = row.subject_type === 'group'
              ? String(row.group_name ?? 'Group')
              : String(row.user_display_name ?? row.user_handle ?? 'Account');
            const labelOnly: LabelOnlySubjectDTO = {
              subjectKindLabel,
              label,
              operation: op,
              navigable: false,
            };
            pushStandalone({
              id: `knowledge-attached:${seed.nodeId}->label:${row.id}`,
              kind: 'knowledge-attached',
              from: seed.nodeId,
              to: `label:${row.id}`,
              attrs: {
                edgeRole: 'compartment-grant',
                navigable: false,
                subject: labelOnly,
              },
            });
          }
        }
      }
      return;
    }

    // 10. class:<root|admin|authenticated> seed (non-verdict batched board-wide §2.4)
    if (seed.kind === 'tool-area') {
      if (want('tool-audience') && wantDir('in')) {
        const area = seed.rawId as ToolArea;
        const audienceMode = seedNode.attrs.audienceMode === 'restricted' ? 'restricted' : 'everyone';
        if (audienceMode === 'everyone') {
          const classAuth = (await this.loadAdmittedNode(ctx, 'class', 'authenticated'))!;
          pushStandalone(
            {
              id: `tool-audience:class:authenticated->${seed.nodeId}`,
              kind: 'tool-audience',
              from: 'class:authenticated',
              to: seed.nodeId,
              attrs: { mode: 'everyone', note: 'Everyone on this board' },
            },
            classAuth,
          );
        } else {
          const mems = await pool.query(
            `SELECT subject_type, subject_id::text AS subject_id
               FROM tool_area_audience_members
              WHERE area = $1`,
            [area],
          );
          for (const m of mems.rows) {
            if (m.subject_type === 'group' && !(await this.canSeeGroupToolAreaAudience(viewer, String(m.subject_id)))) {
              continue;
            }
            const pKind = m.subject_type === 'group' ? 'group' : 'account';
            await pushWithEndpoint(
              {
                id: `tool-audience:${pKind}:${m.subject_id}->${seed.nodeId}`,
                kind: 'tool-audience',
                from: `${pKind}:${m.subject_id}`,
                to: seed.nodeId,
                attrs: { mode: 'area-member', note: 'Included in restricted area audience' },
              },
              pKind,
              String(m.subject_id),
            );
          }
        }
      }
      return;
    }

    if (seed.kind === 'class') {
      if (want('tool-audience') && seed.rawId === 'authenticated' && (!pageHint.direction || pageHint.direction === 'out')) {
        if (!pageHint.targetKind || pageHint.targetKind === 'tool-area') {
          const areasRes = await pool.query(`SELECT area FROM tool_area_audiences WHERE audience_mode = 'everyone'`);
          for (const a of areasRes.rows) {
            await pushWithEndpoint(
              {
                id: `tool-audience:${seed.nodeId}->tool-area:${a.area}`,
                kind: 'tool-audience',
                from: seed.nodeId,
                to: `tool-area:${a.area}`,
                attrs: { mode: 'everyone', note: 'Default area audience: Everyone' },
              },
              'tool-area',
              String(a.area),
            );
          }
        }
        if ((!pageHint.targetKind || pageHint.targetKind === 'tool') && hasObjectPageReadScope(viewer.actor, 'tool')) {
          const p: unknown[] = [seed.nodeId];
          const adm = this.sqlAdmittedObjectArm(viewer.actor, 'tool', 'se', 'se.id', p);
          if (adm.possible) {
            const toolArm = `SELECT ('tool-audience:' || $1::text || '->tool:' || se.id::text)::text AS edge_id,
                'tool-audience'::text AS edge_kind,
                $1::text AS edge_from,
                ('tool:' || se.id::text)::text AS edge_to,
                'tool'::text AS peer_kind,
                se.id::text AS peer_id,
                '{"mode":"everyone","note":"Shared with everyone on this board"}'::jsonb AS attrs,
                NULL::jsonb AS bases
               FROM services se
               JOIN connector_tool_settings cts ON cts.service_id = se.id
              WHERE cts.audience_mode = 'everyone' AND ${adm.sql}`;
            const rows = await this.pageSqlEdgeUnion([toolArm], p, pageHint.afterKey, pageHint.windowLimit);
            for (const row of rows) {
              await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
            }
          }
        }
      }
      if (want('board-wide') && (!pageHint.direction || pageHint.direction === 'out')) {
        const readableObjs = await this.collectSampleReadableObjectsForClass(
          ctx,
          seed.rawId as 'root' | 'admin' | 'authenticated',
          pageHint,
        );
        for (const obj of readableObjs) {
          pushStandalone(
            {
              id: `board-wide:${seed.nodeId}->${obj.id}`,
              kind: 'board-wide',
              from: seed.nodeId,
              to: obj.id,
              attrs: { classKey: seed.rawId },
              bases: [seed.rawId === 'authenticated' ? 'visibility' : seed.rawId === 'admin' ? 'administrator' : 'root'],
            },
            obj,
          );
        }
      }
      return;
    }

    // 11. Explorer object seeds: project | phase | task | report | skill | blueprint | personality | service
    if (isExplorerObjectKind(seed.kind)) {
      await this.collectObjectNeighbours(ctx, seed.kind, seed.rawId, seed.nodeId, want, pushWithEndpoint, pushStandalone, pageHint);
    }
  }

  private async collectOwnedObjects(
    actor: AuthorizationActor,
    ownerNodeId: string,
    ownerId: string,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted?: boolean) => Promise<void>,
    pageHint: {
      afterKey: string | null;
      windowLimit: number;
      direction?: MapBranchDirection | null;
      targetKind?: MapNodeKind | null;
      pathMemo?: PathMemo;
      pathBulkFilter?: PathBulkFilter;
    } = { afterKey: null, windowLimit: ACCESS_MAP_CATEGORY_LIMIT + 1 },
  ): Promise<void> {
    const isPrincipalSeed =
      ownerNodeId.startsWith('account:')
      || ownerNodeId.startsWith('connector:')
      || ownerNodeId.startsWith('agent:');
    const spec = this.ownedObjectArmSpecs(
      actor,
      ownerNodeId,
      ownerId,
      pageHint.targetKind ?? null,
      pageHint.direction ?? null,
      pageHint.pathBulkFilter,
      isPrincipalSeed,
    );
    if (spec.arms.length === 0) return;
    const rows = await this.pageSqlEdgeUnion(spec.arms, spec.params, pageHint.afterKey, pageHint.windowLimit);
    for (const row of rows) {
      await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
    }
  }


  private async collectToolAudienceForAccount(
    actor: AuthorizationActor,
    accountNodeId: string,
    accountId: string,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted?: boolean) => Promise<void>,
    pageHint: { afterKey: string | null; windowLimit: number; direction?: MapBranchDirection | null; targetKind?: MapNodeKind | null } = { afterKey: null, windowLimit: ACCESS_MAP_CATEGORY_LIMIT + 1 },
  ): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    if ((!pageHint.direction || pageHint.direction === 'out') && (!pageHint.targetKind || pageHint.targetKind === 'tool-area')) {
      tasks.push((async () => {
        const areaRes = await pool.query(
          `SELECT taa.area, taa.audience_mode
             FROM tool_area_audiences taa
            WHERE taa.audience_mode = 'everyone'
               OR EXISTS (
                 SELECT 1 FROM tool_area_audience_members m
                  WHERE m.area = taa.area
                    AND (
                      (m.subject_type = 'account' AND m.subject_id = $1::uuid)
                      OR (m.subject_type = 'group' AND EXISTS (
                        SELECT 1 FROM group_members gm
                          JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                         WHERE gm.group_id = m.subject_id AND gm.account_principal_id = $1::uuid
                      ))
                    )
               )`,
          [accountId],
        );
        for (const row of areaRes.rows) {
          const mode = row.audience_mode === 'restricted' ? 'area-member' : 'everyone';
          await pushWithEndpoint(
            {
              id: `tool-audience:${accountNodeId}->tool-area:${row.area}`,
              kind: 'tool-audience',
              from: accountNodeId,
              to: `tool-area:${row.area}`,
              attrs: { mode, note: mode === 'everyone' ? 'Default area audience: Everyone' : 'Included in restricted area audience' },
            },
            'tool-area',
            String(row.area),
          );
        }
      })());
    }

    if ((!pageHint.direction || pageHint.direction === 'out') && (!pageHint.targetKind || pageHint.targetKind === 'tool') && hasObjectPageReadScope(actor, 'tool')) {
      const params: unknown[] = [accountNodeId, accountId];
      const adm = this.sqlAdmittedObjectArm(actor, 'tool', 'se', 'se.id', params);
      if (adm.possible) {
        const isOwnerExpr = `(cts.owner_principal_id = $2::uuid OR (cts.owner_principal_id IS NOT NULL AND EXISTS (SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = cts.owner_principal_id AND gm.account_principal_id = $2::uuid)))`;
        const isShareExpr = `EXISTS (SELECT 1 FROM connector_tool_shares s WHERE s.service_id = se.id AND ((s.subject_type = 'account' AND s.subject_id = $2::uuid) OR (s.subject_type = 'group' AND EXISTS (SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = s.subject_id AND gm.account_principal_id = $2::uuid))))`;
        const toolArm = `SELECT ('tool-audience:' || $1::text || '->tool:' || se.id::text)::text AS edge_id,
            'tool-audience'::text AS edge_kind,
            $1::text AS edge_from,
            ('tool:' || se.id::text)::text AS edge_to,
            'tool'::text AS peer_kind,
            se.id::text AS peer_id,
            CASE
              WHEN COALESCE(cts.audience_mode, 'restricted') = 'everyone' THEN '{"mode":"everyone","note":"Shared with everyone"}'::jsonb
              WHEN ${isOwnerExpr} THEN '{"mode":"owner","note":"Tool owner"}'::jsonb
              ELSE '{"mode":"share","note":"Included in tool shares"}'::jsonb
            END AS attrs,
            NULL::jsonb AS bases
           FROM services se
           LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
          WHERE (COALESCE(cts.audience_mode, 'restricted') = 'everyone' OR ${isOwnerExpr} OR ${isShareExpr})
            AND ${adm.sql}`;
        tasks.push((async () => {
          const rows = await this.pageSqlEdgeUnion([toolArm], params, pageHint.afterKey, pageHint.windowLimit);
          for (const row of rows) {
            await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
          }
        })());
      }
    }
    await Promise.all(tasks);
  }

  private async collectToolAudienceForGroup(
    ctx: MapViewerContext,
    groupNodeId: string,
    groupId: string,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted?: boolean) => Promise<void>,
    pageHint: { afterKey: string | null; windowLimit: number; direction?: MapBranchDirection | null; targetKind?: MapNodeKind | null } = { afterKey: null, windowLimit: ACCESS_MAP_CATEGORY_LIMIT + 1 },
    canArea?: boolean,
    canAuth?: boolean,
  ): Promise<void> {
    const actor = ctx.viewer.actor;
    const [allowArea, allowTools] = await Promise.all([
      canArea !== undefined ? Promise.resolve(canArea) : this.canSeeGroupToolAreaAudience(ctx.viewer, groupId),
      canAuth !== undefined ? Promise.resolve(canAuth) : this.canSeeGroupAuthority(ctx.viewer, groupId),
    ]);
    const tasks: Array<Promise<void>> = [];
    if (allowArea && (!pageHint.direction || pageHint.direction === 'out') && (!pageHint.targetKind || pageHint.targetKind === 'tool-area')) {
      tasks.push((async () => {
        const areaRes = await pool.query(
          `SELECT area FROM tool_area_audience_members WHERE subject_type = 'group' AND subject_id = $1::uuid`,
          [groupId],
        );
        for (const row of areaRes.rows) {
          await pushWithEndpoint(
            {
              id: `tool-audience:${groupNodeId}->tool-area:${row.area}`,
              kind: 'tool-audience',
              from: groupNodeId,
              to: `tool-area:${row.area}`,
              attrs: { mode: 'area-member', note: 'Group included in restricted area audience' },
            },
            'tool-area',
            String(row.area),
          );
        }
      })());
    }

    if ((!pageHint.direction || pageHint.direction === 'out') && (!pageHint.targetKind || pageHint.targetKind === 'tool') && allowTools && hasObjectPageReadScope(actor, 'tool')) {
      const params: unknown[] = [groupNodeId, groupId];
      const adm = this.sqlAdmittedObjectArm(actor, 'tool', 'se', 'se.id', params);
      if (adm.possible) {
        const toolArm = `SELECT ('tool-audience:' || $1::text || '->tool:' || se.id::text)::text AS edge_id,
            'tool-audience'::text AS edge_kind,
            $1::text AS edge_from,
            ('tool:' || se.id::text)::text AS edge_to,
            'tool'::text AS peer_kind,
            se.id::text AS peer_id,
            CASE
              WHEN cts.owner_principal_id = $2::uuid THEN '{"mode":"owner","note":"Group owns tool"}'::jsonb
              ELSE '{"mode":"share","note":"Group included in tool shares"}'::jsonb
            END AS attrs,
            NULL::jsonb AS bases
           FROM services se
           LEFT JOIN connector_tool_settings cts ON cts.service_id = se.id
          WHERE (cts.owner_principal_id = $2::uuid OR EXISTS (SELECT 1 FROM connector_tool_shares s WHERE s.service_id = se.id AND s.subject_type = 'group' AND s.subject_id = $2::uuid))
            AND ${adm.sql}`;
        tasks.push((async () => {
          const rows = await this.pageSqlEdgeUnion([toolArm], params, pageHint.afterKey, pageHint.windowLimit);
          for (const row of rows) {
            await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
          }
        })());
      }
    }
    await Promise.all(tasks);
  }

  /**
   * The board-wide sample of a `class:*` seed: up to 48 objects this viewer is
   * ADMITTED to (and, for `class:authenticated`, that every authenticated
   * caller may read), in type order then id order.
   *
   * Card bb88d00b (Access map v2 rule R3's class): the sample used to read the
   * first 48 ids of each type, admit them afterwards, and cut the
   * `class:authenticated` sample to 48 BEFORE dropping the objects that are
   * not board-wide readable, so which objects it showed depended on objects it
   * hid. Round 2 (V-79 B2): both rules are IN the candidate query (the
   * viewer's own list scope at its page read action, and for
   * `class:authenticated` the board-wide predicate), so PostgreSQL cuts the
   * window; `loadAdmittedNode` then runs only on rows both rules admitted, in
   * fixed batches of `CLASS_SAMPLE_READ_BATCH`, at most
   * `CLASS_SAMPLE_MAX_ROWS` per type. Its few remaining refusals (a Connector
   * tool the registry hides, a page scope) are the only rows the bound can
   * ever meet, and the bound is never answered.
   */
  private async collectSampleReadableObjectsForClass(
    ctx: MapViewerContext,
    classKey: 'root' | 'admin' | 'authenticated',
    pageHint: { afterKey: string | null; windowLimit: number; direction?: MapBranchDirection | null; targetKind?: MapNodeKind | null } = { afterKey: null, windowLimit: ACCESS_MAP_CATEGORY_LIMIT + 1 },
  ): Promise<MapNodeDTO[]> {
    const targetKind = pageHint.targetKind ?? null;
    if (targetKind && !isExplorerObjectKind(targetKind)) return [];
    const cap = targetKind
      ? Math.min(ACCESS_MAP_CATEGORY_LIMIT + 1, Math.max(ACCESS_MAP_PAGE_LIMIT * 2, pageHint.windowLimit))
      : ACCESS_MAP_PAGE_LIMIT * 2;
    const typesToScan = targetKind ? [targetKind] : EXPLORER_OBJECT_TYPES;
    let initialAfter: string | null = null;
    if (targetKind && pageHint.afterKey) {
      const prefix = `board-wide|class:${classKey}|${targetKind}:`;
      if (pageHint.afterKey.startsWith(prefix)) {
        const rest = pageHint.afterKey.slice(prefix.length);
        const sepIdx = rest.indexOf('|');
        const candidateUuid = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
        if (UUID.test(candidateUuid)) {
          initialAfter = candidateUuid;
        }
      }
    }
    const collected: MapNodeDTO[] = [];
    for (const type of typesToScan) {
      if (collected.length >= cap) break;
      if (!hasObjectPageReadScope(ctx.viewer.actor, type)) continue;
      const nodes = new Map<string, MapNodeDTO>();
      const admission = {
        actor: ctx.viewer.actor,
        action: objectPageReadAction(ctx.viewer.actor, type),
        boardWide: classKey === 'authenticated',
      };
      const page = await admitThenPage<string, string>({
        limit: cap - collected.length,
        batchSize: CLASS_SAMPLE_READ_BATCH,
        maxRows: CLASS_SAMPLE_MAX_ROWS,
        after: initialAfter,
        fetch: (after, n) => this.listCandidateObjectIds(type, n, after, admission),
        key: (id) => id,
        admit: async (ids) => {
          const admitted: string[] = [];
          for (const id of ids) {
            const node = await this.confirmAndLoadSqlAdmittedObject(ctx, type, id);
            nodes.set(id, node);
            admitted.push(id);
          }
          return admitted;
        },
      });
      for (const id of page.rows) collected.push(nodes.get(id)!);
    }
    return collected;
  }

  /**
   * Up to `limit` candidate ids of one type, in id order, after `after`.
   * With `admission`, the viewer's list scope (and the board-wide predicate)
   * are conjuncts of the same query (card bb88d00b round 2).
   */
  private async listCandidateObjectIds(
    type: ExplorerObjectType,
    limit: number,
    after: string | null = null,
    admission: { actor: AuthorizationActor; action: AuthorizationAction; boardWide: boolean } | null = null,
  ): Promise<string[]> {
    const params: unknown[] = [limit, after];
    let admitted = '';
    if (admission) {
      const scope = authorizationRepository.listScope(admission.actor, type as GrantResourceType, admission.action);
      const viewer = scope.render(params.length + 1);
      params.push(...viewer.params);
      admitted += ` AND cand.id IN (SELECT ${scope.id} FROM ${scope.from} WHERE ${viewer.sql})`;
      if (type === 'blueprint' && admission.action === 'use') admitted += ' AND cand.published_version_id IS NOT NULL';
      if (type === 'tool') {
        if (!hasObjectPageReadScope(admission.actor, 'service')) return [];
        const svcScope = authorizationRepository.listScope(admission.actor, 'service', 'read');
        const svcCond = svcScope.render(params.length + 1);
        params.push(...svcCond.params);
        admitted += ` AND cand.id IN (SELECT ${svcScope.id} FROM ${svcScope.from} WHERE ${svcCond.sql})`;
        admitted += ` AND ${this.sqlConnectorVisibilityTierPredicate(admission.actor, 'cand', 'cand.id', params)}`;
      }
      if (admission.boardWide) {
        const reportsProjectAccess = authorizationService.isReportsProjectAccessEnabled('sqlCondition');
        const { from, resource } = authorizationRepository.sqlResource(type as GrantResourceType, { reportsProjectAccess });
        const decision = authorizationService.sqlCondition(HOLDS_NOTHING_ACTOR, 'read', resource, params.length + 1, { reportsProjectAccess });
        if (decision.sql === 'FALSE') return [];
        if (decision.sql !== 'TRUE') {
          params.push(...decision.params);
          admitted += ` AND cand.id IN (SELECT ${resource.id} FROM ${from} WHERE (${decision.sql}))`;
        }
      }
    }
    const keyset = 'AND ($2::uuid IS NULL OR cand.id > $2::uuid)';
    // With the viewer's scope in the statement its estimated cost passes the JIT
    // thresholds: run it READ ONLY with JIT off (ReportVisibility row 2086773).
    const executor = admission ? reportReadDatabase() : pool;
    const ids = async (sql: string): Promise<string[]> => (await executor.query(sql, params)).rows.map((r: any) => String(r.id));
    switch (type) {
      case 'project':
        return ids(`SELECT cand.id::text AS id FROM projects cand WHERE cand.status = 'active' ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'phase':
        return ids(`SELECT cand.id::text AS id FROM phases cand JOIN projects cand_project ON cand_project.id = cand.project_id WHERE cand.status <> 'archived' AND cand_project.status = 'active' ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'task':
        return ids(`SELECT cand.id::text AS id FROM tasks cand WHERE cand.status <> 'archived' ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'report':
        return ids(`SELECT cand.id::text AS id FROM reports cand WHERE cand.deleted_at IS NULL AND cand.status <> 'archived' ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'skill':
        return ids(`SELECT cand.id::text AS id FROM skills cand WHERE TRUE ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'blueprint':
        return ids(`SELECT cand.id::text AS id FROM blueprints cand WHERE TRUE ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'personality':
        return ids(`SELECT cand.id::text AS id FROM personalities cand WHERE cand.retired_at IS NULL ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'service':
        return ids(`SELECT cand.id::text AS id FROM services cand WHERE cand.status <> 'retired' AND cand.retired_at IS NULL ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
      case 'tool':
        return ids(`SELECT cand.id::text AS id FROM services cand WHERE cand.kind = 'connector' AND cand.status <> 'retired' AND cand.retired_at IS NULL ${keyset}${admitted} ORDER BY cand.id LIMIT $1`);
    }
  }

  private async collectObjectNeighbours(
    ctx: MapViewerContext,
    type: ExplorerObjectType,
    objectId: string,
    nodeId: string,
    want: (k: MapEdgeKind) => boolean,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted?: boolean) => Promise<void>,
    pushStandalone: (edge: MapEdgeDTO, peer?: MapNodeDTO | null) => void,
    pageHint: {
      afterKey: string | null;
      windowLimit: number;
      direction?: MapBranchDirection | null;
      targetKind?: MapNodeKind | null;
      pathMemo?: PathMemo;
      pathBulkFilter?: PathBulkFilter;
    } = { afterKey: null, windowLimit: ACCESS_MAP_CATEGORY_LIMIT + 1 },
  ): Promise<void> {
    const { viewer } = ctx;
    const pathMemo = pageHint.pathMemo;
    const onlyBulk = Boolean(pageHint.pathBulkFilter?.onlyBulkArms);
    const wantDir = (dir: MapBranchDirection): boolean => !pageHint.direction || pageHint.direction === dir;
    const wantTarget = (k: MapNodeKind): boolean => !pageHint.targetKind || pageHint.targetKind === k;
    const wantEndpoint = (dir: MapBranchDirection, k: MapNodeKind): boolean => wantDir(dir) && wantTarget(k);

    const pushSqlCategory = async (edgeKind: MapEdgeKind) => {
      if (!want(edgeKind)) return;
      const spec = this.objectCategoryArmSpecs(
        viewer.actor,
        type,
        nodeId,
        objectId,
        edgeKind,
        pageHint.targetKind ?? null,
        pageHint.direction ?? null,
        pageHint.pathBulkFilter,
      );
      if (spec.arms.length === 0) return;
      const rows = await this.pageSqlEdgeUnion(spec.arms, spec.params, pageHint.afterKey, pageHint.windowLimit);
      for (const row of rows) {
        await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
      }
    };

    if (onlyBulk) {
      if (type === 'project') {
        await Promise.all([pushSqlCategory('contains'), pushSqlCategory('report-of'), pushSqlCategory('skill-attached')]);
      } else if (type === 'phase') {
        await pushSqlCategory('contains');
      } else if (type === 'task') {
        await pushSqlCategory('report-of');
      }
      return;
    }

    const objTasks: Array<Promise<void>> = [];

    if (want('board-wide') && wantEndpoint('in', 'class')) {
      objTasks.push((async () => {
        const [authReadable, classRootRes, classAdminRes] = await Promise.all([
          this.boardWideAuthenticatedReadableIds([{ type, id: objectId }]),
          this.loadAdmittedNode(ctx, 'class', 'root'),
          this.loadAdmittedNode(ctx, 'class', 'admin'),
        ]);
        const classRoot = classRootRes!;
        const classAdmin = classAdminRes!;
        pushStandalone(
          { id: `board-wide:class:root->${nodeId}`, kind: 'board-wide', from: 'class:root', to: nodeId, attrs: { classKey: 'root' }, bases: ['root'] },
          classRoot,
        );
        pushStandalone(
          { id: `board-wide:class:admin->${nodeId}`, kind: 'board-wide', from: 'class:admin', to: nodeId, attrs: { classKey: 'admin', roles: [...ADMINISTRATOR_ROLES].sort() }, bases: ['administrator'] },
          classAdmin,
        );
        if (authReadable.has(`${type}:${objectId}`)) {
          const classAuth = (await this.loadAdmittedNode(ctx, 'class', 'authenticated'))!;
          pushStandalone(
            { id: `board-wide:class:authenticated->${nodeId}`, kind: 'board-wide', from: 'class:authenticated', to: nodeId, attrs: { classKey: 'authenticated' }, bases: ['visibility'] },
            classAuth,
          );
        }
      })());
    }

    if (want('owns') && wantDir('in') && (!pageHint.targetKind || ['account', 'group', 'connector', 'agent'].includes(pageHint.targetKind))) {
      const ownerSql = type === 'project'
        ? `SELECT owner_principal_id::text AS owner_id FROM projects WHERE id = $1::uuid AND owner_principal_id IS NOT NULL`
        : type === 'task'
          ? `SELECT account_owner_principal_id::text AS owner_id FROM tasks WHERE id = $1::uuid AND account_owner_principal_id IS NOT NULL`
          : type === 'report'
            ? `SELECT account_owner_principal_id::text AS owner_id FROM reports WHERE id = $1::uuid AND account_owner_principal_id IS NOT NULL`
            : type === 'skill'
              ? `SELECT owner_principal_id::text AS owner_id FROM skills WHERE id = $1::uuid AND owner_principal_id IS NOT NULL`
              : type === 'blueprint'
                ? `SELECT owner_principal_id::text AS owner_id FROM blueprints WHERE id = $1::uuid AND owner_principal_id IS NOT NULL`
                : type === 'tool'
                  ? `SELECT owner_principal_id::text AS owner_id FROM connector_tool_settings WHERE service_id = $1::uuid AND owner_principal_id IS NOT NULL`
                  : null;
      if (ownerSql) {
        objTasks.push((async () => {
          const oRow = (await pool.query(ownerSql, [objectId])).rows[0];
          if (oRow?.owner_id) {
            const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [oRow.owner_id])).rows[0];
            if (pRow) {
              const oKind = principalKindToMapKind(String(pRow.kind));
              await pushWithEndpoint(
                { id: `owns:${oKind}:${oRow.owner_id}->${nodeId}`, kind: 'owns', from: `${oKind}:${oRow.owner_id}`, to: nodeId, attrs: {}, bases: ['owner'] },
                oKind,
                String(oRow.owner_id),
              );
            }
          }
        })());
      }
    }

    if (want('holds-grant') && wantEndpoint('in', 'grant')) {
      objTasks.push((async () => {
        const grants = await pool.query(
          `SELECT id::text AS id, grantee_type, grantee_id::text AS grantee_id, verb
             FROM grants
            WHERE resource_type = $1 AND resource_id = $2::uuid
              AND (expires_at IS NULL OR expires_at > NOW())`,
          [type, objectId],
        );
        for (const g of grants.rows) {
          await pushWithEndpoint(
            { id: `holds-grant:grant:${g.id}->${nodeId}`, kind: 'holds-grant', from: `grant:${g.id}`, to: nodeId, attrs: { verb: g.verb } },
            'grant',
            String(g.id),
          );
        }
      })());
    }

    if (want('object-role') && wantDir('in') && (!pageHint.targetKind || pageHint.targetKind === 'account' || pageHint.targetKind === 'group') && ['project', 'phase', 'task', 'report', 'skill', 'blueprint'].includes(type)) {
      objTasks.push((async () => {
        const roles = await pool.query(
          `SELECT id::text AS id, subject_type, subject_id::text AS subject_id, role
             FROM object_role_grants
            WHERE object_type = $1 AND object_id = $2::uuid
              AND (expires_at IS NULL OR expires_at > NOW())`,
          [type, objectId],
        );
        await Promise.all(roles.rows.map(async (r) => {
          if (r.subject_type === 'group') {
            if (!(await this.memoGroupRoleProfile(viewer, String(r.subject_id), pathMemo))) return;
            await pushWithEndpoint(
              { id: `object-role:group:${r.subject_id}->${nodeId}:${r.id}`, kind: 'object-role', from: `group:${r.subject_id}`, to: nodeId, attrs: { role: r.role }, bases: ['object-role'] },
              'group',
              String(r.subject_id),
            );
          } else {
            if (!(await this.memoMayDisclose(viewer, String(r.subject_id), pathMemo))) return;
            await pushWithEndpoint(
              { id: `object-role:account:${r.subject_id}->${nodeId}:${r.id}`, kind: 'object-role', from: `account:${r.subject_id}`, to: nodeId, attrs: { role: r.role }, bases: ['object-role'] },
              'account',
              String(r.subject_id),
            );
          }
        }));
      })());
    }

    if (want('profile-assignee') && wantEndpoint('in', 'access-profile')) {
      objTasks.push((async () => {
        const profiles = await pool.query(
          `SELECT DISTINCT ap.id::text AS profile_id, apr.selector_form, apr.verbs
             FROM access_profiles ap
             JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
            WHERE ap.published_version_id IS NOT NULL
              AND ((apr.resource_type = $1 AND apr.selector_form = 'exact' AND $2::uuid = ANY(apr.selector_ids))
                OR (apr.selector_form = 'all-in-project' AND $1 = 'project' AND $2::uuid = ANY(apr.selector_ids)))`,
          [type, objectId],
        );
        for (const p of profiles.rows) {
          await pushWithEndpoint(
            { id: `profile-assignee:access-profile:${p.profile_id}->${nodeId}`, kind: 'profile-assignee', from: `access-profile:${p.profile_id}`, to: nodeId, attrs: { selectorForm: p.selector_form, verbs: p.verbs } },
            'access-profile',
            String(p.profile_id),
          );
        }
      })());
    }

    if (want('minted-under') && wantEndpoint('in', 'warrant') && ['project', 'phase', 'task'].includes(type)) {
      objTasks.push((async () => {
        const anchors = await pool.query(
          `SELECT w.id::text AS warrant_id
             FROM warrant_anchors wa
             JOIN warrants w ON w.id = wa.warrant_id
            WHERE wa.anchor_type = $1 AND wa.anchor_id = $2::uuid
              AND w.status = 'active' AND (w.expires_at IS NULL OR w.expires_at > NOW())`,
          [type, objectId],
        );
        for (const a of anchors.rows) {
          await pushWithEndpoint(
            { id: `minted-under:warrant:${a.warrant_id}->${nodeId}`, kind: 'minted-under', from: `warrant:${a.warrant_id}`, to: nodeId, attrs: { role: 'anchor' } },
            'warrant',
            String(a.warrant_id),
          );
        }
      })());
    }

    // Containment & inheritance (SQL-admitted in §4.1, confirmed via authorizePoint)
    if (type === 'project') {
      objTasks.push(pushSqlCategory('contains'), pushSqlCategory('report-of'), pushSqlCategory('skill-attached'));
    } else if (type === 'phase') {
      objTasks.push(pushSqlCategory('contains'), pushSqlCategory('inherits'));
    } else if (type === 'task') {
      objTasks.push(pushSqlCategory('contains'), pushSqlCategory('inherits'), pushSqlCategory('report-of'));
      if (want('inherits') && wantEndpoint('in', 'agent') && hasObjectPageReadScope(viewer.actor, 'task')) {
        objTasks.push((async () => {
          const boundAgents = await pool.query(
            `SELECT id::text AS id FROM principals
              WHERE kind = 'agent' AND status = 'active' AND legacy_identity = FALSE AND bound_task_id = $1::uuid`,
            [objectId],
          );
          for (const ba of boundAgents.rows) {
            if (!(await this.memoMayDisclose(viewer, String(ba.id), pathMemo))) continue;
            await pushWithEndpoint(
              { id: `inherits:agent:${ba.id}->${nodeId}`, kind: 'inherits', from: `agent:${ba.id}`, to: nodeId, attrs: { role: 'bound-task-context' }, bases: ['bound-task-context'] },
              'agent',
              String(ba.id),
            );
          }
        })());
      }
    } else if (type === 'report') {
      objTasks.push(pushSqlCategory('report-of'));
    } else if (type === 'tool') {
      if (want('tool-audience') && wantDir('in') && (!pageHint.targetKind || ['class', 'account', 'group', 'connector', 'agent'].includes(pageHint.targetKind))) {
        objTasks.push((async () => {
          const cts = (await pool.query(
            `SELECT COALESCE(audience_mode, 'restricted') AS audience_mode, owner_principal_id::text AS owner_id
               FROM connector_tool_settings WHERE service_id = $1::uuid LIMIT 1`,
            [objectId],
          )).rows[0];
          const mode = cts?.audience_mode === 'everyone' ? 'everyone' : 'restricted';
          if (mode === 'everyone') {
            const classAuth = (await this.loadAdmittedNode(ctx, 'class', 'authenticated'))!;
            pushStandalone(
              {
                id: `tool-audience:class:authenticated->${nodeId}`,
                kind: 'tool-audience',
                from: 'class:authenticated',
                to: nodeId,
                attrs: { mode: 'everyone', note: 'Shared with everyone on this board' },
              },
              classAuth,
            );
          } else {
            const shares = await pool.query(
              `SELECT subject_type, subject_id::text AS subject_id FROM connector_tool_shares WHERE service_id = $1::uuid`,
              [objectId],
            );
            for (const s of shares.rows) {
              const pKind = s.subject_type === 'group' ? 'group' : 'account';
              await pushWithEndpoint(
                {
                  id: `tool-audience:${pKind}:${s.subject_id}->${nodeId}`,
                  kind: 'tool-audience',
                  from: `${pKind}:${s.subject_id}`,
                  to: nodeId,
                  attrs: { mode: 'share', note: 'Included in tool shares' },
                },
                pKind,
                String(s.subject_id),
              );
            }
          }
          if (cts?.owner_id) {
            const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [cts.owner_id])).rows[0];
            if (pRow) {
              const oKind = principalKindToMapKind(String(pRow.kind));
              await pushWithEndpoint(
                {
                  id: `tool-audience:${oKind}:${cts.owner_id}->${nodeId}`,
                  kind: 'tool-audience',
                  from: `${oKind}:${cts.owner_id}`,
                  to: nodeId,
                  attrs: { mode: 'owner', note: 'Tool owner' },
                },
                oKind,
                String(cts.owner_id),
              );
            }
          }
        })());
      }
    } else if (type === 'skill') {
      objTasks.push(pushSqlCategory('skill-attached'));
    }
    await Promise.all(objTasks);
  }

  /**
   * GET /access-map/why — live `sqlCondition(..., { includeSources: true })` explanation
   * with `visibleNominatingEdges` strict parity (`why <= map`, Condition 1, E1056 #2).
   */
  async why(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    principal: MapNodeDTO;
    object: MapNodeDTO;
    verdicts: Array<{
      action: AuthorizationAction;
      allowed: boolean;
      bases: string[];
      nominatedBy: WhyNominatingEdge[];
    }>;
    boardWide: {
      readableByEveryAuthenticatedPrincipal: boolean;
      administratorRoles: string[];
      rootSentinel: string;
    };
    semantics: string;
    evaluatedAt: string;
  }> {
    rejectUnknownParams(rawQuery, ['principal', 'object', 'action']);
    const principalRaw = rawQuery.principal;
    if (typeof principalRaw !== 'string' || !UUID.test(principalRaw)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'principal must be a full UUID');
    }
    const principalId = principalRaw.toLowerCase();
    const objParsed = parseNodeId(rawQuery.object);
    if (!isExplorerObjectKind(objParsed.kind) && objParsed.kind !== 'tool-area') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'object must be an explorer object <type>:<uuid> or tool-area:<area>');
    }
    const actionFilter = rawQuery.action !== undefined ? String(rawQuery.action) : null;
    if (actionFilter !== null && !(AUTHORIZATION_ACTIONS as readonly string[]).includes(actionFilter)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Invalid action: ${actionFilter}`);
    }

    const { viewer } = ctx;
    if (!(await mayDiscloseMapAuthority(viewer, principalId))) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }
    const principalNode = await this.loadAdmittedNode(ctx, 'account', principalId)
      ?? await this.loadAdmittedNode(ctx, 'connector', principalId)
      ?? await this.loadAdmittedNode(ctx, 'agent', principalId);
    const objectNode = await this.loadAdmittedNode(ctx, objParsed.kind, objParsed.rawId);
    if (!principalNode || !objectNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }

    const actor = principalId === viewer.actor.principalId
      ? viewer.actor
      : await accessExplorerService.actorFor(principalId);

    if (objParsed.kind === 'tool-area') {
      const area = objParsed.rawId as ToolArea;
      const areaAllowed = actor ? await toolRegistryService.isAreaAllowedForActor(pool, actor, area) : false;
      const areaMode = objectNode.attrs.audienceMode === 'restricted' ? 'restricted' : 'everyone';
      const nominatedBy: WhyNominatingEdge[] = [];
      const bases: string[] = [];
      if (areaMode === 'everyone') {
        bases.push('tool-area:everyone');
        nominatedBy.push({
          source: 'tool-area:everyone',
          edgeId: `tool-audience:class:authenticated->tool-area:${area}`,
          fromNodeId: 'class:authenticated',
          toNodeId: `tool-area:${area}`,
          label: 'Area audience is Everyone (credential scopes still govern individual tools)',
        });
      } else if (areaAllowed) {
        bases.push('tool-area:restricted-member');
        const mems = await pool.query(
          `SELECT subject_type, subject_id::text AS subject_id
             FROM tool_area_audience_members
            WHERE area = $1
              AND (
                (subject_type = 'account' AND subject_id = $2::uuid)
                OR (subject_type = 'group' AND EXISTS (
                  SELECT 1 FROM group_members gm WHERE gm.group_id = subject_id AND gm.account_principal_id = $2::uuid
                ))
              )`,
          [area, principalId],
        );
        for (const m of mems.rows) {
          const fKind = m.subject_type === 'group' ? 'group' : 'account';
          if (fKind === 'group') {
            if (!(await this.canSeeGroupToolAreaAudience(viewer, String(m.subject_id)))) continue;
          } else if (!(await this.loadAdmittedNode(ctx, 'account', String(m.subject_id)))) {
            continue;
          }
          nominatedBy.push({
            source: fKind === 'group' ? 'tool-area:group-member' : 'tool-area:account-member',
            edgeId: `tool-audience:${fKind}:${m.subject_id}->tool-area:${area}`,
            fromNodeId: `${fKind}:${m.subject_id}`,
            toNodeId: `tool-area:${area}`,
            label: fKind === 'group' ? 'Group included in area audience (credential scopes still checked)' : 'Account included in area audience (credential scopes still checked)',
          });
        }
      }
      return {
        principal: principalNode,
        object: objectNode,
        verdicts: [{
          action: 'use',
          allowed: areaAllowed,
          bases,
          nominatedBy,
        }],
        boardWide: {
          readableByEveryAuthenticatedPrincipal: areaMode === 'everyone',
          administratorRoles: [...ADMINISTRATOR_ROLES].sort(),
          rootSentinel: 'every action',
        },
        semantics: ACCESS_MAP_SEMANTICS,
        evaluatedAt: new Date().toISOString(),
      };
    }

    const rawVerdicts: ActionVerdict[] = actor
      ? await accessExplorerService.verdict(actor, objParsed.kind as ExplorerType, objParsed.rawId)
      : [];

    // A Connector's or Agent's own Grants and Profile assignments are inert in the
    // evaluator (its Account's rows decide, under the own() cap), so they evidence nothing.
    const ownRowsInert = Boolean(actor?.delegation);
    const nominating = await this.visibleNominatingEdges(ctx, principalNode, objParsed.kind, objParsed.rawId, ownRowsInert);
    // Card a82bd9df: `project-report-read` is backed only by the Report's Project, admitted
    // to the viewer, with the principal's read of it surviving this same clipping.
    if (actor && objParsed.kind === 'report' && rawVerdicts.some((v) => v.sources.includes('project-report-read'))) {
      const projectId = (await pool.query(
        `SELECT project_id::text AS project_id FROM reports WHERE id = $1::uuid`,
        [objParsed.rawId],
      )).rows[0]?.project_id;
      if (typeof projectId === 'string' && (await this.loadAdmittedNode(ctx, 'project', projectId))) {
        // V-87 B1: the evaluator's own cut-down Project decision, never the full Project verdict.
        const projectRead = (await accessExplorerService.verdictOn(actor, REPORT_PROJECT_READ_FROM, { ...REPORT_PROJECT_READ_SHAPE }, projectId))
          .filter((v) => v.action === 'read');
        const projectEdge = await this.projectReportReadEdge(ctx, principalNode, objParsed.rawId, projectId, projectRead, ownRowsInert);
        if (projectEdge) nominating.push(projectEdge);
      }
    }
    // V-87 F1: `task-evidence-reader` is backed only by a linked Task the viewer may read.
    if (objParsed.kind === 'report' && rawVerdicts.some((v) => v.sources.includes('task-evidence-reader'))) {
      nominating.push(...(await this.taskEvidenceReaderBacking(ctx, objParsed.rawId, principalId)));
    }
    const authWide = await this.boardWideAuthenticatedReadableIds([{ type: objParsed.kind, id: objParsed.rawId }]);

    const selected = actionFilter
      ? rawVerdicts.filter((v) => v.action === actionFilter)
      : rawVerdicts;

    const verdicts = clipWhyVerdicts(isRootLoginSession(viewer), selected, nominating);

    return {
      principal: principalNode,
      object: objectNode,
      verdicts,
      boardWide: {
        readableByEveryAuthenticatedPrincipal: authWide.has(`${objParsed.kind}:${objParsed.rawId}`),
        administratorRoles: [...ADMINISTRATOR_ROLES].sort(),
        rootSentinel: 'every action',
      },
      semantics: ACCESS_MAP_SEMANTICS,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * Filters nominating edges strictly through the caller's `/access-map/neighbours`
   * visibility (`why <= map`, Condition 1): concealed restricted Phases (`E338`),
   * non-steward Group edges, bearer-concealed Warrants, and out-of-scope endpoints
   * are NEVER disclosed.
   */
  private async visibleNominatingEdges(
    ctx: MapViewerContext,
    principalNode: MapNodeDTO,
    objectType: ExplorerObjectType,
    objectId: string,
    ownRowsInert = false,
  ): Promise<WhyCandidateEdge[]> {
    const out: WhyCandidateEdge[] = [];
    const objNodeId = `${objectType}:${objectId}`;
    const pId = principalNode.id.split(':')[1];
    const { viewer } = ctx;

    // 1. Direct grants on object or Project
    const grants = await pool.query(
      `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id, g.resource_type, g.resource_id::text AS resource_id, g.verb,
              (g.provenance = 'assignment:grant' AND EXISTS (
                SELECT 1 FROM access_vehicle_links role_l WHERE role_l.target_kind = 'grant'
                   AND role_l.target_id = g.id AND role_l.vehicle_kind = 'role' AND role_l.created_by_vehicle)) AS vehicle_role
         FROM grants g
        WHERE (g.expires_at IS NULL OR g.expires_at > NOW())
          AND ((g.resource_type = $1 AND (g.resource_id = $2::uuid OR g.resource_id IS NULL))
               ${objectType === 'task' ? `OR (g.resource_type = 'project' AND g.resource_id = (SELECT t.project_id FROM tasks t WHERE t.id = $2::uuid))` : ''})`,
      [objectType, objectId],
    );
    for (const g of grants.rows) {
      // The evaluator's grant seam excludes a Grant a Task role created
      // (`activeGrantCondition`, `excludeVehicleRole`): it counts only as
      // `role-grant`, backed in section 1c below (V-69, card a82bd9df).
      if (g.vehicle_role === true) continue;
      if (g.grantee_type === 'principal' && String(g.grantee_id) === pId) {
        const gNode = await this.loadAdmittedNode(ctx, 'grant', String(g.id));
        if (gNode) {
          out.push({
            edge: { source: g.resource_type !== objectType ? 'inherited-project-grant' : 'grant', edgeId: `holds-grant:grant:${g.id}->${objNodeId}`, fromNodeId: `grant:${g.id}`, toNodeId: objNodeId, label: gNode.label },
            matchesBasis: (b) => b === 'grant' || b === 'inherited-project-grant',
            backs: ownRowsInert ? backsNothing : grantRowBacks(String(g.verb), g.resource_type !== objectType),
          });
        }
      } else if (g.grantee_type === 'group') {
        const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [g.grantee_id, pId])).rows.length > 0;
        if (!isMem) continue;
        if (!(await this.canSeeGroupGrantRoleProfile(viewer, String(g.grantee_id)))) continue;
        if (!(await this.loadAdmittedNode(ctx, 'group', String(g.grantee_id)))) continue;
        const gNode = await this.loadAdmittedNode(ctx, 'grant', String(g.id));
        if (gNode) {
          out.push({
            edge: { source: 'group-grant', edgeId: `holds-grant:group:${g.grantee_id}->grant:${g.id}`, fromNodeId: `group:${g.grantee_id}`, toNodeId: `grant:${g.id}`, label: gNode.label },
            matchesBasis: (b) => b === 'grant' || b === 'inherited-project-grant',
            backs: grantRowBacks(String(g.verb), g.resource_type !== objectType),
          });
        }
      }
    }

    // 1c. Role-linked Grants (AZ-A10, basis `role-grant`, card a82bd9df). The evaluator's
    // `roleGrantSql`: a live role link from a Task that is not completed or archived to an
    // exact, live Grant landed on this principal. One backs `role-grant` for an action only
    // when the viewer may read the role Task and the Grant, and its verb allows the action.
    const roleGrants = await pool.query(
      `SELECT role_grant.id::text AS grant_id, role_grant.verb, role_link.task_id::text AS task_id
         FROM access_vehicle_links role_link
         JOIN grants role_grant ON role_grant.id = role_link.target_id
         JOIN tasks role_task ON role_task.id = role_link.task_id
        WHERE role_link.vehicle_kind = 'role' AND role_link.target_kind = 'grant'
          AND role_task.status NOT IN ('completed', 'archived')
          AND role_grant.grantee_type = 'principal'
          AND role_grant.grantee_id = $3::uuid
          AND role_grant.resource_type = $1
          AND role_grant.resource_id = $2::uuid
          AND (role_grant.expires_at IS NULL OR role_grant.expires_at > clock_timestamp())
          AND (role_link.expires_at IS NULL OR role_link.expires_at > clock_timestamp())
        ORDER BY role_grant.id, role_link.task_id`,
      [objectType, objectId, pId],
    );
    for (const rg of roleGrants.rows) {
      if (!hasObjectPageReadScope(viewer.actor, 'task') || !(await canReadObjectForPage(viewer.actor, 'task', String(rg.task_id)))) continue;
      const gNode = await this.loadAdmittedNode(ctx, 'grant', String(rg.grant_id));
      if (!gNode) continue;
      const verb = String(rg.verb);
      const edgeId = `holds-grant:grant:${rg.grant_id}->${objNodeId}`;
      if (out.some((c) => c.edge.edgeId === edgeId && c.edge.source === 'role-grant')) continue;
      out.push({
        edge: { source: 'role-grant', edgeId, fromNodeId: `grant:${rg.grant_id}`, toNodeId: objNodeId, label: gNode.label },
        matchesBasis: (b) => b === 'role-grant',
        backs: (basis, action) => basis === 'role-grant' && grantAllows(verb as GrantVerb, action),
      });
    }

    // 1b. Tool person sharing / ownership (E1131: person audience gate distinct from credential scopes)
    if (objectType === 'tool') {
      const cts = (await pool.query(
        `SELECT COALESCE(audience_mode, 'restricted') AS audience_mode, owner_principal_id::text AS owner_id
           FROM connector_tool_settings WHERE service_id = $1::uuid LIMIT 1`,
        [objectId],
      )).rows[0];
      const mode = cts?.audience_mode === 'everyone' ? 'everyone' : 'restricted';
      if (mode === 'everyone') {
        out.push({
          edge: { source: 'tool-audience:everyone', edgeId: `tool-audience:class:authenticated->${objNodeId}`, fromNodeId: 'class:authenticated', toNodeId: objNodeId, label: 'Person sharing: Everyone (agent credentials still require services:invoke / tool:use)' },
          matchesBasis: () => true,
          backs: backsNothing,
        });
      }
      if (cts?.owner_id && String(cts.owner_id).toLowerCase() === pId) {
        out.push({
          edge: { source: 'tool-audience:owner', edgeId: `tool-audience:account:${cts.owner_id}->${objNodeId}`, fromNodeId: `account:${cts.owner_id}`, toNodeId: objNodeId, label: 'Person sharing: Tool owner' },
          matchesBasis: () => true,
          backs: backsNothing,
        });
      }
      const shares = await pool.query(
        `SELECT subject_type, subject_id::text AS subject_id
           FROM connector_tool_shares
          WHERE service_id = $1::uuid`,
        [objectId],
      );
      for (const s of shares.rows) {
        if (s.subject_type === 'account' && String(s.subject_id).toLowerCase() === pId) {
          out.push({
            edge: { source: 'tool-audience:share', edgeId: `tool-audience:account:${s.subject_id}->${objNodeId}`, fromNodeId: `account:${s.subject_id}`, toNodeId: objNodeId, label: 'Person sharing: Named account (agent credentials still checked)' },
            matchesBasis: () => true,
            backs: backsNothing,
          });
        } else if (s.subject_type === 'group') {
          const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [s.subject_id, pId])).rows.length > 0;
          if (isMem && (await this.canSeeGroupAuthority(viewer, String(s.subject_id))) && (await this.loadAdmittedNode(ctx, 'group', String(s.subject_id)))) {
            out.push({
              edge: { source: 'tool-audience:group-share', edgeId: `tool-audience:group:${s.subject_id}->${objNodeId}`, fromNodeId: `group:${s.subject_id}`, toNodeId: objNodeId, label: 'Person sharing: Named group (agent credentials still checked)' },
              matchesBasis: () => true,
              backs: backsNothing,
            });
          }
        }
      }
    }

    // 2. Object-role grants (direct & inherited — E338 phase concealment enforced!)
    if (['project', 'phase', 'task', 'report', 'skill', 'blueprint'].includes(objectType)) {
      const roles = await pool.query(
        `SELECT org.id::text AS id, org.subject_type, org.subject_id::text AS subject_id, org.object_type, org.object_id::text AS object_id, org.role
           FROM object_role_grants org
          WHERE (org.expires_at IS NULL OR org.expires_at > NOW())
            AND ((org.object_type = $1 AND org.object_id = $2::uuid)
                 ${objectType === 'phase' ? `OR (org.object_type = 'project' AND org.object_id = (SELECT ph.project_id FROM phases ph WHERE ph.id = $2::uuid AND NOT ph.restricted_access))` : ''}
                 ${objectType === 'task' ? `OR (org.object_type = 'project' AND org.object_id = (SELECT t.project_id FROM tasks t LEFT JOIN phases ph ON ph.id = t.phase_id WHERE t.id = $2::uuid AND NOT (t.restricted_access OR COALESCE(ph.restricted_access, FALSE)))) OR (org.object_type = 'phase' AND org.object_id = (SELECT t.phase_id FROM tasks t JOIN phases ph ON ph.id = t.phase_id WHERE t.id = $2::uuid AND ph.restricted_access AND NOT t.restricted_access))` : ''})`,
        [objectType, objectId],
      );
      for (const r of roles.rows) {
        const targetType = String(r.object_type) as ExplorerObjectType;
        const targetId = String(r.object_id);
        // E338: endpoint must be readable on map (so concealed restricted Phase is omitted!)
        if (!hasObjectPageReadScope(viewer.actor, targetType) || !(await canReadObjectForPage(viewer.actor, targetType, targetId))) continue;
        if (!(await this.loadAdmittedNode(ctx, targetType, targetId))) continue;
        if (r.subject_type === 'account' && String(r.subject_id) === pId) {
          out.push({
            edge: { source: targetType === objectType ? 'object-role' : `inherited-${targetType}-role`, edgeId: `object-role:${principalNode.id}->${targetType}:${targetId}:${r.id}`, fromNodeId: principalNode.id, toNodeId: `${targetType}:${targetId}`, label: `${r.role} on ${targetType}` },
            matchesBasis: (b) => b === 'object-role' || b === `inherited-${targetType}-role`,
            backs: roleRowBacks(String(r.role), targetType === objectType ? 'object-role' : `inherited-${targetType}-role`),
          });
        } else if (r.subject_type === 'group') {
          const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [r.subject_id, pId])).rows.length > 0;
          if (!isMem || !(await this.canSeeGroupGrantRoleProfile(viewer, String(r.subject_id))) || !(await this.loadAdmittedNode(ctx, 'group', String(r.subject_id)))) continue;
          out.push({
            edge: { source: targetType === objectType ? 'object-role' : `inherited-${targetType}-role`, edgeId: `object-role:group:${r.subject_id}->${targetType}:${targetId}:${r.id}`, fromNodeId: `group:${r.subject_id}`, toNodeId: `${targetType}:${targetId}`, label: `${r.role} via group` },
            matchesBasis: (b) => b === 'object-role' || b === `inherited-${targetType}-role`,
            backs: roleRowBacks(String(r.role), targetType === objectType ? 'object-role' : `inherited-${targetType}-role`),
          });
        }
      }
    }

    // 3. Owning Group or Account owner
    const ownerRow = (await pool.query(
      objectType === 'project'
        ? `SELECT owner_principal_id::text AS owner_id FROM projects WHERE id = $1::uuid`
        : objectType === 'task'
          ? `SELECT t.account_owner_principal_id::text AS owner_id, t.project_id::text AS project_id, p.owner_principal_id::text AS project_owner_id FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = $1::uuid`
          : objectType === 'report'
            ? `SELECT account_owner_principal_id::text AS owner_id FROM reports WHERE id = $1::uuid`
            : objectType === 'skill'
              ? `SELECT owner_principal_id::text AS owner_id FROM skills WHERE id = $1::uuid`
              : objectType === 'blueprint'
                ? `SELECT owner_principal_id::text AS owner_id FROM blueprints WHERE id = $1::uuid`
                : objectType === 'tool'
                  ? `SELECT owner_principal_id::text AS owner_id FROM connector_tool_settings WHERE service_id = $1::uuid`
                  : `SELECT NULL::text AS owner_id WHERE $1::uuid IS NOT NULL`,
      [objectId],
    )).rows[0];
    if (ownerRow?.owner_id) {
      if (String(ownerRow.owner_id) === pId) {
        out.push({
          edge: { source: 'owner', edgeId: `owns:${principalNode.id}->${objNodeId}`, fromNodeId: principalNode.id, toNodeId: objNodeId, label: 'Direct owner' },
          matchesBasis: (b) => b === 'owner' || b === 'account-owner',
          backs: backsBases('owner', 'account-owner'),
        });
      } else {
        const isGroupMem = (await pool.query(`SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid`, [ownerRow.owner_id, pId])).rows.length > 0;
        if (isGroupMem && (await this.canSeeGroupAuthority(viewer, String(ownerRow.owner_id))) && (await this.loadAdmittedNode(ctx, 'group', String(ownerRow.owner_id)))) {
          out.push({
            edge: { source: 'group-owner', edgeId: `owns:group:${ownerRow.owner_id}->${objNodeId}`, fromNodeId: `group:${ownerRow.owner_id}`, toNodeId: objNodeId, label: 'Owning group' },
            matchesBasis: (b) => b === 'group-owner' || b === 'account-group-owner',
            backs: backsBases('group-owner', 'account-group-owner'),
          });
        }
      }
    }
    if (ownerRow?.project_owner_id && ownerRow?.project_id
        && hasObjectPageReadScope(viewer.actor, 'project')
        && (await canReadObjectForPage(viewer.actor, 'project', String(ownerRow.project_id)))) {
      const isProjMem = (await pool.query(`SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid`, [ownerRow.project_owner_id, pId])).rows.length > 0;
      if (isProjMem && (await this.canSeeGroupAuthority(viewer, String(ownerRow.project_owner_id))) && (await this.loadAdmittedNode(ctx, 'group', String(ownerRow.project_owner_id)))) {
        out.push({
          edge: { source: 'group-project-owner', edgeId: `owns:group:${ownerRow.project_owner_id}->project:${ownerRow.project_id}`, fromNodeId: `group:${ownerRow.project_owner_id}`, toNodeId: `project:${ownerRow.project_id}`, label: 'Project owning group' },
          matchesBasis: (b) => b === 'group-project-owner' || b === 'account-group-project-owner',
          backs: backsBases('group-project-owner', 'account-group-project-owner'),
        });
      }
    }

    // 4. Published Access Profiles (profile) — Condition 3 page-scope checked
    if (hasObjectPageReadScope(viewer.actor, objectType)) {
      const profs = await pool.query(
        `SELECT ap.id::text AS profile_id, ap.name, apa.assignee_type, apa.assignee_id::text AS assignee_id,
                apr.selector_form, apr.selector_ids, apr.verbs
           FROM access_profile_assignments apa
           JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
           JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
          WHERE apr.resource_type = $1`,
        [objectType],
      );
      const objProjId = typeof (await this.loadActiveObjectRow(objectType, objectId))?.attrs?.projectId === 'string'
        ? String((await this.loadActiveObjectRow(objectType, objectId))?.attrs?.projectId)
        : (objectType === 'project' ? objectId : null);
      for (const p of profs.rows) {
        const ids: string[] = Array.isArray(p.selector_ids) ? p.selector_ids.map(String) : [];
        let targetsObject = false;
        let edgeTargetId = objNodeId;
        if (p.selector_form === 'exact' && ids.includes(objectId)) {
          targetsObject = true;
        } else if (p.selector_form === 'all-in-project' && objProjId && ids.includes(objProjId)) {
          if (hasObjectPageReadScope(viewer.actor, 'project') && (await canReadObjectForPage(viewer.actor, 'project', objProjId))) {
            targetsObject = true;
            edgeTargetId = `project:${objProjId}`;
          }
        } else if (p.selector_form === 'all-of-type' || (p.selector_form === 'all-except' && !ids.includes(objectId))) {
          targetsObject = true;
        }
        if (!targetsObject) continue;
        if (p.assignee_type === 'principal' && String(p.assignee_id) === pId) {
          if (!(await this.loadAdmittedNode(ctx, 'access-profile', String(p.profile_id)))) continue;
          out.push({
            edge: { source: 'profile', edgeId: `profile-assignee:${principalNode.id}->access-profile:${p.profile_id}`, fromNodeId: principalNode.id, toNodeId: `access-profile:${p.profile_id}`, label: String(p.name) },
            matchesBasis: (b) => b === 'profile',
            backs: ownRowsInert ? backsNothing : profileRowBacks(Array.isArray(p.verbs) ? p.verbs.map(String) : []),
          });
        } else if (p.assignee_type === 'group') {
          const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [p.assignee_id, pId])).rows.length > 0;
          if (!isMem || !(await this.canSeeGroupGrantRoleProfile(viewer, String(p.assignee_id)))) continue;
          if (!(await this.loadAdmittedNode(ctx, 'group', String(p.assignee_id)))) continue;
          if (!(await this.loadAdmittedNode(ctx, 'access-profile', String(p.profile_id)))) continue;
          out.push({
            edge: { source: 'profile', edgeId: `profile-assignee:group:${p.assignee_id}->access-profile:${p.profile_id}`, fromNodeId: `group:${p.assignee_id}`, toNodeId: `access-profile:${p.profile_id}`, label: `${p.name} (${edgeTargetId})` },
            matchesBasis: (b) => b === 'profile',
            backs: profileRowBacks(Array.isArray(p.verbs) ? p.verbs.map(String) : []),
          });
        }
      }
    }

    // 5. Bound-task-context (agent bound_task_id -> task)
    if (principalNode.kind === 'agent' && typeof principalNode.attrs.boundTaskId === 'string') {
      const boundTaskId = principalNode.attrs.boundTaskId;
      if (hasObjectPageReadScope(viewer.actor, 'task') && (await canReadObjectForPage(viewer.actor, 'task', boundTaskId)) && (await this.loadAdmittedNode(ctx, 'task', boundTaskId))) {
        out.push({
          edge: { source: 'bound-task-context', edgeId: `inherits:${principalNode.id}->task:${boundTaskId}`, fromNodeId: principalNode.id, toNodeId: `task:${boundTaskId}`, label: 'Bound task context' },
          matchesBasis: (b) => b === 'bound-task-context',
          backs: backsBases('bound-task-context'),
        });
      }
    }

    return out;
  }

  /**
   * V-87 F1 (card a82bd9df): the Tasks that make `principalId` an evidence reader
   * of a Report, mirroring the evaluator's two seams in
   * `AuthorizationRepository.sqlResource('report')`: (1) a role column
   * (Assignee, Shepherd, Verifier) of the evidence Task (`source_task_id` of a
   * task-report the author linked), and (2) a role (creator, Assignee,
   * Shepherd, Verifier) on a Task the author linked by reference, where the
   * principal is the role holder or the live human root of its chain. Each such
   * Task the viewer may read backs the basis for `read`. Nothing is displayed,
   * so the Task's id never reaches the answer.
   */
  private async taskEvidenceReaderBacking(
    ctx: MapViewerContext,
    reportId: string,
    principalId: string,
  ): Promise<WhyCandidateEdge[]> {
    const rows = await pool.query(
      `SELECT DISTINCT task_id FROM (
         SELECT r.source_task_id::text AS task_id
           FROM reports r JOIN tasks evidence_task ON evidence_task.id = r.source_task_id
          WHERE r.id = $1::uuid AND r.origin = 'task-report' AND r.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM task_references evidence_ref WHERE evidence_ref.task_id = r.source_task_id
              AND evidence_ref.kind = 'report' AND evidence_ref.target_id = r.id AND evidence_ref.created_by_principal_id = r.author_principal_id)
            AND $2::uuid IN (evidence_task.owner_principal_id, evidence_task.shepherd_principal_id, evidence_task.verifier_principal_id)
         UNION ALL
         SELECT rc.task_id::text AS task_id FROM (
           WITH RECURSIVE role_chain AS (
             SELECT tr.task_id, p.id, p.kind, p.parent_principal_id, p.id AS role_id, ARRAY[p.id] AS path, 0 AS depth,
               (p.status = 'active' AND (p.parent_principal_id IS NULL OR EXISTS (
                 SELECT 1 FROM principal_credentials c WHERE c.principal_id = p.id AND c.revoked_at IS NULL
                   AND (c.expires_at IS NULL OR c.expires_at > NOW()) AND (c.grace_until IS NULL OR c.grace_until > NOW())))) AS alive
             FROM reports r
             JOIN task_references tr ON tr.kind = 'report' AND tr.target_id = r.id AND tr.created_by_principal_id = r.author_principal_id
             JOIN tasks et ON et.id = tr.task_id
             CROSS JOIN LATERAL unnest(ARRAY[et.creator_principal_id, et.owner_principal_id, et.shepherd_principal_id, et.verifier_principal_id]) role(principal_id)
             JOIN principals p ON p.id = role.principal_id
             WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.author_principal_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM task_native_reviews nr WHERE nr.verdict->>'reportId' = r.id::text)
               AND NOT EXISTS (SELECT 1 FROM task_native_executions ne WHERE ne.report_id = r.id)
             UNION ALL
             SELECT rc.task_id, p.id, p.kind, p.parent_principal_id, rc.role_id, rc.path || p.id, rc.depth + 1,
               rc.alive AND p.status = 'active' AND (p.parent_principal_id IS NULL OR EXISTS (
                 SELECT 1 FROM principal_credentials c WHERE c.principal_id = p.id AND c.revoked_at IS NULL
                   AND (c.expires_at IS NULL OR c.expires_at > NOW()) AND (c.grace_until IS NULL OR c.grace_until > NOW())))
             FROM role_chain rc JOIN principals p ON p.id = rc.parent_principal_id
             WHERE rc.depth < 3 AND NOT (p.id = ANY(rc.path))
           )
           SELECT task_id FROM role_chain
            WHERE parent_principal_id IS NULL AND kind = 'human' AND alive AND $2::uuid IN (role_id, id)
         ) rc
       ) linked
       ORDER BY task_id`,
      [reportId, principalId],
    );
    const out: WhyCandidateEdge[] = [];
    const { viewer } = ctx;
    for (const row of rows.rows) {
      if (!hasObjectPageReadScope(viewer.actor, 'task') || !(await canReadObjectForPage(viewer.actor, 'task', String(row.task_id)))) continue;
      out.push({
        edge: { source: 'task-evidence-reader', edgeId: '', fromNodeId: '', toNodeId: '', label: '' },
        matchesBasis: () => false,
        backs: (basis, action) => basis === 'task-evidence-reader' && action === 'read',
      });
      break;
    }
    return out;
  }

  /**
   * Card a82bd9df: the one visible row that may back `project-report-read` on a
   * Report: the Report's Project (already admitted to the viewer by `why`), where
   * the principal's own read of that Project (`projectRead`, the evaluator's
   * verdict) survives `clipWhyVerdicts` for this viewer. A Project read that
   * rests only on rows hidden from the viewer backs nothing.
   */
  private async projectReportReadEdge(
    ctx: MapViewerContext,
    principalNode: MapNodeDTO,
    reportId: string,
    projectId: string,
    projectRead: ActionVerdict[],
    ownRowsInert: boolean,
  ): Promise<WhyCandidateEdge | null> {
    const projectNominating = await this.visibleNominatingEdges(ctx, principalNode, 'project', projectId, ownRowsInert);
    if (clipWhyVerdicts(isRootLoginSession(ctx.viewer), projectRead, projectNominating).length === 0) return null;
    return {
      edge: {
        source: 'project-report-read',
        edgeId: `report-of:project:${projectId}->report:${reportId}`,
        fromNodeId: `project:${projectId}`,
        toNodeId: `report:${reportId}`,
        label: 'Report of a Project the principal may read',
      },
      matchesBasis: (b) => b === 'project-report-read',
      backs: (basis, action) => basis === 'project-report-read' && action === 'read',
    };
  }

  /**
   * GET /access-map/simulate — root login session ONLY.
   * Executes inside `BEGIN TRANSACTION READ ONLY` with `pg_try_advisory_xact_lock`
   * atomic 1-concurrent-run-per-caller cap and `SIMULATE_PAGE_LIMIT = 24`.
   * ONLY function in AccessMapService calling `verdictWithAssumedMembership`.
   */
  async simulate(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    group: { groupId: string; name: string };
    tier: 'use' | 'edit';
    candidate: { principalId: string | null; label: string; template: 'account' | 'standard' };
    deltas: Array<{
      object: { type: ExplorerObjectType; id: string };
      action: AuthorizationAction;
      before: boolean;
      after: boolean;
      outcome: 'new' | 'already_held' | 'none';
      basesAfter: string[];
    }>;
    nextCursor: string | null;
    semantics: string;
    evaluatedAt: string;
  }> {
    const { viewer } = ctx;
    if (!viewer.loginSession) {
      throw new AccessMapError(403, 'LOGIN_SESSION_REQUIRED', 'Permission simulation requires a login session');
    }
    if (!viewer.root) {
      throw new AccessMapError(403, 'ROOT_SESSION_REQUIRED', 'Permission simulation requires a root login session');
    }

    rejectUnknownParams(rawQuery, ['groupId', 'tier', 'candidateId', 'object', 'cursor', 'limit']);

    const groupIdRaw = rawQuery.groupId;
    if (typeof groupIdRaw !== 'string' || !UUID.test(groupIdRaw)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'groupId must be a full UUID');
    }
    const groupId = groupIdRaw.toLowerCase();

    const tierRaw = rawQuery.tier ?? 'use';
    if (tierRaw !== 'use' && tierRaw !== 'edit') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'tier must be use or edit');
    }
    const tier: 'use' | 'edit' = tierRaw;

    let candidateId: string | undefined;
    if (rawQuery.candidateId !== undefined && rawQuery.candidateId !== '') {
      if (typeof rawQuery.candidateId !== 'string' || !UUID.test(rawQuery.candidateId)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId must be a full UUID');
      }
      candidateId = rawQuery.candidateId.toLowerCase();
    }

    const explicitObject = rawQuery.object !== undefined && rawQuery.object !== ''
      ? parseNodeId(rawQuery.object)
      : null;
    if (explicitObject && !isExplorerObjectKind(explicitObject.kind)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'object must be an explorer object <type>:<uuid>');
    }

    const limit = parseLimit(rawQuery.limit, SIMULATE_PAGE_LIMIT);
    const afterKey = decodeCursor(rawQuery.cursor);
    const callerId = viewer.actor.principalId ?? viewer.actor.handle;

    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      const lockRes = await client.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended('access_map_simulate:' || $1, 0)) AS acquired`,
        [callerId],
      );
      if (lockRes.rows[0]?.acquired !== true) {
        await client.query('ROLLBACK');
        throw new AccessMapError(429, 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT', 'Only one permission simulation may run at a time per caller');
      }

      const grpRes = await client.query(
        `SELECT g.id::text AS id, g.name FROM groups g JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active' WHERE g.id = $1::uuid LIMIT 1`,
        [groupId],
      );
      if (!grpRes.rows[0]) {
        throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Group not found');
      }
      const groupName = String(grpRes.rows[0].name);

      let candidateActor: AuthorizationActor;
      let candidateMeta: { principalId: string | null; label: string; template: 'account' | 'standard' };
      if (candidateId) {
        const cRow = (await client.query(
          `SELECT id::text AS id, handle, display_name, kind, status, parent_principal_id, legacy_identity
             FROM principals WHERE id = $1::uuid LIMIT 1`,
          [candidateId],
        )).rows[0];
        if (!cRow) throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Candidate account not found');
        if (cRow.kind !== 'human' || cRow.status !== 'active' || cRow.parent_principal_id !== null || cRow.legacy_identity === true) {
          throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId must be an active parentless non-legacy human Account');
        }
        const actor = await accessExplorerService.actorFor(candidateId, client);
        if (!actor) throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId could not resolve actor');
        candidateActor = actor;
        candidateMeta = {
          principalId: candidateId,
          label: String(cRow.display_name ?? cRow.handle),
          template: 'account',
        };
      } else {
        candidateActor = {
          principalId: BLANK_SIMULATION_CANDIDATE_ID,
          handle: '__simulate_standard_template__',
          role: 'user',
          scopes: scopesForRole('user'),
          authenticated: true,
          delegation: null,
        };
        candidateMeta = {
          principalId: null,
          label: 'Blank standard Account template',
          template: 'standard',
        };
      }

      let candidateTargets: Array<{ type: ExplorerObjectType; id: string }> = [];
      if (explicitObject) {
        const eType = explicitObject.kind as ExplorerObjectType;
        if (!(await canReadObjectForPage(viewer.actor, eType, explicitObject.rawId, client))) {
          throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Object not found');
        }
        candidateTargets = [{ type: eType, id: explicitObject.rawId }];
      } else {
        candidateTargets = await this.nominateGroupSimulationTargets(groupId, client);
      }

      // Deterministic (type, id) order; cursor & page cap evaluated AFTER page-scope + read gate
      const sorted = [...candidateTargets].sort((a, b) => {
        const ka = `${a.type}:${a.id}`;
        const kb = `${b.type}:${b.id}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      const afterFiltered = afterKey
        ? sorted.filter((t) => `${t.type}:${t.id}` > afterKey)
        : sorted;

      const visiblePage: Array<{ type: ExplorerObjectType; id: string }> = [];
      let hasMore = false;
      for (const target of afterFiltered) {
        const ok = explicitObject ? true : await canReadObjectForPage(viewer.actor, target.type, target.id, client);
        if (!ok) continue;
        if (visiblePage.length === limit) {
          hasMore = true;
          break;
        }
        visiblePage.push(target);
      }
      const nextCursor = hasMore && visiblePage.length > 0
        ? encodeCursor(`${visiblePage[visiblePage.length - 1].type}:${visiblePage[visiblePage.length - 1].id}`)
        : null;

      const assumeMembership: AssumedGroupMembership = {
        groupId,
        tier,
        candidatePrincipalId: candidateActor.principalId!,
        syntheticBlank: !candidateId,
      };

      const deltas: Array<{
        object: { type: ExplorerObjectType; id: string };
        action: AuthorizationAction;
        before: boolean;
        after: boolean;
        outcome: 'new' | 'already_held' | 'none';
        basesAfter: string[];
      }> = [];

      for (const target of visiblePage) {
        const beforeVerdicts = candidateId
          ? await accessExplorerService.verdict(candidateActor, target.type, target.id, client)
          : await accessExplorerService.verdict(candidateActor, target.type, target.id, client);
        const afterVerdicts = await accessExplorerService.verdictWithAssumedMembership(
          candidateActor,
          target.type,
          target.id,
          assumeMembership,
          client,
        );
        const beforeSet = new Set(beforeVerdicts.map((v) => v.action));
        const afterMap = new Map(afterVerdicts.map((v) => [v.action, v.sources]));
        for (const action of AUTHORIZATION_ACTIONS) {
          const before = beforeSet.has(action);
          const basesAfter = afterMap.get(action) ?? [];
          const after = afterMap.has(action);
          const outcome: 'new' | 'already_held' | 'none' = after
            ? (before ? 'already_held' : 'new')
            : 'none';
          deltas.push({ object: target, action, before, after, outcome, basesAfter });
        }
      }

      await client.query('COMMIT');
      return {
        group: { groupId, name: groupName },
        tier,
        candidate: candidateMeta,
        deltas,
        nextCursor,
        semantics: ACCESS_MAP_SEMANTICS,
        evaluatedAt: new Date().toISOString(),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async nominateGroupSimulationTargets(
    groupId: string,
    client: Queryable,
  ): Promise<Array<{ type: ExplorerObjectType; id: string }>> {
    const seen = new Map<string, { type: ExplorerObjectType; id: string }>();
    const add = (type: string, id: string | null | undefined) => {
      if (!id || !isExplorerObjectKind(type as MapNodeKind)) return;
      const t = type as ExplorerObjectType;
      const norm = id.toLowerCase();
      seen.set(`${t}:${norm}`, { type: t, id: norm });
    };

    // 1. Direct Group grants (exact & project-inherited tasks)
    const grants = await client.query(
      `SELECT resource_type, resource_id::text AS resource_id FROM grants
        WHERE grantee_type = 'group' AND grantee_id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW())`,
      [groupId],
    );
    for (const g of grants.rows) {
      if (g.resource_id) {
        add(String(g.resource_type), String(g.resource_id));
        if (g.resource_type === 'project') {
          const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE project_id = $1::uuid AND status <> 'archived'`, [g.resource_id]);
          for (const t of tasks.rows) add('task', String(t.id));
        }
      } else if (isExplorerObjectKind(String(g.resource_type) as MapNodeKind)) {
        const ids = await this.listCandidateObjectIdsForTx(String(g.resource_type) as ExplorerObjectType, null, client);
        for (const id of ids) add(String(g.resource_type), id);
      }
    }

    // 2. Published profile assignments on Group
    const profs = await client.query(
      `SELECT apr.resource_type, apr.selector_form, apr.selector_ids
         FROM access_profile_assignments apa
         JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
         JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
        WHERE apa.assignee_type = 'group' AND apa.assignee_id = $1::uuid`,
      [groupId],
    );
    for (const r of profs.rows) {
      const rType = String(r.resource_type);
      const ids: string[] = Array.isArray(r.selector_ids) ? r.selector_ids.map(String) : [];
      if (r.selector_form === 'exact') {
        for (const id of ids) add(rType, id);
      } else if (r.selector_form === 'all-in-project' && rType === 'task' && ids.length > 0) {
        const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE project_id = ANY($1::uuid[]) AND status <> 'archived'`, [ids]);
        for (const t of tasks.rows) add('task', String(t.id));
      } else if (isExplorerObjectKind(rType as MapNodeKind)) {
        const cIds = await this.listCandidateObjectIdsForTx(rType as ExplorerObjectType, null, client);
        for (const id of cIds) add(rType, id);
      }
    }

    // 3. Object-role grants on Group
    const orgs = await client.query(
      `SELECT object_type, object_id::text AS object_id FROM object_role_grants
        WHERE subject_type = 'group' AND subject_id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW())`,
      [groupId],
    );
    for (const o of orgs.rows) {
      add(String(o.object_type), String(o.object_id));
      if (o.object_type === 'project') {
        const phases = await client.query(`SELECT id::text AS id FROM phases WHERE project_id = $1::uuid AND status <> 'archived' AND NOT restricted_access`, [o.object_id]);
        for (const ph of phases.rows) add('phase', String(ph.id));
        const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE project_id = $1::uuid AND status <> 'archived'`, [o.object_id]);
        for (const t of tasks.rows) add('task', String(t.id));
      } else if (o.object_type === 'phase') {
        const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE phase_id = $1::uuid AND status <> 'archived'`, [o.object_id]);
        for (const t of tasks.rows) add('task', String(t.id));
      }
    }

    // 4. Objects owned by Group
    const owned = await client.query(
      `(SELECT 'project'::text AS type, id::text AS id FROM projects WHERE owner_principal_id = $1::uuid AND status = 'active')
       UNION ALL (SELECT 'phase', ph.id::text FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE p.owner_principal_id = $1::uuid AND p.status = 'active' AND ph.status <> 'archived')
       UNION ALL (SELECT 'task', t.id::text FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE (t.account_owner_principal_id = $1::uuid OR p.owner_principal_id = $1::uuid) AND t.status <> 'archived')
       UNION ALL (SELECT 'report', id::text FROM reports WHERE account_owner_principal_id = $1::uuid AND deleted_at IS NULL AND status <> 'archived')
       UNION ALL (SELECT 'skill', id::text FROM skills WHERE owner_principal_id = $1::uuid)
       UNION ALL (SELECT 'blueprint', id::text FROM blueprints WHERE owner_principal_id = $1::uuid)`,
      [groupId],
    );
    for (const row of owned.rows) add(String(row.type), String(row.id));

    return [...seen.values()];
  }

  /**
   * GET /access-map/person-card (AM2-4, §5 / E1266): read-only person card for
   * a non-administrator (or any principals:read caller). Exposes ONLY the
   * person's name, kind, Groups shared with the viewer (intersection of
   * memberships), and canonical map link — never other Groups, grants, or roles.
   * Hidden, inactive, or unconnected principals answer the concealed 404.
   */
  async personCard(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    options: NeighboursOptions = {},
  ): Promise<{
    person: AccessMapPersonCardDTO;
    evaluatedAt: string;
    semantics: string;
  }> {
    rejectUnknownParams(rawQuery, ['node']);
    const seed = parseNodeId(rawQuery.node);
    if (seed.kind !== 'account' && seed.kind !== 'connector' && seed.kind !== 'agent') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_NODE_KIND', 'person-card requires an account, connector, or agent node');
    }
    const startedAt = Date.now();
    const hardDeadline = startedAt + (options.hardBudgetMs ?? options.budgetMs ?? ACCESS_MAP_HARD_TIME_BUDGET_MS);
    const overBudget = (): boolean => Date.now() > hardDeadline;
    if (overBudget()) throw accessMapTimeout();

    const epoch = options.bypassCache ? null : await this.readAuthorityEpoch();
    const cacheKey = epoch !== null
      ? buildAccessMapCacheKey({
        endpoint: 'person-card',
        epoch,
        viewer: ctx.viewer,
        flags: this.cacheFlagsDigest(),
        seedNodeId: seed.nodeId,
        seedKind: seed.kind,
        queryPart: '',
      })
      : null;
    if (cacheKey) {
      const cached = this.responseCache.get(cacheKey) as { person: AccessMapPersonCardDTO; evaluatedAt: string; semantics: string } | undefined;
      if (cached) {
        const freshSeed = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
        if (freshSeed) {
          return {
            person: {
              ...cached.person,
              label: freshSeed.label,
            },
            evaluatedAt: cached.evaluatedAt,
            semantics: cached.semantics,
          };
        }
        this.responseCache.delete(cacheKey);
      }
    }

    const seedNode = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
    if (!seedNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }
    if (overBudget()) throw accessMapTimeout();

    let sharedGroups: Array<{ id: string; name: string }> = [];
    const viewerPrincipalId = ctx.viewer.actor.principalId;
    if (viewerPrincipalId) {
      const res = await pool.query(
        `SELECT g.id::text AS id, g.name
           FROM groups g
           JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'
           JOIN group_members gm_viewer
             ON gm_viewer.group_id = g.id AND gm_viewer.account_principal_id = $1::uuid
           JOIN group_members gm_target
             ON gm_target.group_id = g.id AND gm_target.account_principal_id = $2::uuid
          ORDER BY lower(g.name) ASC, g.id ASC`,
        [viewerPrincipalId, seed.rawId],
      );
      sharedGroups = res.rows.map((r: any) => ({ id: String(r.id), name: String(r.name) }));
    }

    const answer = {
      person: {
        id: seedNode.id,
        kind: seed.kind as 'account' | 'connector' | 'agent',
        label: seedNode.label,
        sharedGroups,
        mapPath: `/access-map?node=${encodeURIComponent(seedNode.id)}`,
      },
      evaluatedAt: new Date().toISOString(),
      semantics: 'read_only_person_card',
    };
    if (cacheKey) {
      this.responseCache.set(cacheKey, answer);
    }
    return answer;
  }

  /**
   * GET /access-map/path — complete-or-nothing bounded shortest paths between two
   * admitted nodes in `access` (directed authority chain, verdict-confirmed for
   * principal->object) or `relation` (undirected admitted map edges) mode.
   * All bounds (depth <= 6, <= 500 admitted neighbours per node, <= 500 expanded
   * admitted nodes) operate strictly AFTER admission (P1, P2, P3, R1-R5).
   */
  async path(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    options: { budgetMs?: number; hardBudgetMs?: number } = {},
  ): Promise<AccessMapPathResponse> {
    rejectUnknownParams(rawQuery, ['from', 'to', 'mode', 'action', 'limit']);
    const fromParsed = parseNodeId(rawQuery.from);
    const toParsed = parseNodeId(rawQuery.to);
    const rawMode = rawQuery.mode === undefined ? 'relation' : String(rawQuery.mode);
    if (rawMode !== 'access' && rawMode !== 'relation') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'mode must be access or relation');
    }
    const mode: AccessMapPathMode = rawMode;

    const actionFilter = rawQuery.action !== undefined && rawQuery.action !== ''
      ? (String(rawQuery.action) as AuthorizationAction)
      : undefined;
    if (actionFilter && !(AUTHORIZATION_ACTIONS as readonly string[]).includes(actionFilter)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Invalid action: ${actionFilter}`);
    }
    const pathLimit = parseLimit(rawQuery.limit, ACCESS_MAP_PATH_LIMIT, 3);
    const startedAt = Date.now();
    const hardBudgetMs = options.hardBudgetMs ?? options.budgetMs ?? ACCESS_MAP_HARD_TIME_BUDGET_MS;
    const hardDeadline = startedAt + hardBudgetMs;
    const softDeadline = startedAt + Math.min(ACCESS_MAP_PATH_SOFT_TIME_BUDGET_MS, hardBudgetMs);
    const overBudget = (): boolean => Date.now() > hardDeadline;

    const [fromNode, toNode] = await Promise.all([
      this.loadAdmittedNode(ctx, fromParsed.kind, fromParsed.rawId),
      this.loadAdmittedNode(ctx, toParsed.kind, toParsed.rawId),
    ]);
    if (!fromNode || !toNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }

    const isPrincipalKind = (k: MapNodeKind): boolean => k === 'account' || k === 'connector' || k === 'agent';
    const backwardFirstAccess = mode === 'access' && isPrincipalKind(fromParsed.kind) && !isPrincipalKind(toParsed.kind);
    const backwardCleanStopEligible = mode === 'access' && SYMMETRIC_EXPLORER_TARGETS.has(toParsed.kind);
    const relationPrincipalToSymmetricTarget =
      mode === 'relation' && isPrincipalKind(fromParsed.kind) && SYMMETRIC_EXPLORER_TARGETS.has(toParsed.kind);
    const preferSmallBackwardRelation =
      mode === 'relation' && isPrincipalKind(fromParsed.kind) && !isPrincipalKind(toParsed.kind);
    const forwardCleanStopEligible =
      !isPrincipalKind(fromParsed.kind)
      && SYMMETRIC_EXPLORER_TARGETS.has(fromParsed.kind)
      && (mode === 'access' || SYMMETRIC_EXPLORER_TARGETS.has(toParsed.kind));
    let forwardTruncated = false;
    let backwardTruncated = false;
    if (mode === 'access') {
      if (isPrincipalKind(fromParsed.kind) && !(await mayDiscloseMapAuthority(ctx.viewer, fromParsed.rawId))) {
        throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
      }
      if (isPrincipalKind(toParsed.kind) && !(await mayDiscloseMapAuthority(ctx.viewer, toParsed.rawId))) {
        throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
      }
    }

    const projection: 'root' | 'self' | 'directory' = isRootLoginSession(ctx.viewer)
      ? 'root'
      : ((isPrincipalKind(fromParsed.kind) && (await mayDiscloseMapAuthority(ctx.viewer, fromParsed.rawId)))
          || (isPrincipalKind(toParsed.kind) && (await mayDiscloseMapAuthority(ctx.viewer, toParsed.rawId))))
        ? 'self'
        : 'directory';

    const emptyResponse = (): AccessMapPathResponse => ({
      from: fromNode,
      to: toNode,
      mode,
      action: actionFilter ?? null,
      paths: [],
      message: ACCESS_MAP_NO_VISIBLE_CONNECTION_MESSAGE,
      bounds: {
        maxDepth: ACCESS_MAP_PATH_MAX_DEPTH,
        maxNeighboursPerNode: ACCESS_MAP_PATH_NEIGHBOUR_CAP,
        maxAdmittedExpansions: ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS,
      },
      projection,
      evaluatedAt: new Date().toISOString(),
      semantics: ACCESS_MAP_SEMANTICS,
    });

    let allowedActions: AuthorizationAction[] | undefined;
    if (mode === 'access' && isPrincipalKind(fromParsed.kind)) {
      const targetActor = fromParsed.rawId === ctx.viewer.actor.principalId
        ? ctx.viewer.actor
        : await accessExplorerService.actorFor(fromParsed.rawId);
      if (!targetActor) {
        return emptyResponse();
      }
      if (isExplorerObjectKind(toParsed.kind)) {
        const verdicts = await accessExplorerService.verdict(targetActor, toParsed.kind, toParsed.rawId);
        const permitted = verdicts
          .filter((v) => !actionFilter || v.action === actionFilter)
          .map((v) => v.action);
        if (permitted.length === 0) {
          return emptyResponse();
        }
        allowedActions = permitted;
      } else if (toParsed.kind === 'tool-area') {
        const areaOk = await toolRegistryService.isAreaAllowedForActor(pool, targetActor, toParsed.rawId as ToolArea);
        if (!areaOk) {
          return emptyResponse();
        }
        allowedActions = ['use' as AuthorizationAction];
      }
    }

    if (fromNode.id === toNode.id) {
      return {
        from: fromNode,
        to: toNode,
        mode,
        action: actionFilter ?? null,
        paths: [{ nodes: [fromNode], edges: [], length: 0, hops: [], ...(allowedActions ? { actions: allowedActions } : {}) }],
        message: null,
        bounds: {
          maxDepth: ACCESS_MAP_PATH_MAX_DEPTH,
          maxNeighboursPerNode: ACCESS_MAP_PATH_NEIGHBOUR_CAP,
          maxAdmittedExpansions: ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS,
        },
        projection,
        evaluatedAt: new Date().toISOString(),
        semantics: ACCESS_MAP_SEMANTICS,
      };
    }

    const reportsProjectReadEnabled = authorizationService.isReportsProjectAccessEnabled('sqlCondition');
    const isAuthorityEdgeAllowed = (edge: MapEdgeDTO): boolean => {
      if (mode === 'relation') return true;
      switch (edge.kind) {
        case 'member-of':
        case 'owns':
        case 'profile-assignee':
        case 'inherits':
        case 'tool-audience':
        case 'minted-under':
        case 'board-wide':
          return true;
        case 'object-role':
          return true;
        case 'holds-grant': {
          if (actionFilter && typeof edge.attrs.verb === 'string') {
            const v = edge.attrs.verb as GrantVerb;
            return grantAllows(v, actionFilter) || inheritedProjectGrantAllows(v, actionFilter);
          }
          return true;
        }
        case 'steward-of':
          return edge.to === toNode.id;
        case 'report-of':
          return reportsProjectReadEnabled && edge.from.startsWith('project:') && edge.to.startsWith('report:');
        case 'parent':
          return toParsed.kind !== 'account' && isPrincipalKind(toParsed.kind);
        case 'knowledge-attached':
          return (toParsed.kind === 'knowledge-source' || toParsed.kind === 'knowledge-compartment')
            && edge.attrs.edgeRole !== 'compartment';
        default:
          return false;
      }
    };

    type TraversalDir = 'forward' | 'backward' | 'both';
    const hasClassEndpoint = fromParsed.kind === 'class' || toParsed.kind === 'class';
    const wantForPath = (kind: MapEdgeKind): boolean => {
      if (kind === 'board-wide' && !hasClassEndpoint) return false;
      if (mode === 'relation') return true;
      switch (kind) {
        case 'member-of':
        case 'owns':
        case 'profile-assignee':
        case 'inherits':
        case 'tool-audience':
        case 'minted-under':
        case 'board-wide':
        case 'object-role':
        case 'holds-grant':
        case 'steward-of':
          return true;
        case 'report-of':
          return reportsProjectReadEnabled;
        case 'parent':
          return toParsed.kind !== 'account' && isPrincipalKind(toParsed.kind);
        case 'knowledge-attached':
          return toParsed.kind === 'knowledge-source' || toParsed.kind === 'knowledge-compartment';
        default:
          return false;
      }
    };

    const nodeCache = new Map<string, MapNodeDTO>([[fromNode.id, fromNode], [toNode.id, toNode]]);
    const deniedNodeSet = new Set<string>();
    const pathMemo = this.createPathMemo();
    const adjCache = new Map<string, { edges: Array<{ edge: MapEdgeDTO; peer: MapNodeDTO }>; truncated: boolean }>();
    const foundPaths: AccessMapPathItem[] = [];
    const overSoftBudget = (): boolean => foundPaths.length >= 1 && Date.now() > softDeadline;

    type PathCandidate = {
      edge: MapEdgeDTO;
      key: string;
      peerId: string;
      peer: MapNodeDTO | null;
      pending: { kind: MapNodeKind; rawId: string } | null;
      admitted: boolean;
      sqlAdmitted?: boolean;
    };

    const admitCandidateChunk = async (chunk: ReadonlyArray<PathCandidate>): Promise<void> => {
      const sqlItems: Array<{ index: number; entry: PathCandidate; kind: ExplorerObjectType; rawId: string }> = [];
      const nonSqlEntries: PathCandidate[] = [];
      const uniqueNonSql = new Map<string, { kind: MapNodeKind; rawId: string }>();
      chunk.forEach((entry, index) => {
        if (!entry.pending) return;
        const cachedPeer = nodeCache.get(entry.peerId);
        if (cachedPeer) {
          entry.peer = cachedPeer;
          entry.admitted = true;
          return;
        }
        if (deniedNodeSet.has(entry.peerId)) {
          entry.peer = null;
          entry.admitted = false;
          return;
        }
        if (entry.sqlAdmitted && isExplorerObjectKind(entry.pending.kind)) {
          sqlItems.push({ index, entry, kind: entry.pending.kind, rawId: entry.pending.rawId });
          return;
        }
        nonSqlEntries.push(entry);
        const k = `${entry.pending.kind}:${entry.pending.rawId}`;
        if (!uniqueNonSql.has(k)) uniqueNonSql.set(k, entry.pending);
      });

      const [sqlMap, nonSqlMap] = await Promise.all([
        sqlItems.length > 0
          ? this.confirmAndLoadSqlAdmittedObjectBatch(
              ctx,
              sqlItems.map((it) => ({ kind: it.kind, rawId: it.rawId })),
            )
          : Promise.resolve(new Map<string, MapNodeDTO>()),
        uniqueNonSql.size > 0
          ? this.loadAdmittedPathPeersBatch(ctx, [...uniqueNonSql.values()], pathMemo)
          : Promise.resolve(new Map<string, MapNodeDTO | null>()),
      ]);

      for (const entry of nonSqlEntries) {
        if (!entry.pending) continue;
        const node = nonSqlMap.get(`${entry.pending.kind}:${entry.pending.rawId}`) ?? null;
        entry.peer = node;
        entry.admitted = node !== null;
        if (node) nodeCache.set(node.id, node);
        else deniedNodeSet.add(entry.peerId);
      }

      for (const it of sqlItems) {
        const node = sqlMap.get(`${it.kind}:${it.rawId}`) ?? null;
        it.entry.peer = node;
        it.entry.admitted = node !== null;
        if (node) nodeCache.set(node.id, node);
        else deniedNodeSet.add(it.entry.peerId);
      }
    };

    // High-fanout containment/report edges sort after authority/hierarchy edges so 500+ tasks never starve grants/roles.
    const candidateEdgeBucket = (edge: MapEdgeDTO): number => (
      edge.kind === 'contains' || edge.kind === 'report-of' || edge.kind === 'skill-attached' ? 1 : 0
    );

    const isDeferredBulkCandidate = (
      seed: ReturnType<typeof parseNodeId>,
      edge: MapEdgeDTO,
      peerKind: MapNodeKind,
    ): boolean => {
      if (mode !== 'relation') return false;
      if ((seed.kind === 'project' || seed.kind === 'phase' || seed.kind === 'task') && edge.from === seed.nodeId) {
        if (edge.kind === 'contains' || edge.kind === 'report-of') return true;
        if (edge.kind === 'skill-attached' && toParsed.kind !== 'skill' && fromParsed.kind !== 'skill') return true;
      }
      if (
        isPrincipalKind(seed.kind)
        && edge.kind === 'owns'
        && edge.from === seed.nodeId
        && (peerKind === 'report' || peerKind === 'task')
      ) {
        return true;
      }
      return false;
    };

    const expandAdmittedNode = async (
      node: MapNodeDTO,
      dir: TraversalDir,
      side: 'fwd' | 'bwd',
      priorityTargets: ReadonlySet<string>,
      endpointTargetId: string,
      searchMeta: {
        currentDepth: number;
        currentVisited: ReadonlySet<string>;
        ownByNode: ReadonlyMap<string, ReadonlyArray<{ edges: ReadonlyArray<MapEdgeDTO>; visited: ReadonlySet<string> }>>;
        oppositeByNode: ReadonlyMap<string, ReadonlyArray<{ edges: ReadonlyArray<MapEdgeDTO>; visited: ReadonlySet<string> }>>;
        allowDeferredBulk: boolean;
        pathBulkFilter?: PathBulkFilter;
      },
    ): Promise<{ edges: Array<{ edge: MapEdgeDTO; peer: MapNodeDTO }>; truncated: boolean; deferred: PathCandidate[]; bulkFiltered: boolean }> => {
      const seed = parseNodeId(node.id);
      const restrictPrincipalForward = backwardFirstAccess && side === 'fwd' && isPrincipalKind(seed.kind) && !backwardTruncated;
      const cacheKey = `${side}:${dir}:${restrictPrincipalForward ? 'restricted' : 'full'}:${searchMeta.allowDeferredBulk ? 'fullbulk' : 'struct'}:${node.id}`;
      const cached = adjCache.get(cacheKey);
      if (cached) return { ...cached, deferred: [], bulkFiltered: false };
      if (overSoftBudget()) return { edges: [], truncated: true, deferred: [], bulkFiltered: false };
      if (overBudget()) throw accessMapTimeout();

      const keyOf = (edge: MapEdgeDTO): string => `${edge.kind}|${edge.from}|${edge.to}|${edge.id}`;
      const candidates: PathCandidate[] = [];
      const seenCandidateEdges = new Set<string>();
      let suppressedByGuard = false;
      let rawCandidateCount = 0;

      const isKnowledgeOrToolTarget =
        toParsed.kind === 'tool'
        || toParsed.kind === 'tool-area'
        || toParsed.kind === 'knowledge-source'
        || toParsed.kind === 'knowledge-compartment';
      const wantForExpand = (kind: MapEdgeKind): boolean => {
        if (!wantForPath(kind)) return false;
        if (!restrictPrincipalForward) return true;
        if (kind === 'contains' || kind === 'report-of' || kind === 'skill-attached') {
          suppressedByGuard = true;
          return false;
        }
        if (kind === 'inherits') {
          if (seed.kind === 'agent') return true;
          suppressedByGuard = true;
          return false;
        }
        if (kind === 'owns' || kind === 'object-role' || kind === 'tool-audience' || kind === 'knowledge-attached') {
          if (isKnowledgeOrToolTarget || backwardTruncated) return true;
          suppressedByGuard = true;
          return false;
        }
        return true;
      };

      const prefilterEdge = (edge: MapEdgeDTO): { peerId: string; peerKind: MapNodeKind; peerRawId: string } | null => {
        const matchesDir = dir === 'forward'
          ? edge.from === node.id
          : dir === 'backward'
            ? edge.to === node.id
            : (edge.from === node.id || edge.to === node.id);
        if (!matchesDir) return null;
        if (side === 'bwd' && edge.kind === 'tool-audience' && edge.attrs?.mode === 'everyone' && edge.to !== toNode.id) {
          return null;
        }
        if (!isAuthorityEdgeAllowed(edge)) return null;
        let parsedFrom: ReturnType<typeof parseNodeId>;
        let parsedTo: ReturnType<typeof parseNodeId>;
        try {
          parsedFrom = parseNodeId(edge.from);
          parsedTo = parseNodeId(edge.to);
        } catch {
          return null;
        }
        const parsedPeer = edge.from === node.id ? parsedTo : parsedFrom;
        if (parsedPeer.kind === 'class' && parsedPeer.nodeId !== toNode.id && !(dir === 'backward' && parsedPeer.nodeId === fromNode.id)) {
          return null;
        }
        if (restrictPrincipalForward) {
          const isAgentBoundTask = seed.kind === 'agent' && edge.kind === 'inherits';
          const matchesTargetOrBackward = edge.to === toNode.id || priorityTargets.has(edge.to);
          if (!PRINCIPAL_FORWARD_STRUCTURAL_EDGES.has(edge.kind) && !isAgentBoundTask && !matchesTargetOrBackward) {
            suppressedByGuard = true;
            return null;
          }
        }
        return { peerId: parsedPeer.nodeId, peerKind: parsedPeer.kind, peerRawId: parsedPeer.rawId };
      };

      const pushEdgeWithEndpoint = async (
        edge: MapEdgeDTO,
        peerKind: MapNodeKind,
        peerRawId: string,
        sqlAdmitted = false,
      ): Promise<void> => {
        rawCandidateCount += 1;
        if (overSoftBudget()) {
          suppressedByGuard = true;
          return;
        }
        if (overBudget()) throw accessMapTimeout();
        const valid = prefilterEdge(edge);
        if (!valid) return;
        if (seenCandidateEdges.has(edge.id)) return;
        seenCandidateEdges.add(edge.id);

        const cachedPeer = nodeCache.get(valid.peerId);
        if (cachedPeer) {
          candidates.push({
            edge,
            key: keyOf(edge),
            peerId: valid.peerId,
            peer: cachedPeer,
            pending: null,
            admitted: true,
          });
          return;
        }

        candidates.push({
          edge,
          key: keyOf(edge),
          peerId: valid.peerId,
          peer: null,
          pending: { kind: peerKind, rawId: peerRawId },
          admitted: false,
          sqlAdmitted,
        });
      };

      const pushStandaloneEdge = (edge: MapEdgeDTO, peer: MapNodeDTO | null = null): void => {
        if (!peer) return;
        rawCandidateCount += 1;
        const valid = prefilterEdge(edge);
        if (!valid) return;
        if (seenCandidateEdges.has(edge.id)) return;
        seenCandidateEdges.add(edge.id);
        candidates.push({ edge, key: keyOf(edge), peerId: peer.id, peer, pending: null, admitted: true });
      };

      const useBulkPushdown =
        !searchMeta.allowDeferredBulk
        && Boolean(searchMeta.pathBulkFilter)
        && this.collectNeighbours === AccessMapService.prototype.collectNeighbours
        && (isPrincipalKind(seed.kind) || seed.kind === 'project' || seed.kind === 'phase' || seed.kind === 'task');
      await this.collectNeighbours(ctx, seed, node, wantForExpand, pushEdgeWithEndpoint, pushStandaloneEdge, {
        afterKey: null,
        windowLimit: ACCESS_MAP_PATH_NEIGHBOUR_CAP,
        direction: dir === 'forward' ? 'out' : dir === 'backward' ? 'in' : null,
        pathMemo,
        ...(useBulkPushdown ? { pathBulkFilter: searchMeta.pathBulkFilter } : {}),
      });
      if (mode === 'access' && dir !== 'backward' && !backwardFirstAccess && (seed.kind === 'project' || seed.kind === 'phase')) {
        await this.collectDownwardInheritsForPath(
          ctx.viewer.actor,
          seed.kind,
          seed.nodeId,
          seed.rawId,
          pushEdgeWithEndpoint,
          ACCESS_MAP_PATH_NEIGHBOUR_CAP,
        );
      }
      if (!overSoftBudget() && overBudget()) throw accessMapTimeout();

      candidates.sort((a, b) => {
        const aTier = a.peerId === endpointTargetId ? 0 : priorityTargets.has(a.peerId) ? 1 : 2;
        const bTier = b.peerId === endpointTargetId ? 0 : priorityTargets.has(b.peerId) ? 1 : 2;
        if (aTier !== bTier) return aTier - bTier;
        if (aTier === 2) {
          const aBucket = candidateEdgeBucket(a.edge);
          const bBucket = candidateEdgeBucket(b.edge);
          if (aBucket !== bBucket) return aBucket - bBucket;
        }
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

      const priorityCandidates: PathCandidate[] = [];
      const nonDeferredCandidates: PathCandidate[] = [];
      const deferredCandidates: PathCandidate[] = [];
      for (const entry of candidates) {
        if (entry.peerId === endpointTargetId || priorityTargets.has(entry.peerId)) {
          priorityCandidates.push(entry);
          continue;
        }
        const entryKind = entry.pending?.kind ?? (entry.peer ? parseNodeId(entry.peer.id).kind : parseNodeId(entry.peerId).kind);
        if (!searchMeta.allowDeferredBulk && isDeferredBulkCandidate(seed, entry.edge, entryKind)) {
          if (!searchMeta.currentVisited.has(entry.peerId) && !searchMeta.ownByNode.has(entry.peerId)) {
            deferredCandidates.push(entry);
          }
          continue;
        }
        nonDeferredCandidates.push(entry);
      }

      const admittedOut: Array<{ edge: MapEdgeDTO; peer: MapNodeDTO }> = [];
      const seenEdgeIds = new Set<string>();
      const canCompletePriorityMatch = (peerId: string): boolean => {
        if (searchMeta.currentVisited.has(peerId)) return false;
        const nextDepth = searchMeta.currentDepth + 1;
        if (nextDepth > ACCESS_MAP_PATH_MAX_DEPTH) return false;
        if (peerId === endpointTargetId) return true;
        const oppStates = searchMeta.oppositeByNode.get(peerId);
        if (!oppStates) return false;
        return oppStates.some((opp) => {
          if (nextDepth + opp.edges.length > ACCESS_MAP_PATH_MAX_DEPTH) return false;
          for (const id of opp.visited) {
            if (id !== peerId && searchMeta.currentVisited.has(id)) return false;
          }
          return true;
        });
      };

      let examinedCandidates = 0;
      let softBudgetCut = false;
      let priorityShortCircuited = false;

      // Universal tier-0 / tier-1 admission pass before admitting any tier-2 edges.
      for (let i = 0; i < priorityCandidates.length && admittedOut.length < ACCESS_MAP_PATH_NEIGHBOUR_CAP; i += ACCESS_MAP_PATH_ADMISSION_CHUNK) {
        if (overSoftBudget()) {
          softBudgetCut = true;
          break;
        }
        if (overBudget()) throw accessMapTimeout();
        const chunk = priorityCandidates.slice(i, i + ACCESS_MAP_PATH_ADMISSION_CHUNK);
        examinedCandidates += chunk.length;
        await admitCandidateChunk(chunk);
        for (const entry of chunk) {
          if (!entry.admitted || !entry.peer) continue;
          if (seenEdgeIds.has(entry.edge.id)) continue;
          seenEdgeIds.add(entry.edge.id);
          nodeCache.set(entry.peer.id, entry.peer);
          admittedOut.push({ edge: entry.edge, peer: entry.peer });
          if (admittedOut.length >= ACCESS_MAP_PATH_NEIGHBOUR_CAP) break;
        }
        const completePriorityMatches = admittedOut.filter((item) => canCompletePriorityMatch(item.peer.id));
        const hasMorePriority = i + ACCESS_MAP_PATH_ADMISSION_CHUNK < priorityCandidates.length;
        if (
          completePriorityMatches.length >= pathLimit
          || (!hasMorePriority && completePriorityMatches.length >= 1)
        ) {
          priorityShortCircuited = true;
          break;
        }
      }

      if (!priorityShortCircuited && !softBudgetCut) {
        for (let i = 0; i < nonDeferredCandidates.length && admittedOut.length < ACCESS_MAP_PATH_NEIGHBOUR_CAP; i += ACCESS_MAP_PATH_ADMISSION_CHUNK) {
          if (overSoftBudget()) {
            softBudgetCut = true;
            break;
          }
          if (overBudget()) throw accessMapTimeout();
          const chunk = nonDeferredCandidates.slice(i, i + ACCESS_MAP_PATH_ADMISSION_CHUNK);
          examinedCandidates += chunk.length;
          await admitCandidateChunk(chunk);
          for (const entry of chunk) {
            if (!entry.admitted || !entry.peer) continue;
            if (seenEdgeIds.has(entry.edge.id)) continue;
            seenEdgeIds.add(entry.edge.id);
            nodeCache.set(entry.peer.id, entry.peer);
            admittedOut.push({ edge: entry.edge, peer: entry.peer });
            if (admittedOut.length >= ACCESS_MAP_PATH_NEIGHBOUR_CAP) break;
          }
        }
      }

      const activeCandidateTotal = priorityCandidates.length + nonDeferredCandidates.length;
      const truncated =
        suppressedByGuard
        || softBudgetCut
        || priorityShortCircuited
        || (searchMeta.allowDeferredBulk && rawCandidateCount >= ACCESS_MAP_PATH_NEIGHBOUR_CAP)
        || (!searchMeta.allowDeferredBulk && nonDeferredCandidates.length >= ACCESS_MAP_PATH_NEIGHBOUR_CAP)
        || activeCandidateTotal > examinedCandidates;
      const result = { edges: admittedOut, truncated };
      if (!priorityShortCircuited) {
        adjCache.set(cacheKey, result);
      }
      return { ...result, deferred: deferredCandidates, bulkFiltered: useBulkPushdown && !priorityShortCircuited };
    };

    type SearchState = {
      node: MapNodeDTO;
      nodes: MapNodeDTO[];
      edges: MapEdgeDTO[];
      visited: Set<string>;
    };

    const forwardDir: TraversalDir = mode === 'access' ? 'forward' : 'both';
    const backwardDir: TraversalDir = mode === 'access' ? 'backward' : 'both';

    let forwardLayer: SearchState[] = [{
      node: fromNode,
      nodes: [fromNode],
      edges: [],
      visited: new Set([fromNode.id]),
    }];
    let backwardLayer: SearchState[] = [{
      node: toNode,
      nodes: [toNode],
      edges: [],
      visited: new Set([toNode.id]),
    }];
    const forwardByNode = new Map<string, SearchState[]>([[fromNode.id, [forwardLayer[0]]]]);
    const backwardByNode = new Map<string, SearchState[]>([[toNode.id, [backwardLayer[0]]]]);
    const visitCountsFwd = new Map<string, number>([[fromNode.id, 1]]);
    const visitCountsBwd = new Map<string, number>([[toNode.id, 1]]);
    const seenSignatures = new Set<string>();
    let expandedAdmittedNodes = 0;

    const stitchPaths = (left: SearchState, right: SearchState, meetNodeId: string): void => {
      if (left.edges.length + right.edges.length > ACCESS_MAP_PATH_MAX_DEPTH) return;
      for (const id of right.visited) {
        if (id !== meetNodeId && left.visited.has(id)) return;
      }
      const stitchedNodes = [...left.nodes, ...right.nodes.slice(0, -1).reverse()];
      const stitchedEdges = [...left.edges, ...[...right.edges].reverse()];
      const sig = stitchedEdges.map((e) => e.id).join('|');
      if (seenSignatures.has(sig)) return;
      seenSignatures.add(sig);
      foundPaths.push({
        nodes: stitchedNodes,
        edges: stitchedEdges,
        length: stitchedEdges.length,
        hops: stitchedEdges.map((edge) => describeAccessMapPathHop(edge, { reportsProjectReadEnabled })),
        ...(allowedActions ? { actions: allowedActions } : {}),
      });
    };

    const checkRelationPrincipalAsymmetricFromStart = async (): Promise<void> => {
      if (fromParsed.kind !== 'account') return;
      const startState = forwardByNode.get(fromNode.id)?.[0];
      if (!startState) return;
      const matched: Array<{ edge: MapEdgeDTO; peerId: string }> = [];
      const seen = new Set<string>();
      const pushAsym = async (edge: MapEdgeDTO, _peerKind: MapNodeKind, _peerRawId: string): Promise<void> => {
        if (edge.from !== fromNode.id) return;
        if (edge.kind !== 'home-group' && edge.kind !== 'knowledge-attached') return;
        if (!backwardByNode.has(edge.to)) return;
        if (seen.has(edge.id)) return;
        seen.add(edge.id);
        matched.push({ edge, peerId: edge.to });
      };
      await this.collectNeighbours(
        ctx,
        fromParsed,
        fromNode,
        (kind) => kind === 'home-group' || kind === 'knowledge-attached',
        pushAsym,
        (edge) => {
          void pushAsym(edge, 'group', '');
        },
        {
          afterKey: null,
          windowLimit: ACCESS_MAP_PATH_NEIGHBOUR_CAP,
          direction: 'out',
          pathMemo,
        },
      );
      for (const { edge, peerId } of matched) {
        const oppStates = backwardByNode.get(peerId);
        const peerNode = nodeCache.get(peerId);
        if (!oppStates || !peerNode) continue;
        const nextVisited = new Set(startState.visited);
        nextVisited.add(peerNode.id);
        const fwdState: SearchState = {
          node: peerNode,
          nodes: [...startState.nodes, peerNode],
          edges: [...startState.edges, edge],
          visited: nextVisited,
        };
        const orderedOpp = oppStates.length > 1
          ? [...oppStates].sort((a, b) => a.edges.length - b.edges.length)
          : oppStates;
        for (const oppState of orderedOpp) {
          stitchPaths(fwdState, oppState, peerId);
        }
      }
    };

    let allowDeferredBulk = mode !== 'relation';
    let relationPass2 = false;
    type DeferredEdgeEntry = { state: SearchState; side: 'fwd' | 'bwd'; candidate: PathCandidate };
    const deferredExpansions: DeferredEdgeEntry[] = [];
    const skippedBulkStates: Array<{ state: SearchState; side: 'fwd' | 'bwd'; dir: TraversalDir }> = [];
    const seenSkippedBulk = new Set<string>();
    const skipSkillAttachedInPath = toParsed.kind !== 'skill' && fromParsed.kind !== 'skill';

    const buildPathBulkFilter = (oppositeByNode: ReadonlyMap<string, unknown>): PathBulkFilter => {
      const targetsByKind = new Map<MapNodeKind, string[]>();
      for (const nodeId of oppositeByNode.keys()) {
        const parsed = parseNodeId(nodeId);
        const list = targetsByKind.get(parsed.kind);
        if (list) list.push(parsed.rawId);
        else targetsByKind.set(parsed.kind, [parsed.rawId]);
      }
      return { targetsByKind, skipSkillAttached: skipSkillAttachedInPath };
    };

    const collectBulkOnlyForPass2 = async (
      item: { state: SearchState; side: 'fwd' | 'bwd'; dir: TraversalDir },
    ): Promise<DeferredEdgeEntry[]> => {
      const node = item.state.node;
      const seed = parseNodeId(node.id);
      const out: DeferredEdgeEntry[] = [];
      const seen = new Set<string>();
      const pushBulk = async (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted = false): Promise<void> => {
        const matchesDir = item.dir === 'forward'
          ? edge.from === node.id
          : item.dir === 'backward'
            ? edge.to === node.id
            : (edge.from === node.id || edge.to === node.id);
        if (!matchesDir) return;
        if (!isAuthorityEdgeAllowed(edge)) return;
        const peerId = `${peerKind}:${peerRawId}`;
        if (peerId === node.id || item.state.visited.has(peerId)) return;
        if (!isDeferredBulkCandidate(seed, edge, peerKind)) return;
        if (seen.has(edge.id)) return;
        seen.add(edge.id);
        out.push({
          state: item.state,
          side: item.side,
          candidate: {
            edge,
            key: `${edge.kind}|${edge.from}|${edge.to}|${edge.id}`,
            peerId,
            peer: nodeCache.get(peerId) ?? null,
            pending: nodeCache.has(peerId) ? null : { kind: peerKind, rawId: peerRawId },
            admitted: nodeCache.has(peerId),
            sqlAdmitted,
          },
        });
      };
      await this.collectNeighbours(
        ctx,
        seed,
        node,
        wantForPath,
        pushBulk,
        () => undefined,
        {
          afterKey: null,
          windowLimit: ACCESS_MAP_PATH_NEIGHBOUR_CAP,
          direction: item.dir === 'forward' ? 'out' : item.dir === 'backward' ? 'in' : null,
          pathMemo,
          pathBulkFilter: {
            targetsByKind: new Map(),
            skipSkillAttached: skipSkillAttachedInPath,
            onlyBulkArms: true,
          },
        },
      );
      return out;
    };

    const promoteDeferredExpansions = async (): Promise<void> => {
      allowDeferredBulk = true;
      relationPass2 = true;
      adjCache.clear();
      const pendingDeferred = deferredExpansions.splice(0, deferredExpansions.length);
      if (skippedBulkStates.length > 0) {
        const queued = skippedBulkStates.splice(0, skippedBulkStates.length);
        const recovered = await Promise.all(queued.map((s) => collectBulkOnlyForPass2(s)));
        for (const list of recovered) {
          for (const entry of list) pendingDeferred.push(entry);
        }
      }
      if (pendingDeferred.length === 0) return;

      const bySide: Record<'fwd' | 'bwd', DeferredEdgeEntry[]> = { fwd: [], bwd: [] };
      for (const item of pendingDeferred) bySide[item.side].push(item);

      for (const side of ['bwd', 'fwd'] as const) {
        const list = bySide[side];
        if (list.length === 0) continue;
        const ownByNode = side === 'bwd' ? backwardByNode : forwardByNode;
        const oppositeByNode = side === 'bwd' ? forwardByNode : backwardByNode;
        const ownVisitCounts = side === 'bwd' ? visitCountsBwd : visitCountsFwd;
        const oppositeTargetId = side === 'bwd' ? fromNode.id : toNode.id;
        const targetLayer = side === 'bwd' ? backwardLayer : forwardLayer;

        const filtered: DeferredEdgeEntry[] = [];
        for (const item of list) {
          const { state, candidate } = item;
          if (state.visited.has(candidate.peerId)) continue;
          if (state.edges.length >= ACCESS_MAP_PATH_MAX_DEPTH) continue;
          if (state.edges.length + 1 >= ACCESS_MAP_PATH_MAX_DEPTH && candidate.peerId !== oppositeTargetId) continue;
          const cnt = ownVisitCounts.get(candidate.peerId) ?? 0;
          if (cnt >= pathLimit && !oppositeByNode.has(candidate.peerId)) continue;
          filtered.push(item);
        }
        filtered.sort((a, b) => {
          const aHit = a.candidate.peerId === oppositeTargetId || oppositeByNode.has(a.candidate.peerId) ? 0 : 1;
          const bHit = b.candidate.peerId === oppositeTargetId || oppositeByNode.has(b.candidate.peerId) ? 0 : 1;
          if (aHit !== bHit) return aHit - bHit;
          return a.candidate.key < b.candidate.key ? -1 : a.candidate.key > b.candidate.key ? 1 : 0;
        });

        let nonPriorityQueued = 0;
        const maxQueuedForExpansion = Math.max(0, ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS - expandedAdmittedNodes);
        for (let i = 0; i < filtered.length; ) {
          if (overSoftBudget()) break;
          if (overBudget()) throw accessMapTimeout();
          const isHeadPriority = filtered[i].candidate.peerId === oppositeTargetId || oppositeByNode.has(filtered[i].candidate.peerId);
          if (!isHeadPriority && nonPriorityQueued >= maxQueuedForExpansion) break;
          const slice = filtered.slice(i, i + ACCESS_MAP_PATH_ADMISSION_CHUNK);
          i += slice.length;
          await admitCandidateChunk(slice.map((s) => s.candidate));
          for (const { state, candidate } of slice) {
            if (!candidate.admitted || !candidate.peer) continue;
            if (state.visited.has(candidate.peer.id)) continue;
            const nextNodes = [...state.nodes, candidate.peer];
            const nextEdges = [...state.edges, candidate.edge];
            const nextVisited = new Set(state.visited);
            nextVisited.add(candidate.peer.id);
            const nextState: SearchState = { node: candidate.peer, nodes: nextNodes, edges: nextEdges, visited: nextVisited };

            const oppStates = oppositeByNode.get(candidate.peer.id);
            if (oppStates) {
              const orderedOpp = oppStates.length > 1
                ? [...oppStates].sort((a, b) => a.edges.length - b.edges.length)
                : oppStates;
              for (const oppState of orderedOpp) {
                if (side === 'bwd') stitchPaths(oppState, nextState, candidate.peer.id);
                else stitchPaths(nextState, oppState, candidate.peer.id);
              }
            }

            if (candidate.peer.id !== oppositeTargetId && nextEdges.length < ACCESS_MAP_PATH_MAX_DEPTH) {
              const cnt = ownVisitCounts.get(candidate.peer.id) ?? 0;
              if (cnt < pathLimit && (nonPriorityQueued < maxQueuedForExpansion || oppositeByNode.has(candidate.peer.id))) {
                ownVisitCounts.set(candidate.peer.id, cnt + 1);
                const bucket = ownByNode.get(candidate.peer.id);
                if (bucket) bucket.push(nextState);
                else ownByNode.set(candidate.peer.id, [nextState]);
                targetLayer.push(nextState);
                nonPriorityQueued += 1;
              }
            }
          }
        }
      }
    };

    while ((forwardLayer.length > 0 || backwardLayer.length > 0) && foundPaths.length < pathLimit) {
      if (overSoftBudget()) break;
      if (overBudget()) throw accessMapTimeout();
      const expandBackwardSide = backwardLayer.length > 0 && (
        forwardLayer.length === 0
        || (backwardFirstAccess && (!relationPass2 || backwardLayer.length <= 50))
        || (preferSmallBackwardRelation && !relationPass2 && backwardLayer.length <= 4)
        || backwardLayer.length <= forwardLayer.length
      );

      const activeLayer = expandBackwardSide ? backwardLayer : forwardLayer;
      const nextLayer: SearchState[] = [];
      const activeSide: 'fwd' | 'bwd' = expandBackwardSide ? 'bwd' : 'fwd';
      const activeDir = expandBackwardSide ? backwardDir : forwardDir;
      const ownByNode = expandBackwardSide ? backwardByNode : forwardByNode;
      const oppositeByNode = expandBackwardSide ? forwardByNode : backwardByNode;
      const ownVisitCounts = expandBackwardSide ? visitCountsBwd : visitCountsFwd;
      const oppositeTargetId = expandBackwardSide ? fromNode.id : toNode.id;
      const layerBulkFilter = !allowDeferredBulk && mode === 'relation'
        ? buildPathBulkFilter(oppositeByNode)
        : undefined;
      const markActiveTruncated = (): void => {
        if (expandBackwardSide) backwardTruncated = true;
        else forwardTruncated = true;
      };

      const priorityTargets = new Set<string>(oppositeByNode.keys());
      const WAVE_SIZE = 8;
      let stopActiveLayer = false;
      for (let layerIdx = 0; layerIdx < activeLayer.length && !stopActiveLayer; ) {
        if (overSoftBudget()) {
          markActiveTruncated();
          break;
        }
        if (overBudget()) throw accessMapTimeout();
        if (foundPaths.length >= pathLimit && activeLayer.length > 50) {
          markActiveTruncated();
          break;
        }
        const wave: Array<{
          state: SearchState;
          promise: ReturnType<typeof expandAdmittedNode>;
        }> = [];
        const seenWaveCacheKeys = new Set<string>();
        while (layerIdx < activeLayer.length && wave.length < WAVE_SIZE) {
          const current = activeLayer[layerIdx];
          if (current.edges.length >= ACCESS_MAP_PATH_MAX_DEPTH) {
            markActiveTruncated();
            layerIdx += 1;
            continue;
          }
          const restrictSeedForward = backwardFirstAccess && activeSide === 'fwd' && isPrincipalKind(parseNodeId(current.node.id).kind) && !backwardTruncated;
          const cacheKey = `${activeSide}:${activeDir}:${restrictSeedForward ? 'restricted' : 'full'}:${allowDeferredBulk ? 'fullbulk' : 'struct'}:${current.node.id}`;
          if (!adjCache.has(cacheKey) && !seenWaveCacheKeys.has(cacheKey)) {
            if (expandedAdmittedNodes >= ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS) {
              markActiveTruncated();
              stopActiveLayer = true;
              break;
            }
            expandedAdmittedNodes += 1;
            seenWaveCacheKeys.add(cacheKey);
          }
          layerIdx += 1;
          wave.push({
            state: current,
            promise: expandAdmittedNode(
              current.node,
              activeDir,
              activeSide,
              priorityTargets,
              oppositeTargetId,
              {
                currentDepth: current.edges.length,
                currentVisited: current.visited,
                ownByNode,
                oppositeByNode,
                allowDeferredBulk,
                pathBulkFilter: layerBulkFilter,
              },
            ),
          });
        }
        if (wave.length === 0) break;
        const settled = await Promise.all(wave.map((w) => w.promise));
        for (let wi = 0; wi < wave.length; wi += 1) {
          const current = wave[wi].state;
          const { edges: neighbours, truncated: nodeTruncated, deferred, bulkFiltered } = settled[wi];
          if (nodeTruncated) markActiveTruncated();
          if (deferred.length > 0 && !allowDeferredBulk) {
            for (const candidate of deferred) {
              deferredExpansions.push({ state: current, side: activeSide, candidate });
            }
          }
          if (bulkFiltered) {
            const skipKey = `${activeSide}:${current.node.id}`;
            if (!seenSkippedBulk.has(skipKey)) {
              seenSkippedBulk.add(skipKey);
              skippedBulkStates.push({ state: current, side: activeSide, dir: activeDir });
            }
          }

          for (const { edge, peer } of neighbours) {
            if (current.visited.has(peer.id)) continue;
            const nextNodes = [...current.nodes, peer];
            const nextEdges = [...current.edges, edge];
            const nextVisited = new Set(current.visited);
            nextVisited.add(peer.id);
            const nextState: SearchState = { node: peer, nodes: nextNodes, edges: nextEdges, visited: nextVisited };

            const oppStates = oppositeByNode.get(peer.id);
            if (oppStates) {
              const orderedOpp = oppStates.length > 1
                ? [...oppStates].sort((a, b) => a.edges.length - b.edges.length)
                : oppStates;
              for (const oppState of orderedOpp) {
                if (expandBackwardSide) {
                  stitchPaths(oppState, nextState, peer.id);
                } else {
                  stitchPaths(nextState, oppState, peer.id);
                }
              }
            }

            if (peer.id !== oppositeTargetId && nextEdges.length < ACCESS_MAP_PATH_MAX_DEPTH) {
              const cnt = ownVisitCounts.get(peer.id) ?? 0;
              if (cnt < pathLimit) {
                ownVisitCounts.set(peer.id, cnt + 1);
                const bucket = ownByNode.get(peer.id);
                if (bucket) bucket.push(nextState);
                else ownByNode.set(peer.id, [nextState]);
                nextLayer.push(nextState);
              }
            }
          }
        }
      }

      if (expandBackwardSide) backwardLayer = nextLayer;
      else forwardLayer = nextLayer;
      if (foundPaths.length >= 1) break;
      if (expandedAdmittedNodes >= ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS) break;
      const hasPass2Work = !allowDeferredBulk && (deferredExpansions.length > 0 || skippedBulkStates.length > 0);
      if (expandBackwardSide && backwardLayer.length === 0 && !backwardTruncated) {
        if (backwardCleanStopEligible) break;
        if (relationPrincipalToSymmetricTarget) {
          await checkRelationPrincipalAsymmetricFromStart();
          if (foundPaths.length >= 1) break;
          if (hasPass2Work) {
            await promoteDeferredExpansions();
            if (foundPaths.length >= 1) break;
            if (backwardLayer.length === 0 && !backwardTruncated) break;
            continue;
          }
          break;
        }
      }
      if (!expandBackwardSide && forwardLayer.length === 0 && forwardCleanStopEligible && !forwardTruncated) {
        if (hasPass2Work) {
          await promoteDeferredExpansions();
          if (foundPaths.length >= 1) break;
          if (forwardLayer.length === 0 && backwardLayer.length === 0) break;
          continue;
        }
        break;
      }
      if (forwardLayer.length === 0 && backwardLayer.length === 0 && hasPass2Work) {
        await promoteDeferredExpansions();
        if (foundPaths.length >= 1) break;
      }
    }

    foundPaths.sort((a, b) => {
      if (a.length !== b.length) return a.length - b.length;
      const sigA = a.edges.map((e) => e.id).join('|');
      const sigB = b.edges.map((e) => e.id).join('|');
      return sigA < sigB ? -1 : sigA > sigB ? 1 : 0;
    });
    if (foundPaths.length > pathLimit) {
      foundPaths.length = pathLimit;
    }

    // P1 complete-or-nothing contract: only complete chains ending at toNode are ever returned.
    const completePaths = foundPaths.filter((p) => p.nodes[p.nodes.length - 1]?.id === toNode.id);
    if (completePaths.length === 0) {
      return emptyResponse();
    }

    return {
      from: fromNode,
      to: toNode,
      mode,
      action: actionFilter ?? null,
      paths: completePaths,
      message: null,
      bounds: {
        maxDepth: ACCESS_MAP_PATH_MAX_DEPTH,
        maxNeighboursPerNode: ACCESS_MAP_PATH_NEIGHBOUR_CAP,
        maxAdmittedExpansions: ACCESS_MAP_PATH_MAX_ADMITTED_EXPANSIONS,
      },
      projection,
      evaluatedAt: new Date().toISOString(),
      semantics: ACCESS_MAP_SEMANTICS,
    };
  }

  private async collectDownwardInheritsForPath(
    actor: AuthorizationActor,
    seedType: 'project' | 'phase',
    seedNodeId: string,
    objectId: string,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string, sqlAdmitted?: boolean) => Promise<void>,
    windowLimit: number,
  ): Promise<void> {
    const params: unknown[] = [seedNodeId, objectId];
    const arms: string[] = [];
    const addArm = (peerType: 'phase' | 'task', fromClause: string, whereSql: string) => {
      if (!hasObjectPageReadScope(actor, peerType)) return;
      const adm = this.sqlAdmittedObjectArm(actor, peerType, 'cand', 'cand.id', params);
      if (!adm.possible) return;
      arms.push(
        `SELECT ('inherits:' || $1::text || '->${peerType}:' || cand.id::text)::text AS edge_id,
                'inherits'::text AS edge_kind,
                $1::text AS edge_from,
                ('${peerType}:' || cand.id::text)::text AS edge_to,
                '${peerType}'::text AS peer_kind,
                cand.id::text AS peer_id,
                '{}'::jsonb AS attrs,
                NULL::jsonb AS bases
           FROM ${fromClause}
          WHERE ${whereSql} AND ${adm.sql}`,
      );
    };
    if (seedType === 'project') {
      addArm('phase', 'phases cand', 'cand.project_id = $2::uuid AND cand.restricted_access IS NOT TRUE');
      addArm(
        'task',
        'tasks cand LEFT JOIN phases ph ON ph.id = cand.phase_id',
        'cand.project_id = $2::uuid AND cand.restricted_access IS NOT TRUE AND COALESCE(ph.restricted_access, FALSE) IS NOT TRUE',
      );
    } else {
      addArm(
        'task',
        'tasks cand JOIN phases ph ON ph.id = cand.phase_id',
        'cand.phase_id = $2::uuid AND cand.restricted_access IS NOT TRUE AND ph.restricted_access IS NOT TRUE',
      );
    }
    if (arms.length === 0) return;
    const rows = await this.pageSqlEdgeUnion(arms, params, null, windowLimit);
    for (const row of rows) {
      await pushWithEndpoint(row.edge, row.peerKind, row.peerRawId, true);
    }
  }


  private async listCandidateObjectIdsForTx(type: ExplorerObjectType, limit: number | null, client: Queryable): Promise<string[]> {
    const tail = limit !== null ? ' ORDER BY id LIMIT $1' : ' ORDER BY id';
    const phTail = limit !== null ? ' ORDER BY ph.id LIMIT $1' : ' ORDER BY ph.id';
    const params = limit !== null ? [limit] : [];
    switch (type) {
      case 'project':
        return (await client.query(`SELECT id::text AS id FROM projects WHERE status = 'active'${tail}`, params)).rows.map((r) => String(r.id));
      case 'phase':
        return (await client.query(`SELECT ph.id::text AS id FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE ph.status <> 'archived' AND p.status = 'active'${phTail}`, params)).rows.map((r) => String(r.id));
      case 'task':
        return (await client.query(`SELECT id::text AS id FROM tasks WHERE status <> 'archived'${tail}`, params)).rows.map((r) => String(r.id));
      case 'report':
        return (await client.query(`SELECT id::text AS id FROM reports WHERE deleted_at IS NULL AND status <> 'archived'${tail}`, params)).rows.map((r) => String(r.id));
      case 'skill':
        return (await client.query(`SELECT id::text AS id FROM skills${tail}`, params)).rows.map((r) => String(r.id));
      case 'blueprint':
        return (await client.query(`SELECT id::text AS id FROM blueprints${tail}`, params)).rows.map((r) => String(r.id));
      case 'personality':
        return (await client.query(`SELECT id::text AS id FROM personalities WHERE retired_at IS NULL${tail}`, params)).rows.map((r) => String(r.id));
      case 'service':
        return (await client.query(`SELECT id::text AS id FROM services WHERE status <> 'retired' AND retired_at IS NULL${tail}`, params)).rows.map((r) => String(r.id));
      case 'tool':
        return (await client.query(`SELECT id::text AS id FROM services WHERE kind = 'connector' AND status <> 'retired' AND retired_at IS NULL${tail}`, params)).rows.map((r) => String(r.id));
    }
  }

  private parseSimulationSpec(
    rawQuery: Record<string, unknown>,
    options: { allowPaging?: boolean } = {},
  ): {
    changeKind: SimulationChangeKind;
    groupId?: string;
    tier?: 'use' | 'edit';
    objectType?: ObjectAccessType;
    objectId?: string;
    phaseId?: string;
    role?: DelegatedObjectRole;
    granteeType?: 'principal' | 'group';
    granteeId?: string;
    resourceType?: GrantResourceType;
    resourceId?: string | null;
    verb?: GrantVerb;
    area?: ToolArea;
    subjectType?: 'account' | 'group';
    subjectId?: string;
    candidateId?: string;
    itemType?: string;
    afterId?: string | null;
    limit: number;
  } {
    const allowed = [
      'changeKind',
      'groupId',
      'tier',
      'candidateId',
      'object',
      'objectType',
      'objectId',
      'role',
      'phaseId',
      'granteeType',
      'resourceType',
      'resourceId',
      'verb',
      'area',
      'subjectType',
      'subjectId',
      'subjectGroupId',
      ...(options.allowPaging ? ['type', 'cursor', 'limit'] : []),
    ];
    rejectUnknownParams(rawQuery, allowed);

    const optUuid = (val: unknown, field: string): string | undefined => {
      if (val === undefined || val === '') return undefined;
      if (typeof val !== 'string' || !UUID.test(val)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `${field} must be a full UUID`);
      }
      return val.toLowerCase();
    };

    const candidateId = optUuid(rawQuery.candidateId, 'candidateId');
    const subjectGroupId = optUuid(rawQuery.subjectGroupId, 'subjectGroupId');
    const groupIdParam = optUuid(rawQuery.groupId, 'groupId');
    const phaseIdParam = optUuid(rawQuery.phaseId, 'phaseId');
    const resourceIdParam = optUuid(rawQuery.resourceId, 'resourceId');
    const subjectIdParam = optUuid(rawQuery.subjectId, 'subjectId');

    const parsedObject = rawQuery.object !== undefined && rawQuery.object !== ''
      ? parseNodeId(rawQuery.object)
      : (typeof rawQuery.objectType === 'string' && rawQuery.objectType !== '' && typeof rawQuery.objectId === 'string' && rawQuery.objectId !== '')
        ? parseNodeId(`${rawQuery.objectType}:${rawQuery.objectId}`)
        : null;

    let changeKind: SimulationChangeKind;
    if (rawQuery.changeKind !== undefined && rawQuery.changeKind !== '') {
      const ck = String(rawQuery.changeKind);
      if (!['membership', 'objectRole', 'grant', 'toolAudience', 'phaseRole'].includes(ck)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Invalid changeKind');
      }
      changeKind = ck as SimulationChangeKind;
    } else if (rawQuery.area !== undefined && rawQuery.area !== '') {
      changeKind = 'toolAudience';
    } else if (phaseIdParam) {
      changeKind = 'phaseRole';
    } else if (rawQuery.resourceType !== undefined && rawQuery.resourceType !== '') {
      changeKind = 'grant';
    } else if (parsedObject) {
      changeKind = parsedObject.kind === 'phase' ? 'phaseRole' : 'objectRole';
    } else if (groupIdParam) {
      changeKind = 'membership';
    } else {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'A simulation target (changeKind/groupId/object/phaseId/resourceType/area) is required');
    }

    const limit = options.allowPaging
      ? parseLimit(rawQuery.limit, ACCESS_MAP_CATEGORY_LIMIT, ACCESS_MAP_PAGE_LIMIT)
      : ACCESS_MAP_CATEGORY_LIMIT;
    const afterId = options.allowPaging ? decodeCursor(rawQuery.cursor) : null;
    if (afterId !== null && !UUID.test(afterId) && rawQuery.type !== 'tool-area' && rawQuery.type !== 'builtin-tool') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Invalid simulation cursor');
    }
    let itemType: string | undefined;
    if (options.allowPaging) {
      if (typeof rawQuery.type !== 'string' || rawQuery.type.trim() === '') {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'type is required for /access-map/simulate/items');
      }
      itemType = rawQuery.type.trim();
      if (!isExplorerObjectKind(itemType as MapNodeKind) && itemType !== 'tool-area' && itemType !== 'builtin-tool') {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unsupported simulation item type: ${itemType}`);
      }
    }

    if (changeKind === 'membership') {
      if (!groupIdParam) throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'groupId is required for membership simulation');
      const tierRaw = rawQuery.tier ?? 'use';
      if (tierRaw !== 'use' && tierRaw !== 'edit') {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'tier must be use or edit');
      }
      return { changeKind, groupId: groupIdParam, tier: tierRaw, candidateId, itemType, afterId, limit };
    }

    if (changeKind === 'objectRole') {
      if (!parsedObject || !isObjectAccessType(parsedObject.kind)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'object must be a shareable object (<type>:<uuid>)');
      }
      const roleRaw = rawQuery.role ?? 'user';
      if (!isDelegatedObjectRole(roleRaw)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'role must be user, manager, or admin');
      }
      const grpTarget = subjectGroupId ?? (rawQuery.subjectType === 'group' ? subjectIdParam : undefined) ?? groupIdParam;
      const acctTarget = candidateId ?? (rawQuery.subjectType === 'account' ? subjectIdParam : undefined);
      if (grpTarget && acctTarget) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Specify either candidateId or subjectGroupId, not both');
      }
      const subjectType: 'account' | 'group' = grpTarget ? 'group' : 'account';
      const subjectId = grpTarget ?? acctTarget;
      return {
        changeKind,
        objectType: parsedObject.kind,
        objectId: parsedObject.rawId,
        role: roleRaw,
        subjectType,
        subjectId,
        candidateId: acctTarget,
        itemType,
        afterId,
        limit,
      };
    }

    if (changeKind === 'phaseRole') {
      const targetPhaseId = phaseIdParam ?? (parsedObject?.kind === 'phase' ? parsedObject.rawId : undefined);
      if (!targetPhaseId) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'phaseId (or object=phase:<uuid>) is required for phaseRole simulation');
      }
      const roleRaw = rawQuery.role ?? 'user';
      if (!isDelegatedObjectRole(roleRaw)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'role must be user, manager, or admin');
      }
      const grpTarget = subjectGroupId ?? (rawQuery.subjectType === 'group' ? subjectIdParam : undefined) ?? groupIdParam;
      const acctTarget = candidateId ?? (rawQuery.subjectType === 'account' ? subjectIdParam : undefined);
      if (grpTarget && acctTarget) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Specify either candidateId or subjectGroupId, not both');
      }
      const subjectType: 'account' | 'group' = grpTarget ? 'group' : 'account';
      const subjectId = grpTarget ?? acctTarget;
      return {
        changeKind,
        phaseId: targetPhaseId,
        role: roleRaw,
        subjectType,
        subjectId,
        candidateId: acctTarget,
        itemType,
        afterId,
        limit,
      };
    }

    if (changeKind === 'grant') {
      const resTypeRaw = typeof rawQuery.resourceType === 'string' ? rawQuery.resourceType : parsedObject?.kind;
      if (!resTypeRaw || !(GRANT_RESOURCE_TYPES as readonly string[]).includes(resTypeRaw)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'resourceType must be a valid grant resourceType');
      }
      const resourceType = resTypeRaw as GrantResourceType;
      const resourceId = resourceIdParam ?? parsedObject?.rawId ?? null;
      const verbRaw = rawQuery.verb ?? 'read';
      if (typeof verbRaw !== 'string' || !(GRANT_VERBS as readonly string[]).includes(verbRaw)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'verb must be read, write, use, invoke, or admin');
      }
      const verb = verbRaw as GrantVerb;
      const grpTarget = subjectGroupId ?? groupIdParam;
      const rawGt = rawQuery.granteeType;
      if (rawGt !== undefined && rawGt !== 'principal' && rawGt !== 'group') {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', "granteeType must be 'principal' or 'group'");
      }
      const granteeType: 'principal' | 'group' = rawGt ?? (grpTarget && !candidateId ? 'group' : 'principal');
      if (granteeType === 'group' && !grpTarget) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'groupId (or subjectGroupId) is required when granteeType is group');
      }
      return {
        changeKind,
        granteeType,
        granteeId: granteeType === 'group' ? grpTarget : candidateId,
        resourceType,
        resourceId,
        verb,
        candidateId: granteeType === 'principal' ? candidateId : undefined,
        itemType,
        afterId,
        limit,
      };
    }

    // toolAudience
    if (typeof rawQuery.area !== 'string' || rawQuery.area.trim() === '') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'area is required for toolAudience simulation');
    }
    const areaRaw = rawQuery.area.trim();
    const grpTarget = subjectGroupId ?? (rawQuery.subjectType === 'group' ? subjectIdParam : undefined) ?? groupIdParam;
    const acctTarget = candidateId ?? (rawQuery.subjectType === 'account' ? subjectIdParam : undefined);
    if (grpTarget && acctTarget) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Specify either candidateId or subjectGroupId, not both');
    }
    const subjectType: 'account' | 'group' = grpTarget ? 'group' : 'account';
    const subjectId = grpTarget ?? acctTarget;
    return {
      changeKind: 'toolAudience',
      area: areaRaw as ToolArea,
      subjectType,
      subjectId,
      candidateId: acctTarget,
      itemType,
      afterId,
      limit,
    };
  }

  private async checkStewardGrantSimulate(
    client: PoolClient,
    groupId: string,
    resourceType: GrantResourceType,
    resourceId: string,
    verb: GrantVerb,
    caller: { authMethod: string | undefined; principalId: string | null; chainLength: number },
    authorization: AuthorizationActor,
    audit: AuditActor,
  ): Promise<void> {
    const stewardRole = await groupStewardService.checkGrantStewardStanding(client, groupId, caller);
    if (!STEWARD_GRANT_RESOURCE_TYPES.includes(resourceType)) {
      throw new GroupError(422, 'STEWARD_GRANT_TYPE_REFUSED',
        'A Group steward may share only a project, a skill, a service or a tool', 'resourceType');
    }
    if (!STEWARD_GRANT_VERBS.includes(verb)) {
      throw new GroupError(422, 'STEWARD_GRANT_VERB_REFUSED',
        'A Group steward may confer only read, write, use or invoke (never admin)', 'verb');
    }
    const allowedVerbs = STEWARD_GRANT_VERBS.filter((v) => stewardRole === 'owner' || GROUP_EDIT_TIER_ACTIONS.includes(v));
    if (!allowedVerbs.includes(verb)) {
      throw new GroupError(403, 'STEWARD_GRANT_CEILING_EXCEEDED',
        `A Group manager may share only read or write; ${verb} is reserved to a Group owner`, 'verb');
    }
    try {
      await grantService.validateGrantFields(
        { resourceType, resourceId, verb },
        audit,
        'grant.create',
      );
    } catch (e) {
      if (e instanceof GrantError) {
        throw new GroupError(400, e.code, e.message, e.field);
      }
      throw e;
    }
    const readable = await authorizationRepository.authorizedIds(authorization, resourceType, [resourceId], 'read', client);
    if (!readable.has(resourceId)) {
      throw new GroupError(404, 'TARGET_HIDDEN', 'Resource not found', 'resourceId');
    }
    const { from, resource } = authorizationRepository.sqlResource(resourceType);
    const params: unknown[] = [resourceId];
    const parts: string[] = [];
    for (const source of GRANT_VERBS.filter((src) => grantAllows(src, verb))) {
      const grant = grantService.activeGrantCondition(params.length + 1, { excludeVehicleRole: true });
      const gsSql = grant.sql;
      if (!gsSql.startsWith('EXISTS (SELECT 1 ') || !gsSql.endsWith(')')) {
        throw new Error('steward cap: invalid activeGrantCondition shape');
      }
      parts.push(
        `SELECT 'grant'::text AS kind, g.expires_at AS expires_at, g.verb::text AS source_verb, (g.resource_id IS NOT NULL) AS exact `
        + renderAuthoritySeam(gsSql, resource.id, resource.project).slice('EXISTS (SELECT 1 '.length, -1),
      );
      params.push(...grant.bind(caller.principalId!, resourceType, source));
      const profile = accessProfileService.activeProfileCondition(params.length + 1);
      const psSql = profile.sql;
      if (!psSql.startsWith('EXISTS (SELECT 1 ') || !psSql.endsWith(')')) {
        throw new Error('steward cap: invalid activeProfileCondition shape');
      }
      parts.push(
        `SELECT 'profile'::text AS kind, NULL::timestamptz AS expires_at, $${params.length + 3}::text AS source_verb, FALSE AS exact `
        + renderAuthoritySeam(psSql, resource.id, resource.project).slice('EXISTS (SELECT 1 '.length, -1),
      );
      params.push(...profile.bind(caller.principalId!, resourceType, source));
    }
    const sourcesRes = await client.query(
      `SELECT DISTINCT cap_source.kind, cap_source.expires_at, cap_source.source_verb, cap_source.exact
         FROM ${from}
         CROSS JOIN LATERAL (${parts.join(' UNION ALL ')}) cap_source
        WHERE ${resource.id} = $1::uuid`,
      params,
    );
    const sources = sourcesRes.rows.map((r: any) => ({
      kind: r.kind as 'grant' | 'profile',
      verb: r.source_verb as GrantVerb,
      exact: r.exact === true,
    }));
    if (sources.length === 0) {
      throw new GroupError(403, 'STEWARD_GRANT_CONTENT_CAP', 'A steward shares only an object it holds itself', 'content_cap');
    }
    const exercisable = await authorizationRepository.authorizedIds(authorization, resourceType, [resourceId], verb, client);
    if (!exercisable.has(resourceId)) {
      throw new GroupError(403, 'STEWARD_GRANT_CONTENT_CAP', 'A steward shares only what it may do itself', 'content_cap_decision');
    }
    const needsExact = resourceType === 'project'
      && AUTHORIZATION_ACTIONS.some((action) => inheritedProjectGrantAllows(verb, action));
    if (needsExact) {
      const exactSources = sources.filter(
        (s) => s.kind === 'grant' && s.exact && AUTHORIZATION_ACTIONS.every(
          (a) => !inheritedProjectGrantAllows(verb, a) || inheritedProjectGrantAllows(s.verb, a),
        ),
      );
      if (exactSources.length === 0) {
        throw new GroupError(403, 'STEWARD_GRANT_CONTENT_CAP',
          'Sharing a Project for read or write reaches its Tasks and requires an exact live grant on the Project (not an Access profile or wildcard)',
          'content_cap_exact');
      }
    }
  }

  private async resolveSimulationDeciderContext(
    ctx: MapViewerContext,
    client: PoolClient,
  ): Promise<{
    isRoot: boolean;
    role: string;
    principalId: string | null;
    authMethod: string | undefined;
    actor: AuthorizationActor;
    objRoleCtx: ObjectRoleAuthContext;
  }> {
    const req = ctx.req;
    if (ctx.viewer.loginSession) {
      return {
        isRoot: isRootLoginSession(ctx.viewer),
        role: ctx.viewer.actor.role ?? 'user',
        principalId: ctx.viewer.actor.principalId ?? null,
        authMethod: req.authMethod,
        actor: ctx.viewer.actor,
        objRoleCtx: authContextOf(req),
      };
    }
    const isBearer = isBearerCredentialKind(req.authMethod);
    if (!isBearer) {
      return {
        isRoot: false,
        role: 'viewer',
        principalId: null,
        authMethod: req.authMethod,
        actor: HOLDS_NOTHING_ACTOR,
        objRoleCtx: authContextOf(req),
      };
    }
    // S1b (E1270): bearer resolves to the human Account at the root of its delegation chain.
    const links = req.delegationLinks ?? [];
    const rootLink = [...links].reverse().find((l) => !l.parentPrincipalId && l.kind === 'human');
    const rootAccountId = rootLink?.principalId ? rootLink.principalId.toLowerCase() : null;
    if (!rootAccountId) {
      return {
        isRoot: false,
        role: 'viewer',
        principalId: null,
        authMethod: req.authMethod,
        actor: HOLDS_NOTHING_ACTOR,
        objRoleCtx: authContextOf(req),
      };
    }
    const acctRow = (
      await client.query(
        `SELECT id::text AS id, handle, kind, status, role, parent_principal_id, legacy_identity
           FROM principals WHERE id = $1::uuid LIMIT 1`,
        [rootAccountId],
      )
    ).rows[0];
    if (!acctRow || acctRow.kind !== 'human' || acctRow.status !== 'active' || acctRow.parent_principal_id !== null || acctRow.legacy_identity === true) {
      return {
        isRoot: false,
        role: 'viewer',
        principalId: null,
        authMethod: req.authMethod,
        actor: HOLDS_NOTHING_ACTOR,
        objRoleCtx: authContextOf(req),
      };
    }
    const acctActor = await accessExplorerService.actorFor(rootAccountId, client);
    const resolvedActor: AuthorizationActor = acctActor ?? HOLDS_NOTHING_ACTOR;
    const acctRole = String(acctRow.role ?? 'user');
    const acctScopes = scopesForRole(acctRole);
    const syntheticReq = {
      ...req,
      authMethod: 'session',
      scopes: acctScopes,
      sessionRole: acctRole,
      userId: String(acctRow.handle),
      principal: {
        id: rootAccountId,
        handle: String(acctRow.handle),
        kind: 'human',
        role: acctRole,
        status: 'active',
        parentPrincipalId: null,
        legacyIdentity: false,
      },
    } as unknown as AuthRequest;
    return {
      isRoot: acctScopes.includes('root'),
      role: acctRole,
      principalId: rootAccountId,
      authMethod: 'session',
      actor: resolvedActor,
      objRoleCtx: authContextOf(syntheticReq),
    };
  }

  private async prepareSimulationExecution(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    client: PoolClient,
    options: { allowPaging?: boolean } = {},
  ): Promise<{
    spec: ReturnType<AccessMapService['parseSimulationSpec']>;
    mode: 'delta' | 'gives';
    evalCandidateActor: AuthorizationActor;
    assumption: SimulationAssumption;
    changeSummary: Record<string, unknown>;
    canApply: boolean;
    actions: AuthorizationAction[];
  }> {
    const spec = this.parseSimulationSpec(rawQuery, options);

    // 1. Order rule (V-121 B1): EVERY element named in the request passes caller's OWN seed gate first -> concealed 404.
    const mustSeeNode = async (kind: MapNodeKind, rawId: string) => {
      const node = await this.loadAdmittedNode(ctx, kind, rawId, client);
      if (!node) {
        throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
      }
      return node;
    };

    let groupNode: MapNodeDTO | null = null;
    let objectNode: MapNodeDTO | null = null;
    let areaNode: MapNodeDTO | null = null;
    let candidateNode: MapNodeDTO | null = null;
    let subjectGroupNode: MapNodeDTO | null = null;

    if (spec.changeKind === 'membership' && spec.groupId) {
      groupNode = await mustSeeNode('group', spec.groupId);
    } else if (spec.changeKind === 'objectRole' && spec.objectType && spec.objectId) {
      objectNode = await mustSeeNode(spec.objectType, spec.objectId);
    } else if (spec.changeKind === 'phaseRole' && spec.phaseId) {
      objectNode = await mustSeeNode('phase', spec.phaseId);
    } else if (spec.changeKind === 'grant') {
      if (spec.granteeType === 'group' && spec.granteeId) {
        subjectGroupNode = await mustSeeNode('group', spec.granteeId);
      }
      if (spec.resourceId && spec.resourceType && isExplorerObjectKind(spec.resourceType as MapNodeKind)) {
        objectNode = await mustSeeNode(spec.resourceType as MapNodeKind, spec.resourceId);
      }
    } else if (spec.changeKind === 'toolAudience' && spec.area) {
      areaNode = await mustSeeNode('tool-area', spec.area);
    }

    if (spec.candidateId) {
      candidateNode = await mustSeeNode('account', spec.candidateId);
    }
    if ((spec.changeKind === 'objectRole' || spec.changeKind === 'phaseRole' || spec.changeKind === 'toolAudience') && spec.subjectType === 'group' && spec.subjectId) {
      subjectGroupNode = await mustSeeNode('group', spec.subjectId);
    }

    // 2. S1 / S1b: write decider in check-only form, returning the write route's exact refusal code.
    const decider = await this.resolveSimulationDeciderContext(ctx, client);
    const throwMappedDeciderError = (err: unknown): never => {
      if (err instanceof AccessMapError) throw err;
      if (err instanceof RequestFaultError) {
        throw new AccessMapError(err.status, err.code, err.message);
      }
      if (err instanceof GrantError || err instanceof GroupError || err instanceof ObjectRoleError) {
        throw new AccessMapError((err as any).status ?? 403, (err as any).code ?? 'SIMULATION_FORBIDDEN', err.message);
      }
      throw err;
    };

    try {
      if (spec.changeKind === 'membership') {
        if (!decider.isRoot) {
          if (spec.tier === 'edit' && spec.candidateId) {
            await groupStewardService.checkAppointManagerAsOwner(client, spec.groupId!, spec.candidateId, {
              authMethod: decider.authMethod,
              principalId: decider.principalId,
              chainLength: 1,
            });
          } else {
            throw new AccessMapError(403, 'ROOT_SESSION_REQUIRED', 'Adding a member to a Group requires root');
          }
        }
      } else if (spec.changeKind === 'objectRole' || spec.changeKind === 'phaseRole') {
        const targetType: ObjectAccessType = spec.changeKind === 'phaseRole' ? 'phase' : spec.objectType!;
        const targetId: string = spec.changeKind === 'phaseRole' ? spec.phaseId! : spec.objectId!;
        const upserts = spec.subjectId
          ? [{ subjectType: spec.subjectType!, subjectId: spec.subjectId, role: spec.role!, expiresAt: null }]
          : [];
        await objectRoleService.checkSimulateShare(client, decider.objRoleCtx, targetType, targetId, upserts, spec.role);
      } else if (spec.changeKind === 'grant') {
        const isStewardGrantShape =
          spec.granteeType === 'group'
          && Boolean(spec.granteeId)
          && (STEWARD_GRANT_RESOURCE_TYPES as readonly string[]).includes(spec.resourceType!)
          && spec.resourceId !== null
          && (STEWARD_GRANT_VERBS as readonly string[]).includes(spec.verb!);
        if (decider.isRoot) {
          await grantService.validateGrantFields(
            { resourceType: spec.resourceType!, resourceId: spec.resourceId, verb: spec.verb! },
            decider.objRoleCtx.audit,
            'grant.create',
          );
        } else if (isStewardGrantShape) {
          await this.checkStewardGrantSimulate(
            client,
            spec.granteeId!,
            spec.resourceType!,
            spec.resourceId!,
            spec.verb!,
            { authMethod: decider.authMethod, principalId: decider.principalId, chainLength: 1 },
            decider.actor,
            decider.objRoleCtx.audit,
          );
        } else {
          throw new AccessMapError(403, 'ROOT_SESSION_REQUIRED', 'Creating this grant requires a root session');
        }
      } else if (spec.changeKind === 'toolAudience') {
        const isAdmin = decider.isRoot || ADMINISTRATOR_ROLES.has(decider.role.toLowerCase());
        if (!isAdmin) {
          throw new AccessMapError(403, 'ADMINISTRATOR_REQUIRED', 'Root or administrator login session required');
        }
        if (spec.subjectId) {
          await toolRegistryService.checkAreaAudienceSubject(client, spec.subjectType!, spec.subjectId);
        }
      }
    } catch (err) {
      throwMappedDeciderError(err);
    }

    // 3. S3: candidate privacy — root login session or self/descendant login session gets delta (before/after);
    // every other non-root simulator and EVERY bearer (S1b) gets generic "what this change gives" on blank template.
    const canSeeDelta = ctx.viewer.loginSession === true
      && (isRootLoginSession(ctx.viewer)
        || (Boolean(spec.candidateId) && (await mayDiscloseMapAuthority(ctx.viewer, spec.candidateId!))));
    const mode: 'delta' | 'gives' = canSeeDelta ? 'delta' : 'gives';

    const blankActor: AuthorizationActor = {
      principalId: BLANK_SIMULATION_CANDIDATE_ID,
      handle: '__simulate_standard_template__',
      role: 'user',
      scopes: scopesForRole('user'),
      authenticated: true,
      delegation: null,
    };

    let evalCandidateActor: AuthorizationActor = blankActor;
    let syntheticBlank = true;
    if (canSeeDelta && spec.candidateId) {
      const loaded = await accessExplorerService.actorFor(spec.candidateId, client);
      if (!loaded) throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId could not resolve actor');
      evalCandidateActor = loaded;
      syntheticBlank = false;
    }

    // Build assumption + actions list
    let assumption: SimulationAssumption;
    let actions: AuthorizationAction[] = ['read'];
    if (spec.changeKind === 'membership') {
      assumption = {
        kind: 'membership',
        groupId: spec.groupId!,
        tier: spec.tier!,
        candidatePrincipalId: evalCandidateActor.principalId!,
        syntheticBlank,
      };
      const actionSet = new Set<AuthorizationAction>(['read', 'use', 'invoke']);
      if (spec.tier === 'edit') {
        for (const a of GROUP_EDIT_TIER_ACTIONS) {
          if ((AUTHORIZATION_ACTIONS as readonly string[]).includes(a)) actionSet.add(a as AuthorizationAction);
        }
      }
      const gVerbs = await client.query(
        `SELECT DISTINCT verb FROM grants WHERE grantee_type = 'group' AND grantee_id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW())`,
        [spec.groupId!],
      );
      for (const r of gVerbs.rows) {
        for (const a of AUTHORIZATION_ACTIONS) {
          if (grantAllows(r.verb as GrantVerb, a)) actionSet.add(a);
        }
      }
      const orgRoles = await client.query(
        `SELECT DISTINCT role FROM object_role_grants WHERE subject_type = 'group' AND subject_id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW())`,
        [spec.groupId!],
      );
      for (const r of orgRoles.rows) {
        for (const a of AUTHORIZATION_ACTIONS) {
          if (allowedRolesForAction(a).includes(r.role as DelegatedObjectRole)) actionSet.add(a);
        }
      }
      for (const a of GROUP_USE_TIER_ACTIONS) {
        if ((AUTHORIZATION_ACTIONS as readonly string[]).includes(a)) actionSet.add(a as AuthorizationAction);
      }
      actions = AUTHORIZATION_ACTIONS.filter((a) => actionSet.has(a));
    } else if (spec.changeKind === 'objectRole') {
      const effSubjectType = spec.subjectType ?? 'account';
      const effSubjectId = effSubjectType === 'group' ? spec.subjectId! : evalCandidateActor.principalId!;
      const isGroupBlank = effSubjectType === 'group' && (!canSeeDelta || !spec.candidateId);
      assumption = {
        kind: 'objectRole',
        objectType: spec.objectType!,
        objectId: spec.objectId!,
        role: spec.role!,
        subjectType: effSubjectType,
        subjectId: effSubjectId,
        candidatePrincipalId: evalCandidateActor.principalId!,
        syntheticBlank: isGroupBlank || syntheticBlank,
      };
      actions = AUTHORIZATION_ACTIONS.filter((a) => allowedRolesForAction(a).includes(spec.role!));
    } else if (spec.changeKind === 'phaseRole') {
      const effSubjectType = spec.subjectType ?? 'account';
      const effSubjectId = effSubjectType === 'group' ? spec.subjectId! : evalCandidateActor.principalId!;
      const isGroupBlank = effSubjectType === 'group' && (!canSeeDelta || !spec.candidateId);
      assumption = {
        kind: 'phaseRole',
        phaseId: spec.phaseId!,
        role: spec.role!,
        subjectType: effSubjectType,
        subjectId: effSubjectId,
        candidatePrincipalId: evalCandidateActor.principalId!,
        syntheticBlank: isGroupBlank || syntheticBlank,
      };
      actions = AUTHORIZATION_ACTIONS.filter((a) => allowedRolesForAction(a).includes(spec.role!));
    } else if (spec.changeKind === 'grant') {
      const effGranteeType = spec.granteeType!;
      const effGranteeId = effGranteeType === 'group' ? spec.granteeId! : evalCandidateActor.principalId!;
      const isGroupBlank = effGranteeType === 'group' && (!canSeeDelta || !spec.candidateId);
      assumption = {
        kind: 'grant',
        granteeType: effGranteeType,
        granteeId: effGranteeId,
        resourceType: spec.resourceType!,
        resourceId: spec.resourceId ?? null,
        verb: spec.verb!,
        candidatePrincipalId: evalCandidateActor.principalId!,
        syntheticBlank: isGroupBlank || syntheticBlank,
      };
      actions = AUTHORIZATION_ACTIONS.filter((a) => grantAllows(spec.verb!, a));
    } else {
      const effSubjectType = spec.subjectType ?? 'account';
      const effSubjectId = effSubjectType === 'group' ? spec.subjectId! : evalCandidateActor.principalId!;
      const isGroupBlank = effSubjectType === 'group' && (!canSeeDelta || !spec.candidateId);
      assumption = {
        kind: 'toolAudience',
        area: spec.area!,
        subjectType: effSubjectType,
        subjectId: effSubjectId,
        candidatePrincipalId: evalCandidateActor.principalId!,
        syntheticBlank: isGroupBlank || syntheticBlank,
      };
      actions = ['use', 'invoke'];
    }

    const candidateMeta = candidateNode
      ? { principalId: spec.candidateId!, label: candidateNode.label, template: 'account' as const }
      : subjectGroupNode
        ? { principalId: subjectGroupNode.id.replace('group:', ''), label: subjectGroupNode.label, template: 'group' as const }
        : { principalId: null, label: 'Blank standard Account template', template: 'standard' as const };

    const changeSummary: Record<string, unknown> = {
      kind: spec.changeKind,
      ...(groupNode ? { group: { groupId: spec.groupId, name: groupNode.label }, tier: spec.tier } : {}),
      ...(objectNode ? { object: { id: objectNode.id, kind: objectNode.kind, label: objectNode.label } } : {}),
      ...(areaNode ? { area: spec.area, label: areaNode.label } : {}),
      ...(spec.role ? { role: spec.role } : {}),
      ...(spec.changeKind === 'grant' ? {
        granteeType: spec.granteeType,
        granteeId: spec.granteeType === 'group' ? spec.granteeId : (spec.candidateId ?? null),
        resourceType: spec.resourceType,
        resourceId: spec.resourceId ?? null,
        verb: spec.verb,
      } : {}),
      candidate: candidateMeta,
    };

    return {
      spec,
      mode,
      evalCandidateActor,
      assumption,
      changeSummary,
      canApply: ctx.viewer.loginSession === true, // S1b limit 5: bearers NEVER Apply
      actions,
    };
  }

  /**
   * GET /access-map/simulate/summary — Generalized simulation summary (AM2-7, Part II §B.2).
   * Open to login sessions (S1/S2/S3) and rh_ bearers within S1b (Order rule, Account decider,
   * clipped to bearer's own visibility, numbers only per E1300, never Apply).
   */
  async simulateSummary(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    change: Record<string, unknown>;
    mode: 'delta' | 'gives';
    canApply: boolean;
    numbersOnly: boolean;
    perType: Array<{ type: string; count: number }>;
    actions: AuthorizationAction[];
    semantics: string;
    evaluatedAt: string;
  }> {
    const callerId = ctx.viewer.actor.principalId ?? ctx.viewer.actor.handle;
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      await client.query(`SET LOCAL jit=off; SET LOCAL statement_timeout='${ACCESS_MAP_HARD_TIME_BUDGET_MS}ms'`);
      const lockRes = await client.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended('access_map_simulate:' || $1, 0)) AS acquired`,
        [callerId],
      );
      if (lockRes.rows[0]?.acquired !== true) {
        await client.query('ROLLBACK');
        throw new AccessMapError(429, 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT', 'Only one permission simulation may run at a time per caller');
      }

      const prep = await this.prepareSimulationExecution(ctx, rawQuery, client, { allowPaging: false });
      const perType: Array<{ type: string; count: number }> = [];

      if (prep.assumption.kind === 'toolAudience') {
        const area = prep.assumption.area;
        const afterAllowed = await toolAudienceAllowedWithAssumption(client, area, prep.evalCandidateActor, prep.assumption);
        const beforeAllowed = prep.mode === 'delta'
          ? await toolAudienceAllowedWithAssumption(client, area, prep.evalCandidateActor)
          : false;
        const gainedArea = prep.mode === 'delta' ? (afterAllowed && !beforeAllowed) : afterAllowed;
        const toolsInArea = Object.entries(BUILTIN_TOOL_HUMAN_METADATA)
          .filter(([, meta]) => meta.area === area)
          .map(([name]) => name);
        perType.push({ type: 'tool-area', count: gainedArea ? 1 : 0 });
        perType.push({ type: 'builtin-tool', count: gainedArea ? toolsInArea.length : 0 });
      } else {
        for (const t of EXPLORER_OBJECT_TYPES) {
          if (!hasObjectPageReadScope(ctx.viewer.actor, t)) continue;
          const simParams: unknown[] = [];
          const simArm = this.sqlAdmittedObjectArm(ctx.viewer.actor, t, 'sim_obj', 'sim_obj.id', simParams);
          const count = await accessExplorerService.countWithAssumption(
            prep.evalCandidateActor,
            t,
            prep.assumption,
            ctx.viewer.actor,
            prep.mode,
            { possible: simArm.possible, sql: simArm.sql, baseParams: simParams },
            client,
          );
          perType.push({ type: t, count });
        }
        if (prep.assumption.kind === 'membership') {
          let gainedAreas = 0;
          let gainedTools = 0;
          for (const area of TOOL_AREAS) {
            const afterAllowed = await toolAudienceAllowedWithAssumption(client, area, prep.evalCandidateActor, prep.assumption);
            const beforeAllowed = prep.mode === 'delta'
              ? await toolAudienceAllowedWithAssumption(client, area, prep.evalCandidateActor)
              : false;
            const gained = prep.mode === 'delta' ? (afterAllowed && !beforeAllowed) : afterAllowed;
            if (gained) {
              gainedAreas += 1;
              gainedTools += Object.values(BUILTIN_TOOL_HUMAN_METADATA).filter((m) => m.area === area).length;
            }
          }
          if (gainedAreas > 0) {
            perType.push({ type: 'tool-area', count: gainedAreas });
            perType.push({ type: 'builtin-tool', count: gainedTools });
          }
        }
      }

      await client.query('COMMIT');
      return {
        change: prep.changeSummary,
        mode: prep.mode,
        canApply: prep.canApply,
        numbersOnly: !ctx.viewer.loginSession,
        perType,
        actions: prep.actions,
        semantics: ACCESS_MAP_SEMANTICS,
        evaluatedAt: new Date().toISOString(),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * GET /access-map/simulate/items — Paged gained/reachable objects after hiding (AM2-7, R3).
   * Login session ONLY (E1300 QB (a): bearers receive 403 LOGIN_SESSION_REQUIRED).
   */
  async simulateItems(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    change: Record<string, unknown>;
    mode: 'delta' | 'gives';
    canApply: boolean;
    type: string;
    items: MapNodeDTO[];
    nextCursor: string | null;
    semantics: string;
    evaluatedAt: string;
  }> {
    if (!ctx.viewer.loginSession) {
      throw new AccessMapError(403, 'LOGIN_SESSION_REQUIRED', 'Simulation item lists require a login session (bearers receive per-type counts only)');
    }
    const callerId = ctx.viewer.actor.principalId ?? ctx.viewer.actor.handle;
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      await client.query(`SET LOCAL jit=off; SET LOCAL statement_timeout='${ACCESS_MAP_HARD_TIME_BUDGET_MS}ms'`);
      const lockRes = await client.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended('access_map_simulate:' || $1, 0)) AS acquired`,
        [callerId],
      );
      if (lockRes.rows[0]?.acquired !== true) {
        await client.query('ROLLBACK');
        throw new AccessMapError(429, 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT', 'Only one permission simulation may run at a time per caller');
      }

      const prep = await this.parseAndExecuteItemsInTx(ctx, rawQuery, client);
      await client.query('COMMIT');
      return prep;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async parseAndExecuteItemsInTx(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    client: PoolClient,
  ): Promise<{
    change: Record<string, unknown>;
    mode: 'delta' | 'gives';
    canApply: boolean;
    type: string;
    items: MapNodeDTO[];
    nextCursor: string | null;
    semantics: string;
    evaluatedAt: string;
  }> {
    const prep = await this.prepareSimulationExecution(ctx, rawQuery, client, { allowPaging: true });
    const itemType = prep.spec.itemType!;
    const afterId = prep.spec.afterId ?? null;
    const limit = prep.spec.limit;

    if (itemType === 'tool-area' || itemType === 'builtin-tool') {
      const targetAreas: ToolArea[] = prep.assumption.kind === 'toolAudience'
        ? [prep.assumption.area]
        : prep.assumption.kind === 'membership'
          ? [...TOOL_AREAS]
          : [];
      const gainedAreas: ToolArea[] = [];
      for (const area of targetAreas) {
        const afterAllowed = await toolAudienceAllowedWithAssumption(client, area, prep.evalCandidateActor, prep.assumption);
        const beforeAllowed = prep.mode === 'delta'
          ? await toolAudienceAllowedWithAssumption(client, area, prep.evalCandidateActor)
          : false;
        const gained = prep.mode === 'delta' ? (afterAllowed && !beforeAllowed) : afterAllowed;
        if (gained) gainedAreas.push(area);
      }
      if (itemType === 'tool-area') {
        const sorted = [...gainedAreas].sort();
        const slicedAll = afterId ? sorted.filter((a) => a > afterId) : sorted;
        const hasMore = slicedAll.length > limit;
        const pageAreas = slicedAll.slice(0, limit);
        const nodes: MapNodeDTO[] = [];
        for (const a of pageAreas) {
          const n = await this.loadAdmittedNode(ctx, 'tool-area', a, client);
          if (n) nodes.push(n);
        }
        return {
          change: prep.changeSummary,
          mode: prep.mode,
          canApply: prep.canApply,
          type: itemType,
          items: nodes,
          nextCursor: hasMore && pageAreas.length > 0 ? encodeCursor(pageAreas[pageAreas.length - 1]) : null,
          semantics: ACCESS_MAP_SEMANTICS,
          evaluatedAt: new Date().toISOString(),
        };
      }
      const gainedAreaSet = new Set(gainedAreas);
      const tools = Object.entries(BUILTIN_TOOL_HUMAN_METADATA)
        .filter(([, meta]) => gainedAreaSet.has(meta.area))
        .map(([name, meta]) => ({ name, meta }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const filtered = afterId ? tools.filter((t) => t.name > afterId) : tools;
      const hasMore = filtered.length > limit;
      const pageTools = filtered.slice(0, limit);
      const items: MapNodeDTO[] = pageTools.map(({ name, meta }) => ({
        id: `builtin-tool:${name}`,
        kind: 'tool-area',
        label: meta.humanTitle,
        status: 'active',
        attrs: { toolName: name, area: meta.area, summary: meta.humanSummary },
      }));
      return {
        change: prep.changeSummary,
        mode: prep.mode,
        canApply: prep.canApply,
        type: itemType,
        items,
        nextCursor: hasMore && pageTools.length > 0 ? encodeCursor(pageTools[pageTools.length - 1].name) : null,
        semantics: ACCESS_MAP_SEMANTICS,
        evaluatedAt: new Date().toISOString(),
      };
    }

    const objType = itemType as ExplorerObjectType;
    if (!hasObjectPageReadScope(ctx.viewer.actor, objType) || prep.assumption.kind === 'toolAudience') {
      return {
        change: prep.changeSummary,
        mode: prep.mode,
        canApply: prep.canApply,
        type: itemType,
        items: [],
        nextCursor: null,
        semantics: ACCESS_MAP_SEMANTICS,
        evaluatedAt: new Date().toISOString(),
      };
    }

    const simParams: unknown[] = [];
    const simArm = this.sqlAdmittedObjectArm(ctx.viewer.actor, objType, 'sim_obj', 'sim_obj.id', simParams);
    const paged = await accessExplorerService.pageWithAssumption(
      prep.evalCandidateActor,
      objType,
      prep.assumption,
      ctx.viewer.actor,
      prep.mode,
      { possible: simArm.possible, sql: simArm.sql, baseParams: simParams },
      afterId,
      limit,
      client,
    );
    const items: MapNodeDTO[] = [];
    for (const id of paged.ids) {
      const node = await this.confirmAndLoadSqlAdmittedObject(ctx, objType, id);
      if (node) items.push(node);
    }
    return {
      change: prep.changeSummary,
      mode: prep.mode,
      canApply: prep.canApply,
      type: itemType,
      items,
      nextCursor: paged.hasMore && paged.ids.length > 0 ? encodeCursor(paged.ids[paged.ids.length - 1]) : null,
      semantics: ACCESS_MAP_SEMANTICS,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * GET /access-map/requirements (AM2-9 §B.2) — "What would it take for P to <action> X?"
   *
   * Enforces:
   * - Caller's own object admission (`loadAdmittedNode` -> concealed 404 before anything else)
   * - Non-disclosable principals (`!mayDiscloseMapAuthority`): generic standard-account answer
   *   (`alreadyHolds: null`, `disclosed: false`), never reading P's grants/groups/role/verdict
   * - V-121 B2 on option (b): bearers (`!loginSession`) receive ZERO Groups; login sessions
   *   receive only Groups where the caller is root, holds edit tier (`canSeeGroupAuthority`),
   *   or holds live E1271 membership (`canSeeGroupGrantRoleProfile`)
   * - Impact counts strictly over caller-admitted rows via `sqlAdmittedObjectArm`
   * - Standing labels `'You can do this'` / `'Needs approval from the owner'` with zero hidden owner names
   */
  async requirements(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
    options: { budgetMs?: number; hardBudgetMs?: number } = {},
  ): Promise<AccessMapRequirementsResponse> {
    rejectUnknownParams(rawQuery, ['principal', 'object', 'action']);
    const objParsed = parseNodeId(rawQuery.object);
    if (!isExplorerObjectKind(objParsed.kind) && objParsed.kind !== 'tool-area') {
      throw new AccessMapError(
        400,
        'INVALID_ACCESS_MAP_QUERY',
        'object must be an explorer object <type>:<uuid> or tool-area:<area>',
      );
    }
    const { principalId, expectedKind } = this.parseRequirementsPrincipalParam(ctx, rawQuery.principal);
    const defaultAction: AuthorizationAction = (objParsed.kind === 'tool' || objParsed.kind === 'tool-area') ? 'use' : 'read';
    const actionRaw = rawQuery.action !== undefined && rawQuery.action !== ''
      ? String(rawQuery.action)
      : defaultAction;
    if (!(AUTHORIZATION_ACTIONS as readonly string[]).includes(actionRaw)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Invalid action: ${actionRaw}`);
    }
    const action = actionRaw as AuthorizationAction;

    const startedAt = Date.now();
    const hardDeadline = startedAt + (options.hardBudgetMs ?? options.budgetMs ?? ACCESS_MAP_HARD_TIME_BUDGET_MS);
    const overBudget = (): boolean => Date.now() > hardDeadline;
    if (overBudget()) throw accessMapTimeout();

    // Order rule: admit caller's target object FIRST, then directory/principal admission.
    const objectNode = await this.loadAdmittedNode(ctx, objParsed.kind, objParsed.rawId);
    if (!objectNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }
    if (overBudget()) throw accessMapTimeout();

    const principalNode = expectedKind
      ? await this.loadAdmittedNode(ctx, expectedKind, principalId)
      : (await this.loadAdmittedNode(ctx, 'account', principalId)
        ?? await this.loadAdmittedNode(ctx, 'connector', principalId)
        ?? await this.loadAdmittedNode(ctx, 'agent', principalId));
    if (!principalNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }
    if (overBudget()) throw accessMapTimeout();

    const { viewer } = ctx;
    const canInspectPrincipal = await mayDiscloseMapAuthority(viewer, principalId);
    const projection: 'root' | 'self' | 'directory' = isRootLoginSession(viewer)
      ? 'root'
      : (canInspectPrincipal ? 'self' : 'directory');

    let alreadyHolds: boolean | null = null;
    let principalRole: string | null = null;
    let memberGroupIds: Set<string> | null = null;

    if (canInspectPrincipal) {
      const targetActor = principalId === viewer.actor.principalId
        ? viewer.actor
        : await accessExplorerService.actorFor(principalId);
      if (isExplorerObjectKind(objParsed.kind)) {
        const verdicts = targetActor
          ? await accessExplorerService.verdict(targetActor, objParsed.kind, objParsed.rawId)
          : [];
        alreadyHolds = verdicts.some((v) => v.action === action);
      } else {
        alreadyHolds = targetActor
          ? await toolRegistryService.isAreaAllowedForActor(pool, targetActor, objParsed.rawId as ToolArea)
          : false;
      }
      if (overBudget()) throw accessMapTimeout();

      const pRes = await pool.query(`SELECT role FROM principals WHERE id = $1::uuid LIMIT 1`, [principalId]);
      principalRole = pRes.rows[0]?.role ? String(pRes.rows[0].role) : null;
      const gmRes = await pool.query(
        `SELECT group_id::text AS gid FROM group_members WHERE account_principal_id = $1::uuid`,
        [principalId],
      );
      memberGroupIds = new Set(gmRes.rows.map((r) => String(r.gid).toLowerCase()));
    }
    if (overBudget()) throw accessMapTimeout();

    let parentProjectId: string | null = null;
    let parentPhaseId: string | null = null;
    let phaseRestricted = false;
    let taskRestricted = false;
    if (objParsed.kind === 'phase') {
      const phRow = (await pool.query(
        `SELECT project_id::text AS project_id, restricted_access FROM phases WHERE id = $1::uuid LIMIT 1`,
        [objParsed.rawId],
      )).rows[0];
      if (phRow) {
        parentProjectId = phRow.project_id ? String(phRow.project_id) : null;
        phaseRestricted = phRow.restricted_access === true;
      }
    } else if (objParsed.kind === 'task') {
      const tRow = (await pool.query(
        `SELECT t.project_id::text AS project_id, t.phase_id::text AS phase_id,
                t.restricted_access AS task_restricted, ph.restricted_access AS phase_restricted
           FROM tasks t
           LEFT JOIN phases ph ON ph.id = t.phase_id
          WHERE t.id = $1::uuid LIMIT 1`,
        [objParsed.rawId],
      )).rows[0];
      if (tRow) {
        parentProjectId = tRow.project_id ? String(tRow.project_id) : null;
        parentPhaseId = tRow.phase_id ? String(tRow.phase_id) : null;
        taskRestricted = tRow.task_restricted === true;
        phaseRestricted = tRow.phase_restricted === true;
      }
    }

    const admittedParentProjectNode = parentProjectId
      ? await this.loadAdmittedNode(ctx, 'project', parentProjectId)
      : null;
    if (overBudget()) throw accessMapTimeout();

    const rootSession = isRootLoginSession(viewer);
    const callerCanGrantAdmin = async (rType: ExplorerObjectType, rId: string): Promise<boolean> => {
      if (!viewer.loginSession || roleCeiling(viewer.actor.role) < 2) return false;
      if (rootSession) return true;
      const ownedOrAdmin = await authorizationRepository.authorizedIds(
        viewer.actor,
        rType as GrantResourceType,
        [rId],
        'admin',
      );
      return ownedOrAdmin.has(rId);
    };

    const reqOptions: AccessMapRequirementsOption[] = [];

    // Option (a): Direct share/grant (or tool-area audience) + inherited Project grant when non-restricted
    const grantVerb = this.grantVerbForAction(action);
    if (objParsed.kind === 'tool-area') {
      if (action === 'use' && objectNode.attrs.audienceMode === 'restricted') {
        const toolCount = await this.countToolAreaAdmittedTools(viewer.actor, objParsed.rawId);
        const canApplyArea = rootSession;
        reqOptions.push({
          kind: 'tool-area-audience',
          label: `Add ${canInspectPrincipal ? principalNode.label : 'this Account'} to the '${objectNode.label}' tool area audience`,
          summary: `Restricted tool area covering ${toolCount} visible tool${toolCount === 1 ? '' : 's'}.`,
          canApply: canApplyArea,
          requiresApproval: !canApplyArea,
          statusLabel: canApplyArea ? 'You can do this' : 'Needs approval from the owner',
          affectedCount: toolCount,
          targetNodeId: objectNode.id,
          requestChangePath: '/approvals',
        });
      }
    } else {
      const affectedCount = await this.countAdmittedImpactForObject(viewer.actor, objParsed.kind, objParsed.rawId, action);
      const canApplyDirect = await callerCanGrantAdmin(objParsed.kind, objParsed.rawId);
      reqOptions.push({
        kind: 'direct-grant',
        label: `Grant '${grantVerb}' on ${objectNode.label}`,
        summary: `Allows '${action}' directly on ${objectNode.kind} ${objectNode.label} (${affectedCount} visible item${affectedCount === 1 ? '' : 's'} affected).`,
        canApply: canApplyDirect,
        requiresApproval: !canApplyDirect,
        statusLabel: canApplyDirect ? 'You can do this' : 'Needs approval from the owner',
        affectedCount,
        grantVerb,
        targetNodeId: objectNode.id,
        requestChangePath: '/approvals',
      });

      const projectInheritOk = Boolean(
        admittedParentProjectNode
        && parentProjectId
        && !phaseRestricted
        && !taskRestricted
        && (objParsed.kind === 'phase' || objParsed.kind === 'task')
        && inheritedProjectGrantAllows(grantVerb, action),
      );
      if (projectInheritOk && admittedParentProjectNode && parentProjectId) {
        const projImpact = await this.countAdmittedImpactForObject(viewer.actor, 'project', parentProjectId, action);
        const canApplyProj = await callerCanGrantAdmin('project', parentProjectId);
        reqOptions.push({
          kind: 'inherited-project-grant',
          label: `Grant '${grantVerb}' on Project ${admittedParentProjectNode.label}`,
          summary: `Inherits '${action}' down to non-restricted phases and tasks (${projImpact} visible item${projImpact === 1 ? '' : 's'} affected).`,
          canApply: canApplyProj,
          requiresApproval: !canApplyProj,
          statusLabel: canApplyProj ? 'You can do this' : 'Needs approval from the owner',
          affectedCount: projImpact,
          grantVerb,
          targetNodeId: admittedParentProjectNode.id,
          requestChangePath: '/approvals',
        });
      }
    }
    if (overBudget()) throw accessMapTimeout();

    // Option (b): Eligible Groups — V-121 B2 strictly enforced:
    // bearers (!viewer.loginSession) receive ZERO Groups; login sessions only see Groups
    // where caller holds root, edit tier (canSeeGroupAuthority), or live E1271 membership.
    const groupOptions = await this.collectVisibleGroupRequirements(
      ctx,
      objParsed.kind,
      objParsed.rawId,
      action,
      {
        parentProjectId,
        parentPhaseId,
        phaseRestricted,
        taskRestricted,
        memberGroupIds,
      },
      overBudget,
    );
    reqOptions.push(...groupOptions);

    // Option (c): Account role ceiling upgrade (checked only when principal is disclosable,
    // or strictly against generic 'standard-account' ceiling 2 when non-disclosable).
    const neededCeiling = actionCeiling(action);
    const neededMinRole = neededCeiling === 3 ? 'admin' : neededCeiling === 2 ? 'user' : 'viewer';
    const isAccountNode = principalNode.kind === 'account';
    const roleUpgradeNeeded = canInspectPrincipal
      ? (isAccountNode && principalRole !== null && roleCeiling(principalRole) < neededCeiling)
      : (isAccountNode && neededCeiling > 2);
    if (roleUpgradeNeeded) {
      const canApplyRole = rootSession;
      reqOptions.push({
        kind: 'role-upgrade',
        label: `Raise Account role to '${neededMinRole}' or higher`,
        summary: `Action '${action}' requires role ceiling ${neededCeiling} ('${neededMinRole}' minimum); object grants alone cannot bypass an Account role ceiling.`,
        canApply: canApplyRole,
        requiresApproval: !canApplyRole,
        statusLabel: canApplyRole ? 'You can do this' : 'Needs approval from the owner',
        affectedCount: 1,
        requiredRole: neededMinRole,
        targetNodeId: principalNode.id,
        requestChangePath: '/approvals',
      });
    }

    const summary = alreadyHolds === true
      ? `${principalNode.label} already holds '${action}' on ${objectNode.label}.`
      : alreadyHolds === false
        ? `${principalNode.label} lacks '${action}' on ${objectNode.label}; ${reqOptions.length} option${reqOptions.length === 1 ? '' : 's'} shown.`
        : `Showing standard account requirements for '${action}' on ${objectNode.label} (target authority not disclosed).`;

    return {
      principal: principalNode,
      object: objectNode,
      action,
      disclosed: canInspectPrincipal,
      alreadyHolds,
      principalRole: canInspectPrincipal ? principalRole : null,
      options: reqOptions,
      summary,
      projection,
      evaluatedAt: new Date().toISOString(),
      semantics: ACCESS_MAP_SEMANTICS,
    };
  }

  private parseRequirementsPrincipalParam(
    ctx: MapViewerContext,
    raw: unknown,
  ): { principalId: string; expectedKind: 'account' | 'connector' | 'agent' | null } {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'principal is required');
    }
    const trimmed = raw.trim();
    if (trimmed.toLowerCase() === 'you') {
      const selfId = ctx.viewer.actor.principalId;
      if (!selfId || !UUID.test(selfId)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'principal could not be resolved for caller');
      }
      return { principalId: selfId.toLowerCase(), expectedKind: null };
    }
    if (UUID.test(trimmed)) {
      return { principalId: trimmed.toLowerCase(), expectedKind: null };
    }
    const parsed = parseNodeId(trimmed);
    if (parsed.kind !== 'account' && parsed.kind !== 'connector' && parsed.kind !== 'agent') {
      throw new AccessMapError(
        400,
        'INVALID_ACCESS_MAP_QUERY',
        'principal must be a UUID, "you", or account|connector|agent:<uuid>',
      );
    }
    return { principalId: parsed.rawId, expectedKind: parsed.kind };
  }

  private grantVerbForAction(action: AuthorizationAction): GrantVerb {
    if (action === 'read') return 'read';
    if (action === 'admin') return 'admin';
    if (action === 'write' || action === 'claim' || action === 'finish' || action === 'release') return 'write';
    return action as GrantVerb;
  }

  private async countToolAreaAdmittedTools(actor: AuthorizationActor, area: string): Promise<number> {
    if (!hasObjectPageReadScope(actor, 'tool')) return 0;
    const params: unknown[] = [area];
    const adm = this.sqlAdmittedObjectArm(actor, 'tool', 'cand', 'cand.id', params);
    if (!adm.possible) return 0;
    const res = await pool.query(
      `SELECT COUNT(*)::int AS cnt
         FROM services cand
         LEFT JOIN connector_tool_settings cts ON cts.service_id = cand.id
        WHERE cand.kind = 'connector' AND COALESCE(cts.tool_area, 'rest') = $1 AND ${adm.sql}`,
      params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private async countAdmittedImpactForObject(
    actor: AuthorizationActor,
    objKind: ExplorerObjectType,
    objId: string,
    action: AuthorizationAction,
  ): Promise<number> {
    let total = 1;
    const inheritsDown = ['read', 'write', 'claim', 'finish', 'release', 'admin'].includes(action);
    if (!inheritsDown) return total;

    if (objKind === 'project') {
      if (hasObjectPageReadScope(actor, 'phase')) {
        const pParams: unknown[] = [objId];
        const phAdm = this.sqlAdmittedObjectArm(actor, 'phase', 'cand', 'cand.id', pParams);
        if (phAdm.possible) {
          const phRes = await pool.query(
            `SELECT COUNT(*)::int AS cnt FROM phases cand
              WHERE cand.project_id = $1::uuid AND cand.restricted_access IS NOT TRUE AND ${phAdm.sql}`,
            pParams,
          );
          total += Number(phRes.rows[0]?.cnt ?? 0);
        }
      }
      if (hasObjectPageReadScope(actor, 'task')) {
        const tParams: unknown[] = [objId];
        const tAdm = this.sqlAdmittedObjectArm(actor, 'task', 'cand', 'cand.id', tParams);
        if (tAdm.possible) {
          const tRes = await pool.query(
            `SELECT COUNT(*)::int AS cnt FROM tasks cand
               LEFT JOIN phases ph ON ph.id = cand.phase_id
              WHERE cand.project_id = $1::uuid
                AND cand.restricted_access IS NOT TRUE
                AND COALESCE(ph.restricted_access, FALSE) IS NOT TRUE
                AND ${tAdm.sql}`,
            tParams,
          );
          total += Number(tRes.rows[0]?.cnt ?? 0);
        }
      }
    } else if (objKind === 'phase') {
      if (hasObjectPageReadScope(actor, 'task')) {
        const tParams: unknown[] = [objId];
        const tAdm = this.sqlAdmittedObjectArm(actor, 'task', 'cand', 'cand.id', tParams);
        if (tAdm.possible) {
          const tRes = await pool.query(
            `SELECT COUNT(*)::int AS cnt FROM tasks cand
              WHERE cand.phase_id = $1::uuid AND cand.restricted_access IS NOT TRUE AND ${tAdm.sql}`,
            tParams,
          );
          total += Number(tRes.rows[0]?.cnt ?? 0);
        }
      }
    }
    return total;
  }

  private async collectVisibleGroupRequirements(
    ctx: MapViewerContext,
    objKind: MapNodeKind,
    objId: string,
    action: AuthorizationAction,
    coords: {
      parentProjectId: string | null;
      parentPhaseId: string | null;
      phaseRestricted: boolean;
      taskRestricted: boolean;
      memberGroupIds: Set<string> | null;
    },
    overBudget: () => boolean,
  ): Promise<AccessMapRequirementsOption[]> {
    const { viewer } = ctx;
    // V-121 B2: bearers NEVER get option (b).
    if (!viewer.loginSession) {
      return [];
    }

    const rootSession = isRootLoginSession(viewer);
    if (!rootSession && (!viewer.actor.principalId || viewer.actor.delegation)) {
      return [];
    }

    // Part I §2.2 R1-R5: admit Groups BEFORE bounding options so >=100 hidden active Groups
    // sorting alphabetically ahead never exhaust a pre-admission SQL LIMIT and drop visible ones.
    const grpRows = (await pool.query(
      `SELECT g.id::text AS id, g.name
         FROM groups g
         JOIN principals gp ON gp.id = g.id
        WHERE gp.kind = 'group' AND gp.status = 'active'
        ORDER BY g.name ASC, g.id ASC`,
    )).rows;
    if (grpRows.length === 0) return [];
    if (overBudget()) throw accessMapTimeout();

    const visibleGroups: Array<{ id: string; name: string; canEdit: boolean }> = [];
    for (const r of grpRows) {
      if (overBudget()) throw accessMapTimeout();
      const gid = String(r.id);
      if (rootSession) {
        visibleGroups.push({ id: gid, name: String(r.name), canEdit: true });
        continue;
      }
      const canAuth = await this.canSeeGroupAuthority(viewer, gid);
      const canGrantRoleProf = canAuth || (await this.canSeeGroupGrantRoleProfile(viewer, gid));
      if (!canAuth && !canGrantRoleProf) {
        continue;
      }
      visibleGroups.push({ id: gid, name: String(r.name), canEdit: canAuth });
    }
    if (visibleGroups.length === 0) return [];
    if (overBudget()) throw accessMapTimeout();

    const visIds = visibleGroups.map((g) => g.id);
    const qualifying = new Set<string>();
    const allowProjectInherit = Boolean(
      coords.parentProjectId
      && !coords.phaseRestricted
      && !coords.taskRestricted
      && (objKind === 'phase' || objKind === 'task'),
    );

    if (objKind === 'tool-area') {
      if (action === 'use') {
        const res = await pool.query(
          `SELECT DISTINCT subject_id::text AS gid
             FROM tool_area_audience_members
            WHERE subject_type = 'group' AND subject_id = ANY($1::uuid[]) AND area = $2`,
          [visIds, objId],
        );
        for (const r of res.rows) qualifying.add(String(r.gid).toLowerCase());
      }
    } else if (isExplorerObjectKind(objKind)) {
      // 1. Group Grants (direct, wildcard on resource type, or exact Project Grant inheritance)
      const gRes = await pool.query(
        `SELECT g.grantee_id::text AS gid, g.resource_type, g.resource_id::text AS resource_id, g.verb
           FROM grants g
          WHERE g.grantee_type = 'group'
            AND g.grantee_id = ANY($1::uuid[])
            AND (g.expires_at IS NULL OR g.expires_at > NOW())
            AND (g.resource_type = $2 OR ($3::boolean AND g.resource_type = 'project'))`,
        [visIds, objKind, allowProjectInherit],
      );
      for (const r of gRes.rows) {
        const gid = String(r.gid).toLowerCase();
        const rType = String(r.resource_type);
        const rId = r.resource_id ? String(r.resource_id).toLowerCase() : null;
        const verb = String(r.verb) as GrantVerb;
        if (rType === objKind && (rId === null || rId === objId.toLowerCase()) && grantAllows(verb, action)) {
          qualifying.add(gid);
        } else if (
          allowProjectInherit
          && rType === 'project'
          && rId !== null
          && coords.parentProjectId
          && rId === coords.parentProjectId.toLowerCase()
          && inheritedProjectGrantAllows(verb, action)
        ) {
          qualifying.add(gid);
        }
      }

      // 2. Group Access Profiles
      const profRes = await pool.query(
        `SELECT apa.assignee_id::text AS gid, apr.selector_form, apr.selector_ids, apr.verbs
           FROM access_profile_assignments apa
           JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
           JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
          WHERE apa.assignee_type = 'group'
            AND apa.assignee_id = ANY($1::uuid[])
            AND apr.resource_type = $2`,
        [visIds, objKind],
      );
      for (const r of profRes.rows) {
        const verbs = Array.isArray(r.verbs) ? r.verbs.map(String) : [];
        if (!verbs.some((v: string) => grantAllows(v as GrantVerb, action))) continue;
        const form = String(r.selector_form);
        const ids = Array.isArray(r.selector_ids) ? r.selector_ids.map((s: unknown) => String(s).toLowerCase()) : [];
        const targetLower = objId.toLowerCase();
        if (form === 'all-of-type') {
          qualifying.add(String(r.gid).toLowerCase());
        } else if (form === 'exact' && ids.includes(targetLower)) {
          qualifying.add(String(r.gid).toLowerCase());
        } else if (form === 'all-except' && !ids.includes(targetLower)) {
          qualifying.add(String(r.gid).toLowerCase());
        } else if (
          form === 'all-in-project'
          && coords.parentProjectId
          && SELECTOR_FORM_ADMISSIBILITY[objKind as GrantResourceType]?.forms.includes('all-in-project')
          && ids.includes(coords.parentProjectId.toLowerCase())
        ) {
          qualifying.add(String(r.gid).toLowerCase());
        }
      }

      // 3. Group ownership (explicit direct owner or group-project-owner)
      if (['read', 'write', 'claim', 'finish', 'release', 'use'].includes(action)) {
        const ownerLookup = objKind === 'project'
          ? { table: 'projects', idCol: 'id', targetId: objId }
          : (allowProjectInherit && coords.parentProjectId && action !== 'use')
            ? { table: 'projects', idCol: 'id', targetId: coords.parentProjectId }
            : objKind === 'skill'
              ? { table: 'skills', idCol: 'id', targetId: objId }
              : objKind === 'blueprint'
                ? { table: 'blueprints', idCol: 'id', targetId: objId }
                : objKind === 'tool'
                  ? { table: 'connector_tool_settings', idCol: 'service_id', targetId: objId }
                  : null;
        if (ownerLookup) {
          const oRes = await pool.query(
            `SELECT owner_principal_id::text AS gid FROM ${ownerLookup.table} WHERE ${ownerLookup.idCol} = $1::uuid AND owner_principal_id = ANY($2::uuid[])`,
            [ownerLookup.targetId, visIds],
          );
          for (const r of oRes.rows) qualifying.add(String(r.gid).toLowerCase());
        }
      }

      // 4. Group object roles (direct and inherited)
      if (isObjectRoleSharingEnabled()) {
        const allowedDirect = allowedRolesForAction(action);
        const allowedInherit = inheritedRolesForAction(action);
        if (allowedDirect.length > 0 || allowedInherit.length > 0) {
          const orgRes = await pool.query(
            `SELECT org.subject_id::text AS gid, org.object_type, org.object_id::text AS object_id, org.role
               FROM object_role_grants org
              WHERE org.subject_type = 'group'
                AND org.subject_id = ANY($1::uuid[])
                AND (org.expires_at IS NULL OR org.expires_at > NOW())
                AND (
                  (org.object_type = $2 AND org.object_id = $3::uuid)
                  OR ($4::boolean AND org.object_type = 'project' AND org.object_id = $5::uuid)
                  OR ($6::boolean AND org.object_type = 'phase' AND org.object_id = $7::uuid)
                )`,
            [
              visIds,
              objKind,
              objId,
              allowProjectInherit,
              coords.parentProjectId ?? '00000000-0000-0000-0000-000000000000',
              Boolean(objKind === 'task' && !coords.taskRestricted && !coords.phaseRestricted && coords.parentPhaseId),
              coords.parentPhaseId ?? '00000000-0000-0000-0000-000000000000',
            ],
          );
          for (const r of orgRes.rows) {
            const roleStr = String(r.role);
            const rType = String(r.object_type);
            if (rType === objKind && allowedDirect.includes(roleStr as never)) {
              qualifying.add(String(r.gid).toLowerCase());
            } else if ((rType === 'project' || rType === 'phase') && allowedInherit.includes(roleStr as never)) {
              qualifying.add(String(r.gid).toLowerCase());
            }
          }
        }
      }
    }
    if (overBudget()) throw accessMapTimeout();

    const result: AccessMapRequirementsOption[] = [];
    for (const g of visibleGroups) {
      if (!qualifying.has(g.id.toLowerCase())) continue;
      if (result.length >= 100) break;
      if (overBudget()) throw accessMapTimeout();
      const impact = await this.countVisibleObjectsForGroup(viewer.actor, g.id);
      const alreadyMem = coords.memberGroupIds ? coords.memberGroupIds.has(g.id.toLowerCase()) : null;
      result.push({
        kind: 'group-membership',
        label: `Add to Group ${g.name}`,
        summary: `Group '${g.name}' holds authority reaching this target (${impact} visible item${impact === 1 ? '' : 's'} reached across the board).`,
        canApply: g.canEdit,
        requiresApproval: !g.canEdit,
        statusLabel: g.canEdit ? 'You can do this' : 'Needs approval from the owner',
        affectedCount: Math.max(1, impact),
        groupId: g.id,
        groupName: g.name,
        targetNodeId: `group:${g.id}`,
        alreadyMember: alreadyMem,
        requestChangePath: '/approvals',
      });
    }
    return result;
  }

  private explorerTableFor(rType: ExplorerObjectType): string {
    const map: Record<ExplorerObjectType, string> = {
      project: 'projects',
      phase: 'phases',
      task: 'tasks',
      report: 'reports',
      skill: 'skills',
      blueprint: 'blueprints',
      personality: 'personalities',
      service: 'services',
      tool: 'services',
    };
    return map[rType];
  }

  private async countVisibleObjectsForGroup(actor: AuthorizationActor, gid: string): Promise<number> {
    let count = 0;
    const ownedSpec = this.ownedObjectArmSpecs(actor, `group:${gid}`, gid);
    if (ownedSpec.hasAnyScope) {
      count += (await this.countSqlEdgeUnion(ownedSpec.arms, ownedSpec.params)).count;
    }
    const roleSpec = this.subjectObjectRoleArmSpecs(actor, 'group', `group:${gid}`, gid, true);
    if (roleSpec.hasAnyScope) {
      count += (await this.countSqlEdgeUnion(roleSpec.arms, roleSpec.params)).count;
    }
    const heldTypes = EXPLORER_OBJECT_TYPES.filter((t) => hasObjectPageReadScope(actor, t));
    if (heldTypes.length > 0) {
      const p: unknown[] = [gid];
      const exactArms: string[] = [];
      for (const rType of heldTypes) {
        const adm = this.sqlAdmittedObjectArm(actor, rType, 'cand', 'cand.id', p);
        if (!adm.possible) continue;
        const tbl = this.explorerTableFor(rType);
        exactArms.push(
          `SELECT '${rType}:' || cand.id::text AS obj_key FROM grants g JOIN ${tbl} cand ON cand.id = g.resource_id
            WHERE g.grantee_type = 'group' AND g.grantee_id = $1::uuid
              AND (g.expires_at IS NULL OR g.expires_at > NOW())
              AND g.resource_type = '${rType}' AND g.resource_id IS NOT NULL AND ${adm.sql}`,
        );
      }
      if (exactArms.length > 0) {
        const res = await (heldTypes.includes('report') ? reportReadDatabase() : pool).query(
          `SELECT COUNT(*)::int AS cnt FROM (${exactArms.join(' UNION ')} LIMIT ${ACCESS_MAP_COUNT_QUERY_CAP}) gr_cnt`,
          p,
        );
        count += Number(res.rows[0]?.cnt ?? 0);
      }
      // Also include caller-admitted exact/all-in-project Access Profile targets for the Group.
      const profRes = await pool.query(
        `SELECT apr.resource_type, apr.selector_form, apr.selector_ids
           FROM access_profile_assignments apa
           JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
           JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
          WHERE apa.assignee_type = 'group' AND apa.assignee_id = $1::uuid`,
        [gid],
      );
      for (const r of profRes.rows) {
        const rType = String(r.resource_type) as ExplorerObjectType;
        if (!heldTypes.includes(rType)) continue;
        const form = String(r.selector_form);
        const ids = Array.isArray(r.selector_ids) ? r.selector_ids.map(String) : [];
        const tbl = this.explorerTableFor(rType);
        if (form === 'exact' && ids.length > 0) {
          const apParams: unknown[] = [ids];
          const adm = this.sqlAdmittedObjectArm(actor, rType, 'cand', 'cand.id', apParams);
          if (adm.possible) {
            const cRes = await pool.query(
              `SELECT COUNT(*)::int AS cnt FROM ${tbl} cand WHERE cand.id = ANY($1::uuid[]) AND ${adm.sql}`,
              apParams,
            );
            count += Number(cRes.rows[0]?.cnt ?? 0);
          }
        } else if (form === 'all-in-project' && ids.length > 0 && (rType === 'phase' || rType === 'task')) {
          const apParams: unknown[] = [ids];
          const adm = this.sqlAdmittedObjectArm(actor, rType, 'cand', 'cand.id', apParams);
          if (adm.possible) {
            const cRes = await pool.query(
              `SELECT COUNT(*)::int AS cnt FROM ${tbl} cand WHERE cand.project_id = ANY($1::uuid[]) AND ${adm.sql}`,
              apParams,
            );
            count += Number(cRes.rows[0]?.cnt ?? 0);
          }
        } else if (form === 'all-of-type') {
          count += 1;
        }
      }
    }
    return Math.min(count, ACCESS_MAP_CATEGORY_COUNT_CAP);
  }
}

export const accessMapService = new AccessMapService();

export function mapViewerContext(req: AuthRequest): MapViewerContext {
  return {
    viewer: explorerViewer(req),
    req,
    directoryRecord: toApiPrincipal,
  };
}
