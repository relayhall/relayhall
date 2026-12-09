import type { GraphLayoutInput, GraphLayoutNodePosition } from '../knowledge/knowledgeGraphWorkerProtocol';

export const ACCESS_MAP_MAX_HOPS = 6;
export const ACCESS_MAP_MAX_NODES = 150;
export const ACCESS_MAP_MAX_EDGES = 400;
export const ACCESS_MAP_PAGE_LIMIT = 24;
export const ACCESS_MAP_BRANCH_PAGE_LIMIT = 10;
export const ACCESS_MAP_CATEGORY_FETCH_LIMIT = 100;
export const ACCESS_MAP_LARGE_CONFIRM_THRESHOLD = 500;
export const ACCESS_MAP_SOFT_RENDER_CAP = 2000;
export const ACCESS_MAP_V2_STATE_NODE_CAP = 5000;
export const ACCESS_MAP_V2_STATE_EDGE_CAP = 12000;
export const ACCESS_MAP_GROUP_CHIP_LIMIT = 8;

export const MAP_FULL_BANNER =
  'Map full (150 nodes / 400 edges) — fold a branch to expand further.';

export const MAP_SOFT_CAP_BANNER =
  'Showing 2,000 tiles on the canvas — remaining tiles are grouped into an aggregate summary card.';

export type AccessMapViewMode = 'canvas' | 'list';

/**
 * E1233: an access-map read can fail three different ways and the page says which one. A timeout
 * (504, from the service's time budget, a database statement timeout or the gateway in front of
 * the API) is never shown as a refusal; 503 ACCESS_MAP_FAILED is the fail-closed evaluation error.
 */
export type AccessMapFailureKind = 'timeout' | 'evaluation' | 'request';

export interface AccessMapFailure {
  kind: AccessMapFailureKind;
  message: string;
}

/** E1233 row 2: the principal kinds the identity picker offers, and the map node kind each seeds. */
export const SEED_NODE_KIND_FOR_PRINCIPAL: Readonly<Record<string, 'account' | 'connector' | 'agent'>> = {
  human: 'account',
  service: 'connector',
  agent: 'agent',
};

/** The seed node id for a principal picked in the identity picker, or null for kinds the map
 *  does not seed from the picker (groups are found through the name search). */
export function seedNodeIdForPrincipal(principal: { id: string; kind: string }): string | null {
  const kind = SEED_NODE_KIND_FOR_PRINCIPAL[principal.kind];
  return kind ? `${kind}:${principal.id}` : null;
}

/** The principal id behind an account/connector/agent node id, else ''. */
export function principalIdOfSeed(nodeId: string | null): string {
  if (!nodeId) return '';
  const match = /^(account|connector|agent):(.+)$/.exec(nodeId);
  return match ? match[2] : '';
}

export const ACCESS_MAP_SEARCH_MIN_CHARS = 2;

export const ACCESS_MAP_TIMEOUT_TEXT =
  'Timed out: the access map ran out of time on this read. This is a timeout, not a refusal. Try again, or narrow the edge kinds.';

export function describeAccessMapFailure(
  status: number,
  body: { code?: unknown; message?: unknown; error?: unknown } | null,
  fallback: string,
): AccessMapFailure {
  const code = typeof body?.code === 'string' ? body.code : '';
  const serverText = typeof body?.message === 'string' && body.message
    ? body.message
    : typeof body?.error === 'string' && body.error
      ? body.error
      : '';
  if (status === 504 || code === 'ACCESS_MAP_TIMEOUT') {
    return { kind: 'timeout', message: ACCESS_MAP_TIMEOUT_TEXT };
  }
  if (code === 'ACCESS_MAP_FAILED' || status === 503) {
    return {
      kind: 'evaluation',
      message: `Evaluation failed: ${serverText || 'the access map could not evaluate this read; it fails closed'}.`.replace(/\.\.$/, '.'),
    };
  }
  return { kind: 'request', message: serverText || fallback };
}

export type MapNodeKind =
  | 'account'
  | 'connector'
  | 'agent'
  | 'grant'
  | 'warrant'
  | 'group'
  | 'access-profile'
  | 'class'
  | 'project'
  | 'phase'
  | 'task'
  | 'report'
  | 'skill'
  | 'blueprint'
  | 'personality'
  | 'service'
  | 'tool'
  | 'tool-area'
  | 'knowledge-source'
  | 'knowledge-compartment'
  | 'directory-group-ref'
  | 'identity-provider';

export type MapEdgeKind =
  | 'parent'
  | 'holds-grant'
  | 'minted-under'
  | 'member-of'
  | 'steward-of'
  | 'owns'
  | 'object-role'
  | 'profile-assignee'
  | 'linked-to'
  | 'home-group'
  | 'board-wide'
  | 'contains'
  | 'report-of'
  | 'skill-attached'
  | 'knowledge-attached'
  | 'inherits'
  | 'tool-audience';

export const ALL_EDGE_KINDS: readonly MapEdgeKind[] = [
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
];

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

export const ACCESS_MAP_LOOPBACK_OBJECT_KINDS: ReadonlySet<MapNodeKind> = new Set([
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
]);

export function isLoopbackEligibleNodeKind(kind: MapNodeKind): boolean {
  return ACCESS_MAP_LOOPBACK_OBJECT_KINDS.has(kind);
}

export interface AccessMapLoopbackEdge {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  source: string;
  label: string;
  actions: string[];
}

export interface AccessMapLoopbackState {
  targetNodeId: string;
  edges: AccessMapLoopbackEdge[];
  emptyMessage: string | null;
}

export type AccessMapBranchSemantic = 'access' | 'context';

export interface AccessMapBranchDTO {
  key: string;
  direction: 'in' | 'out';
  edgeKind: MapEdgeKind;
  targetKind: MapNodeKind | null;
  label: string;
  description: string;
  count: number;
  truncatedCount: boolean;
  accessSemantic: AccessMapBranchSemantic;
}

export interface CategorySummaryDTO {
  category: MapEdgeKind;
  edgeKind: MapEdgeKind;
  label: string;
  nodeKinds: MapNodeKind[];
  count: number;
  truncatedCount: boolean;
}

export interface CategoriesApiResponse {
  success: boolean;
  node: MapNodeDTO;
  categories: CategorySummaryDTO[];
  branches?: AccessMapBranchDTO[];
  projection: 'root' | 'self' | 'directory';
  evaluatedAt: string;
  semantics: string;
}

export interface NeighboursApiResponse {
  success: boolean;
  node: MapNodeDTO;
  nodes: MapNodeDTO[];
  edges: MapEdgeDTO[];
  nextCursor: string | null;
  projection: 'root' | 'self' | 'directory';
  evaluatedAt: string;
  semantics: string;
}

export interface CachedCategoryPayload {
  seedNode: MapNodeDTO;
  nodes: MapNodeDTO[];
  edges: MapEdgeDTO[];
  nextCursor: string | null;
  etag: string | null;
  evaluatedAt: string | null;
  status: 'open' | 'closed';
  targetCount: number | 'all';
}

export interface GraphNodeEntry {
  node: MapNodeDTO;
  hop: number;
  parents: Set<string>;
  x: number;
  y: number;
  expanded: boolean;
  nextCursor: string | null;
  labelOnlySubjects: LabelOnlySubjectDTO[];
}

export interface AccessMapState {
  centreId: string | null;
  nodes: Map<string, GraphNodeEntry>;
  edges: Map<string, MapEdgeDTO>;
  focusId: string | null;
  activeEdges: Set<MapEdgeKind>;
  fullReached: boolean;
}

export function createEmptyAccessMapState(activeEdges?: Iterable<MapEdgeKind>): AccessMapState {
  return {
    centreId: null,
    nodes: new Map(),
    edges: new Map(),
    focusId: null,
    activeEdges: new Set(activeEdges ?? ALL_EDGE_KINDS),
    fullReached: false,
  };
}

export function defaultViewMode(prefersReducedMotion: boolean, viewportWidth: number): AccessMapViewMode {
  if (prefersReducedMotion || viewportWidth <= 768) return 'list';
  return 'canvas';
}

export function formatCategoryCount(count: number, truncatedCount = false): string {
  const formatted = new Intl.NumberFormat('en-US').format(count);
  return truncatedCount ? `${formatted}+` : formatted;
}

export function formatLargeCategoryPrompt(count: number, truncatedCount: boolean, label: string): string {
  return `Load ${formatCategoryCount(count, truncatedCount)} ${label}? Large loads can make the page slow.`;
}

export function formatAsOfTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `as of ${hh}:${mm}`;
}

function initialRingPosition(index: number, total: number, hop: number, parentX: number, parentY: number): { x: number; y: number } {
  const angle = (2 * Math.PI * index) / Math.max(1, total);
  const radius = 140 + hop * 36;
  return {
    x: parentX + Math.cos(angle) * radius,
    y: parentY + Math.sin(angle) * radius,
  };
}

export interface ApplyNeighboursLimits {
  maxNodes?: number;
  maxEdges?: number;
}

export function applyNeighboursResponse(
  state: AccessMapState,
  response: NeighboursApiResponse,
  appendPage = false,
  limits: ApplyNeighboursLimits = {},
): AccessMapState {
  const maxNodes = limits.maxNodes ?? ACCESS_MAP_MAX_NODES;
  const maxEdges = limits.maxEdges ?? ACCESS_MAP_MAX_EDGES;
  const nodes = new Map(state.nodes);
  const edges = new Map(state.edges);
  const seedId = response.node.id;
  const centreId = state.centreId ?? seedId;
  let fullReached = state.fullReached;

  const existingSeed = nodes.get(seedId);
  const seedHop = existingSeed ? existingSeed.hop : 0;
  const seedEntry: GraphNodeEntry = existingSeed
    ? {
        ...existingSeed,
        node: response.node,
        parents: new Set(existingSeed.parents),
        expanded: true,
        nextCursor: response.nextCursor,
        labelOnlySubjects: appendPage ? [...existingSeed.labelOnlySubjects] : [],
      }
    : {
        node: response.node,
        hop: 0,
        parents: new Set(),
        x: 440,
        y: 260,
        expanded: true,
        nextCursor: response.nextCursor,
        labelOnlySubjects: [],
      };
  nodes.set(seedId, seedEntry);

  // Collect label-only subjects (Condition 5: non-navigable text chips only)
  for (const edge of response.edges) {
    const subj = edge.attrs?.subject as LabelOnlySubjectDTO | undefined;
    if (subj && subj.navigable === false && seedId === edge.from) {
      seedEntry.labelOnlySubjects = [...seedEntry.labelOnlySubjects, subj];
    }
  }

  if (seedHop >= ACCESS_MAP_MAX_HOPS) {
    return {
      ...state,
      centreId,
      nodes,
      edges,
      focusId: state.focusId ?? seedId,
      fullReached,
    };
  }

  const incomingNodes = new Map(response.nodes.map((n) => [n.id, n]));
  let addedCount = 0;

  for (const edge of response.edges) {
    if (edge.attrs?.navigable === false && edge.to.startsWith('label:')) {
      continue;
    }
    const peerId = edge.from === seedId ? edge.to : edge.from;
    const peerDto = incomingNodes.get(peerId);
    if (peerId !== seedId && !nodes.has(peerId)) {
      if (nodes.size >= maxNodes) {
        fullReached = true;
        continue;
      }
      if (!peerDto) continue;
      const pos = initialRingPosition(addedCount, Math.max(1, response.nodes.length), seedHop + 1, seedEntry.x, seedEntry.y);
      addedCount += 1;
      nodes.set(peerId, {
        node: peerDto,
        hop: seedHop + 1,
        parents: new Set([seedId]),
        x: pos.x,
        y: pos.y,
        expanded: false,
        nextCursor: null,
        labelOnlySubjects: [],
      });
    } else if (peerId !== seedId && nodes.has(peerId)) {
      const existingPeer = nodes.get(peerId)!;
      const nextParents = new Set(existingPeer.parents);
      nextParents.add(seedId);
      nodes.set(peerId, {
        ...existingPeer,
        node: peerDto ?? existingPeer.node,
        hop: Math.min(existingPeer.hop, seedHop + 1),
        parents: nextParents,
      });
    }

    if (!edges.has(edge.id)) {
      if (edges.size >= maxEdges) {
        fullReached = true;
        continue;
      }
      edges.set(edge.id, edge);
    }
  }

  return {
    ...state,
    centreId,
    nodes,
    edges,
    focusId: state.focusId ?? seedId,
    fullReached,
  };
}

/**
 * Merges a cached or newly fetched category batch into graph state, allowing
 * explicit user category loads (10 / 100 / All) beyond the 150-node hop limit
 * so the 2,000-tile canvas soft render cap governs display density cleanly.
 */
export function applyCategoryNodesToState(
  state: AccessMapState,
  seedNode: MapNodeDTO,
  nodesList: MapNodeDTO[],
  edgesList: MapEdgeDTO[],
  nextCursor: string | null = null,
): AccessMapState {
  const response: NeighboursApiResponse = {
    success: true,
    node: seedNode,
    nodes: nodesList,
    edges: edgesList,
    nextCursor,
    projection: 'root',
    evaluatedAt: new Date().toISOString(),
    semantics: '',
  };
  return applyNeighboursResponse(state, response, true, {
    maxNodes: ACCESS_MAP_V2_STATE_NODE_CAP,
    maxEdges: ACCESS_MAP_V2_STATE_EDGE_CAP,
  });
}

function pruneUnreachable(
  centreId: string,
  nodes: Map<string, GraphNodeEntry>,
  edges: Map<string, MapEdgeDTO>,
): void {
  const reachable = new Set<string>([centreId]);
  const queue: string[] = [centreId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of edges.values()) {
      const next = edge.from === cur ? edge.to : edge.to === cur ? edge.from : null;
      if (next && nodes.has(next) && !reachable.has(next)) {
        reachable.add(next);
        queue.push(next);
      }
    }
  }
  for (const id of [...nodes.keys()]) {
    if (!reachable.has(id)) nodes.delete(id);
  }
  for (const [eid, edge] of [...edges.entries()]) {
    if (!reachable.has(edge.from) || !reachable.has(edge.to)) edges.delete(eid);
  }
}

/**
 * Closes a previously loaded category (`-`): removes `edgeKind` edges attached
 * to `seedId` and prunes descendants only reachable through that category while
 * keeping multi-path nodes alive and leaving cached category data intact.
 */
export function removeCategoryBranch(
  state: AccessMapState,
  seedId: string,
  edgeKind: MapEdgeKind,
): AccessMapState {
  if (!state.centreId || !state.nodes.has(seedId)) return state;
  const nodes = new Map<string, GraphNodeEntry>();
  for (const [id, entry] of state.nodes.entries()) {
    nodes.set(id, {
      ...entry,
      parents: new Set(entry.parents),
      labelOnlySubjects: [...entry.labelOnlySubjects],
    });
  }
  const edges = new Map<string, MapEdgeDTO>();
  for (const [eid, edge] of state.edges.entries()) {
    const touchesSeed = edge.from === seedId || edge.to === seedId;
    if (touchesSeed && edge.kind === edgeKind) {
      const peerId = edge.from === seedId ? edge.to : edge.from;
      const peer = nodes.get(peerId);
      if (peer) peer.parents.delete(seedId);
      continue;
    }
    edges.set(eid, edge);
  }

  pruneUnreachable(state.centreId, nodes, edges);
  const nextFocus = state.focusId && nodes.has(state.focusId) ? state.focusId : state.centreId;
  return {
    ...state,
    nodes,
    edges,
    focusId: nextFocus,
    fullReached: nodes.size >= ACCESS_MAP_V2_STATE_NODE_CAP || edges.size >= ACCESS_MAP_V2_STATE_EDGE_CAP,
  };
}

/**
 * Recursive branch fold (`-`): collapses `branchRootId` and removes descendants
 * reachable ONLY through `branchRootId`, preserving any node reachable from `centreId`
 * via another expanded path.
 */
export function foldBranch(state: AccessMapState, branchRootId: string): AccessMapState {
  if (!state.centreId || !state.nodes.has(branchRootId)) return state;
  const nodes = new Map<string, GraphNodeEntry>();
  for (const [id, entry] of state.nodes.entries()) {
    nodes.set(id, {
      ...entry,
      parents: new Set(entry.parents),
      labelOnlySubjects: [...entry.labelOnlySubjects],
    });
  }

  const root = nodes.get(branchRootId)!;
  root.expanded = false;
  root.nextCursor = null;

  // Remove edges where branchRootId acted as expansion parent (except edge connecting branchRootId to its own parent)
  const remainingEdges = new Map<string, MapEdgeDTO>();
  for (const [eid, edge] of state.edges.entries()) {
    const other = edge.from === branchRootId ? edge.to : edge.to === branchRootId ? edge.from : null;
    if (other && root.parents.has(other)) {
      remainingEdges.set(eid, edge);
    } else if (other === null) {
      remainingEdges.set(eid, edge);
    } else if (other) {
      const otherEntry = nodes.get(other);
      if (otherEntry && !otherEntry.parents.has(branchRootId)) {
        remainingEdges.set(eid, edge);
      }
    }
  }

  for (const [, entry] of nodes.entries()) {
    entry.parents.delete(branchRootId);
  }

  pruneUnreachable(state.centreId, nodes, remainingEdges);

  const nextFocus = state.focusId && nodes.has(state.focusId) ? state.focusId : state.centreId;
  return {
    ...state,
    nodes,
    edges: remainingEdges,
    focusId: nextFocus,
    fullReached: nodes.size >= ACCESS_MAP_MAX_NODES || remainingEdges.size >= ACCESS_MAP_MAX_EDGES,
  };
}

export function buildAccessMapLayoutInput(state: AccessMapState, ticks = 120): GraphLayoutInput {
  const nodes = [...state.nodes.values()].map((entry) => ({
    id: entry.node.id,
    x: entry.x,
    y: entry.y,
    pinned: entry.node.id === state.centreId,
  }));
  const edges = [...state.edges.values()]
    .filter((e) => state.nodes.has(e.from) && state.nodes.has(e.to))
    .map((e) => ({ source: e.from, target: e.to }));
  return { nodes, edges, ticks };
}

export function applyAccessMapPositions(
  state: AccessMapState,
  positions: GraphLayoutNodePosition[],
): AccessMapState {
  const nodes = new Map(state.nodes);
  for (const pos of positions) {
    const entry = nodes.get(pos.id);
    if (entry) {
      nodes.set(pos.id, { ...entry, x: pos.x, y: pos.y });
    }
  }
  return { ...state, nodes };
}

/**
 * Adds admitted carrier tiles fetched via `/access-map/node` for a loop-back
 * explanation without altering existing branch state or exceeding the state cap.
 */
export function mergeLoopbackCarrierNodes(
  state: AccessMapState,
  carrierNodes: readonly MapNodeDTO[],
): AccessMapState {
  if (carrierNodes.length === 0) return state;
  const nodes = new Map(state.nodes);
  let changed = false;
  for (const node of carrierNodes) {
    if (nodes.has(node.id)) continue;
    if (nodes.size >= ACCESS_MAP_V2_STATE_NODE_CAP) break;
    nodes.set(node.id, {
      node,
      hop: 1,
      parents: new Set(),
      x: 0,
      y: 0,
      expanded: false,
      nextCursor: null,
      labelOnlySubjects: [],
    });
    changed = true;
  }
  return changed ? { ...state, nodes } : state;
}

/** Keeps only complete loop-back edges whose both endpoints are admitted on the map. */
export function filterCompleteLoopbackEdges(
  state: AccessMapState,
  edges: readonly AccessMapLoopbackEdge[],
): AccessMapLoopbackEdge[] {
  return edges.filter((e) => state.nodes.has(e.fromNodeId) && state.nodes.has(e.toNodeId));
}

export type AccessMapPathMode = 'access' | 'relation';

export interface AccessMapPathHopDTO {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  edgeKind: MapEdgeKind;
  accessSemantic: AccessMapBranchSemantic;
  label: string;
  description: string;
}

export interface AccessMapPathItem {
  nodes: MapNodeDTO[];
  edges: MapEdgeDTO[];
  length: number;
  actions?: string[];
  hops?: AccessMapPathHopDTO[];
}

export interface AccessMapPathResponse {
  success?: boolean;
  from: MapNodeDTO;
  to: MapNodeDTO;
  mode: AccessMapPathMode;
  action: string | null;
  paths: AccessMapPathItem[];
  message: string | null;
  projection?: string;
  evaluatedAt?: string;
  semantics?: string;
}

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
  success?: boolean;
  principal: MapNodeDTO;
  object: MapNodeDTO;
  action: string;
  disclosed: boolean;
  alreadyHolds: boolean | null;
  principalRole: string | null;
  options: AccessMapRequirementsOption[];
  summary: string;
  projection: 'root' | 'self' | 'directory';
  evaluatedAt: string;
  semantics: string;
}

export interface AccessMapPathOverlayState {
  origin: 'connect' | 'loopback';
  fromNodeId: string;
  toNodeId: string;
  mode: AccessMapPathMode;
  paths: AccessMapPathItem[];
  activeIndex: number;
  emptyMessage: string | null;
}

/** Merges a complete admitted path's nodes and edges into the active map state (inside layout B). */
export function applyPathToState(state: AccessMapState, pathItem: AccessMapPathItem): AccessMapState {
  if (!pathItem.nodes.length) return state;
  const nodes = new Map(state.nodes);
  const edges = new Map(state.edges);
  const activeEdges = new Set(state.activeEdges);

  pathItem.nodes.forEach((node, idx) => {
    const existing = nodes.get(node.id);
    if (existing) {
      nodes.set(node.id, { ...existing, node });
    } else if (nodes.size < ACCESS_MAP_V2_STATE_NODE_CAP) {
      nodes.set(node.id, {
        node,
        hop: Math.min(idx, ACCESS_MAP_MAX_HOPS),
        parents: new Set(),
        x: 0,
        y: 0,
        expanded: false,
        nextCursor: null,
        labelOnlySubjects: [],
      });
    }
  });

  for (const edge of pathItem.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    edges.set(edge.id, edge);
    activeEdges.add(edge.kind);
  }

  return {
    ...state,
    centreId: state.centreId ?? pathItem.nodes[0]?.id ?? null,
    focusId: pathItem.nodes[pathItem.nodes.length - 1]?.id ?? state.focusId,
    nodes,
    edges,
    activeEdges,
  };
}

export interface ParsedMapSearchParams {
  centre: string | null;
  open: string[];
  focus: string | null;
  edges: MapEdgeKind[] | null;
  view: AccessMapViewMode | null;
}

export function parseAccessMapSearchParams(search: string): ParsedMapSearchParams {
  const sp = new URLSearchParams(search);
  const centre = sp.get('node')?.trim() || sp.get('centre')?.trim() || null;
  const openRaw = sp.get('open')?.trim() || '';
  const open = openRaw ? openRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const focus = sp.get('focus')?.trim() || null;
  const edgesRaw = sp.get('edges')?.trim() || '';
  const validEdgeSet = new Set<string>(ALL_EDGE_KINDS);
  const edges = edgesRaw
    ? (edgesRaw.split(',').map((s) => s.trim()).filter((e) => validEdgeSet.has(e)) as MapEdgeKind[])
    : null;
  const viewRaw = sp.get('view');
  const view: AccessMapViewMode | null = viewRaw === 'canvas' || viewRaw === 'list' ? viewRaw : null;
  return { centre, open, focus, edges, view };
}

export function buildAccessMapSearchParams(input: {
  centre: string | null;
  open: string[];
  focus: string | null;
  edges: Set<MapEdgeKind>;
  view: AccessMapViewMode;
}): URLSearchParams {
  const sp = new URLSearchParams();
  if (input.centre) sp.set('centre', input.centre);
  if (input.open.length > 0) sp.set('open', input.open.join(','));
  if (input.focus) sp.set('focus', input.focus);
  if (input.edges.size > 0 && input.edges.size < ALL_EDGE_KINDS.length) {
    sp.set('edges', [...input.edges].join(','));
  }
  sp.set('view', input.view);
  return sp;
}

export const SIMULATION_ACTIVE_BANNER = 'Simulation — nothing has changed';

export type SimulationChangeKind =
  | 'membership'
  | 'objectRole'
  | 'phaseRole'
  | 'grant'
  | 'toolAudience';

export interface SimulationRequestSpec {
  changeKind: SimulationChangeKind;
  groupId?: string;
  tier?: 'use' | 'edit';
  objectType?: string;
  objectId?: string;
  phaseId?: string;
  role?: 'user' | 'manager' | 'admin';
  granteeType?: 'principal' | 'group';
  granteeId?: string;
  resourceType?: string;
  resourceId?: string | null;
  verb?: 'read' | 'write' | 'use' | 'invoke' | 'admin';
  area?: string;
  subjectType?: 'account' | 'group';
  subjectId?: string;
  candidateId?: string;
}

export interface SimulateSummaryResponse {
  success: boolean;
  change: Record<string, unknown>;
  mode: 'delta' | 'gives';
  canApply: boolean;
  numbersOnly: boolean;
  perType: Array<{ type: string; count: number }>;
  actions: string[];
  semantics: string;
  evaluatedAt: string;
}

export interface SimulateItemsResponse {
  success: boolean;
  change: Record<string, unknown>;
  mode: 'delta' | 'gives';
  canApply: boolean;
  type: string;
  items: MapNodeDTO[];
  nextCursor: string | null;
  semantics: string;
  evaluatedAt: string;
}

export interface SimulationGainedCategoryState {
  type: string;
  label: string;
  count: number;
  items: MapNodeDTO[];
  nextCursor: string | null;
  loading?: boolean;
}

export interface AccessMapSimulationOverlayState {
  spec: SimulationRequestSpec;
  summary: SimulateSummaryResponse;
  candidateNode: MapNodeDTO;
  targetNode: MapNodeDTO;
  proposedLinkLabel: string;
  gainedCategories: SimulationGainedCategoryState[];
  evaluatedAt: string;
}

export const SIMULATION_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  project: 'Projects',
  phase: 'Phases',
  task: 'Tasks',
  report: 'Reports',
  skill: 'Skills',
  blueprint: 'Blueprints',
  personality: 'Personalities',
  service: 'Services',
  tool: 'Tools',
  'tool-area': 'Tool areas',
  'builtin-tool': 'Built-in tools',
};

export function simulationCategoryLabel(type: string): string {
  return SIMULATION_CATEGORY_LABELS[type] ?? `${type}s`;
}

export function simulationCategoryHeadline(
  label: string,
  count: number,
  mode: 'delta' | 'gives',
): string {
  const prefix = mode === 'delta' ? 'would gain' : 'would give';
  const suffix = count >= 1000 ? ' +' : '';
  return `${prefix}: ${label} ${formatCategoryCount(count)}${suffix}`;
}

export function hasConcreteSimulationSubject(spec: SimulationRequestSpec): boolean {
  if (spec.changeKind === 'membership') {
    return Boolean(spec.groupId && spec.candidateId?.trim());
  }
  if (spec.changeKind === 'objectRole') {
    return Boolean(spec.objectType && spec.objectId && spec.subjectId?.trim());
  }
  if (spec.changeKind === 'phaseRole') {
    return Boolean(spec.phaseId && spec.subjectId?.trim());
  }
  if (spec.changeKind === 'grant') {
    if (spec.granteeType === 'group') return Boolean(spec.groupId || spec.granteeId);
    return Boolean(spec.candidateId?.trim() || spec.granteeId?.trim());
  }
  if (spec.changeKind === 'toolAudience') {
    return Boolean(spec.area && (spec.subjectId?.trim() || spec.candidateId?.trim()));
  }
  return false;
}

export function buildSimulationQueryParams(
  spec: SimulationRequestSpec,
  extra?: { type?: string; limit?: number; cursor?: string | null },
): URLSearchParams {
  const qs = new URLSearchParams({ changeKind: spec.changeKind });
  if (spec.changeKind === 'membership') {
    if (spec.groupId) qs.set('groupId', spec.groupId);
    if (spec.tier) qs.set('tier', spec.tier);
    if (spec.candidateId?.trim()) qs.set('candidateId', spec.candidateId.trim());
  } else if (spec.changeKind === 'objectRole') {
    if (spec.objectType) qs.set('objectType', spec.objectType);
    if (spec.objectId) qs.set('objectId', spec.objectId);
    if (spec.role) qs.set('role', spec.role);
    if (spec.subjectType) qs.set('subjectType', spec.subjectType);
    if (spec.subjectId?.trim()) qs.set('subjectId', spec.subjectId.trim());
    if (spec.candidateId?.trim()) qs.set('candidateId', spec.candidateId.trim());
  } else if (spec.changeKind === 'phaseRole') {
    if (spec.phaseId) qs.set('phaseId', spec.phaseId);
    if (spec.role) qs.set('role', spec.role);
    if (spec.subjectType) qs.set('subjectType', spec.subjectType);
    if (spec.subjectId?.trim()) qs.set('subjectId', spec.subjectId.trim());
    if (spec.candidateId?.trim()) qs.set('candidateId', spec.candidateId.trim());
  } else if (spec.changeKind === 'grant') {
    if (spec.granteeType) qs.set('granteeType', spec.granteeType);
    if (spec.granteeType === 'group' && (spec.granteeId || spec.groupId)) {
      qs.set('groupId', (spec.granteeId || spec.groupId)!);
    }
    if (spec.resourceType) qs.set('resourceType', spec.resourceType);
    if (spec.resourceId?.trim()) qs.set('resourceId', spec.resourceId.trim());
    if (spec.verb) qs.set('verb', spec.verb);
    if (spec.candidateId?.trim()) qs.set('candidateId', spec.candidateId.trim());
  } else if (spec.changeKind === 'toolAudience') {
    if (spec.area) qs.set('area', spec.area);
    if (spec.subjectType) qs.set('subjectType', spec.subjectType);
    if (spec.subjectId?.trim()) qs.set('subjectId', spec.subjectId.trim());
    if (spec.candidateId?.trim()) qs.set('candidateId', spec.candidateId.trim());
  }
  if (extra?.type) qs.set('type', extra.type);
  if (extra?.limit !== undefined) qs.set('limit', String(extra.limit));
  if (extra?.cursor) qs.set('cursor', extra.cursor);
  return qs;
}

export function buildSimulationOverlayState(
  spec: SimulationRequestSpec,
  summary: SimulateSummaryResponse,
  existingNodes: ReadonlyMap<string, GraphNodeEntry>,
): AccessMapSimulationOverlayState {
  const change = (summary.change ?? {}) as Record<string, any>;
  const candMeta = change.candidate as { principalId?: string | null; label?: string; template?: string } | undefined;

  let candidateNode: MapNodeDTO;
  if (candMeta?.template === 'group' && candMeta.principalId) {
    const id = `group:${candMeta.principalId}`;
    candidateNode = existingNodes.get(id)?.node ?? {
      id,
      kind: 'group',
      label: candMeta.label || 'Candidate Group',
      status: 'active',
      attrs: {},
    };
  } else if (candMeta?.principalId) {
    const id = `account:${candMeta.principalId}`;
    candidateNode = existingNodes.get(id)?.node ?? {
      id,
      kind: 'account',
      label: candMeta.label || 'Candidate Account',
      status: 'active',
      attrs: {},
    };
  } else if (spec.subjectType === 'group' && spec.subjectId) {
    const id = `group:${spec.subjectId}`;
    candidateNode = existingNodes.get(id)?.node ?? {
      id,
      kind: 'group',
      label: candMeta?.label || 'Candidate Group',
      status: 'active',
      attrs: {},
    };
  } else {
    candidateNode = {
      id: 'simulation:candidate:template',
      kind: 'account',
      label: candMeta?.label || 'Blank standard Account template',
      status: 'template',
      attrs: { synthetic: true },
    };
  }

  let targetNode: MapNodeDTO;
  let proposedLinkLabel = 'proposed';
  if (spec.changeKind === 'membership' && change.group?.groupId) {
    const id = `group:${String(change.group.groupId)}`;
    targetNode = existingNodes.get(id)?.node ?? {
      id,
      kind: 'group',
      label: String(change.group.name || 'Target Group'),
      status: 'active',
      attrs: {},
    };
    proposedLinkLabel = `join (${spec.tier ?? 'use'})`;
  } else if ((spec.changeKind === 'objectRole' || spec.changeKind === 'phaseRole') && change.object?.id) {
    const id = String(change.object.id);
    const kind = String(change.object.kind || spec.objectType || 'project') as MapNodeKind;
    targetNode = existingNodes.get(id)?.node ?? {
      id,
      kind,
      label: String(change.object.label || id),
      status: 'active',
      attrs: {},
    };
    proposedLinkLabel = `share (${spec.role ?? 'user'})`;
  } else if (spec.changeKind === 'toolAudience' && (change.area || spec.area)) {
    const area = String(change.area || spec.area);
    const id = `tool-area:${area}`;
    targetNode = existingNodes.get(id)?.node ?? {
      id,
      kind: 'tool-area',
      label: String(change.label || `${area} tools`),
      status: 'active',
      attrs: {},
    };
    proposedLinkLabel = 'allow area';
  } else if (change.object?.id) {
    const id = String(change.object.id);
    const kind = String(change.object.kind || spec.resourceType || 'project') as MapNodeKind;
    targetNode = existingNodes.get(id)?.node ?? {
      id,
      kind,
      label: String(change.object.label || id),
      status: 'active',
      attrs: {},
    };
    proposedLinkLabel = `grant (${spec.verb ?? 'read'})`;
  } else {
    const rType = String(change.resourceType || spec.resourceType || 'project') as MapNodeKind;
    targetNode = {
      id: `simulation:grant:${rType}`,
      kind: rType,
      label: `All ${simulationCategoryLabel(rType).toLowerCase()} (${spec.verb ?? 'read'})`,
      status: 'active',
      attrs: { synthetic: true },
    };
    proposedLinkLabel = `grant (${spec.verb ?? 'read'})`;
  }

  const gainedCategories: SimulationGainedCategoryState[] = (Array.isArray(summary.perType) ? summary.perType : [])
    .filter((entry) => entry && entry.count > 0)
    .map((entry) => ({
      type: entry.type,
      label: simulationCategoryLabel(entry.type),
      count: entry.count,
      items: [],
      nextCursor: null,
      loading: false,
    }));

  return {
    spec,
    summary,
    candidateNode,
    targetNode,
    proposedLinkLabel,
    gainedCategories,
    evaluatedAt: summary.evaluatedAt,
  };
}

const CONTEXT_ONLY_EDGE_KINDS: ReadonlySet<MapEdgeKind> = new Set([
  'report-of',
  'knowledge-attached',
  'skill-attached',
  'contains',
]);

export function inferEdgeSemantic(edge: Pick<MapEdgeDTO, 'kind' | 'attrs'>): AccessMapBranchSemantic {
  if (edge.attrs?.accessSemantic === 'context' || edge.attrs?.accessSemantic === 'access') {
    return edge.attrs.accessSemantic;
  }
  return CONTEXT_ONLY_EDGE_KINDS.has(edge.kind) ? 'context' : 'access';
}

export function edgeSemanticDescription(edge: MapEdgeDTO): string {
  if (typeof edge.attrs?.description === 'string' && edge.attrs.description.trim()) {
    return edge.attrs.description.trim();
  }
  if (typeof edge.attrs?.label === 'string' && edge.attrs.label.trim()) {
    return edge.attrs.label.trim();
  }
  switch (edge.kind) {
    case 'member-of': return 'is a member of';
    case 'steward-of': return 'is steward of';
    case 'holds-grant': return 'holds grant on';
    case 'owns': return 'owns';
    case 'object-role': return 'holds role on';
    case 'profile-assignee': return 'is assigned access profile';
    case 'minted-under': return 'is minted under';
    case 'parent': return 'is parent of';
    case 'home-group': return 'has home group';
    case 'board-wide': return 'has board-wide access to';
    case 'contains': return 'contains';
    case 'report-of': return 'is report for';
    case 'skill-attached': return 'uses skill';
    case 'knowledge-attached': return 'references knowledge';
    case 'inherits': return 'inherits access from';
    case 'tool-audience': return 'may use tool/area';
    case 'linked-to': return 'links to';
    default: return edge.kind;
  }
}

export function branchOwnerNodeId(branchKey: string): string {
  const parts = branchKey.split(':');
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : branchKey;
}

export function deriveFallbackBranches(
  nodeId: string,
  categories: readonly CategorySummaryDTO[],
): AccessMapBranchDTO[] {
  const nodeKind = nodeId.split(':')[0] as MapNodeKind;
  const out: AccessMapBranchDTO[] = [];
  for (const cat of categories) {
    if (!cat || cat.count <= 0) continue;
    const isIncoming =
      (cat.edgeKind === 'member-of' || cat.edgeKind === 'steward-of') && nodeKind === 'group';
    const direction: 'in' | 'out' = isIncoming ? 'in' : 'out';
    const targetKind = cat.nodeKinds.length === 1 ? cat.nodeKinds[0] : (cat.nodeKinds[0] ?? null);
    const key = `${nodeId}:${direction}:${cat.edgeKind}:${targetKind ?? '*'}`;
    out.push({
      key,
      direction,
      edgeKind: cat.edgeKind,
      targetKind,
      label: cat.label,
      description: `${cat.label} (${cat.edgeKind})`,
      count: cat.count,
      truncatedCount: cat.truncatedCount,
      accessSemantic: CONTEXT_ONLY_EDGE_KINDS.has(cat.edgeKind) ? 'context' : 'access',
    });
  }
  return out;
}

export function buildBranchNeighboursQuery(
  nodeId: string,
  branch: Pick<AccessMapBranchDTO, 'edgeKind' | 'direction' | 'targetKind'>,
  limit = ACCESS_MAP_BRANCH_PAGE_LIMIT,
  cursor?: string | null,
): URLSearchParams {
  const qs = new URLSearchParams({
    node: nodeId,
    edges: branch.edgeKind,
    direction: branch.direction,
    limit: String(limit),
    activeOnly: 'true',
  });
  if (branch.targetKind) {
    qs.set('targetKind', branch.targetKind);
  }
  if (cursor) {
    qs.set('cursor', cursor);
  }
  return qs;
}

export interface BranchBatchResult {
  state: AccessMapState;
  branchEdges: Map<string, Set<string>>;
  loadedCount: number;
  newlyRevealedIds: string[];
}

export function applyBranchBatchToState(
  state: AccessMapState,
  branchEdges: ReadonlyMap<string, ReadonlySet<string>>,
  branch: Pick<AccessMapBranchDTO, 'key' | 'direction'>,
  seedNode: MapNodeDTO,
  nodesList: readonly MapNodeDTO[],
  edgesList: readonly MapEdgeDTO[],
  appendPage = false,
): BranchBatchResult {
  const previousNodeIds = new Set(state.nodes.keys());
  const nextState = applyCategoryNodesToState(state, seedNode, [...nodesList], [...edgesList], null);
  const nextBranchEdges = new Map<string, Set<string>>();
  for (const [k, edgeIds] of branchEdges.entries()) {
    nextBranchEdges.set(k, new Set(edgeIds));
  }
  const owned = appendPage && nextBranchEdges.has(branch.key)
    ? new Set(nextBranchEdges.get(branch.key)!)
    : new Set<string>();
  const peerIds = new Set<string>();
  for (const edge of edgesList) {
    owned.add(edge.id);
    const peerId = edge.from === seedNode.id ? edge.to : edge.to === seedNode.id ? edge.from : null;
    if (peerId && peerId !== seedNode.id) peerIds.add(peerId);
  }
  nextBranchEdges.set(branch.key, owned);

  const newlyRevealedIds: string[] = [];
  for (const id of nextState.nodes.keys()) {
    if (!previousNodeIds.has(id)) newlyRevealedIds.push(id);
  }
  // If appendPage, track total unique peers connected via owned edges in nextState.edges
  let totalPeers = peerIds.size;
  if (appendPage) {
    const allPeers = new Set<string>();
    for (const edgeId of owned) {
      const edge = nextState.edges.get(edgeId);
      if (!edge) continue;
      const peerId = edge.from === seedNode.id ? edge.to : edge.to === seedNode.id ? edge.from : null;
      if (peerId && peerId !== seedNode.id) allPeers.add(peerId);
    }
    totalPeers = allPeers.size;
  }

  return {
    state: nextState,
    branchEdges: nextBranchEdges,
    loadedCount: totalPeers,
    newlyRevealedIds,
  };
}

export function foldBranchByKey(
  state: AccessMapState,
  branchEdges: ReadonlyMap<string, ReadonlySet<string>>,
  branchKey: string,
): { state: AccessMapState; branchEdges: Map<string, Set<string>> } {
  const nextBranchEdges = new Map<string, Set<string>>();
  const stillOwnedEdgeIds = new Set<string>();
  for (const [k, edgeIds] of branchEdges.entries()) {
    if (k === branchKey) continue;
    nextBranchEdges.set(k, new Set(edgeIds));
    for (const eid of edgeIds) stillOwnedEdgeIds.add(eid);
  }

  if (!state.centreId) {
    return { state, branchEdges: nextBranchEdges };
  }

  const removedEdgeIds = branchEdges.get(branchKey);
  const nodes = new Map<string, GraphNodeEntry>();
  for (const [id, entry] of state.nodes.entries()) {
    nodes.set(id, {
      ...entry,
      parents: new Set(entry.parents),
      labelOnlySubjects: [...entry.labelOnlySubjects],
    });
  }

  const ownerId = branchOwnerNodeId(branchKey);
  const edges = new Map<string, MapEdgeDTO>();
  for (const [eid, edge] of state.edges.entries()) {
    if (removedEdgeIds?.has(eid) && !stillOwnedEdgeIds.has(eid)) {
      const peerId = edge.from === ownerId ? edge.to : edge.to === ownerId ? edge.from : null;
      if (peerId) nodes.get(peerId)?.parents.delete(ownerId);
      continue;
    }
    edges.set(eid, edge);
  }

  pruneUnreachable(state.centreId, nodes, edges);

  // Drop branch tracking for any tile pruned out of reach
  for (const k of [...nextBranchEdges.keys()]) {
    if (!nodes.has(branchOwnerNodeId(k))) {
      nextBranchEdges.delete(k);
    }
  }

  const nextFocus = state.focusId && nodes.has(state.focusId) ? state.focusId : state.centreId;
  return {
    state: {
      ...state,
      nodes,
      edges,
      focusId: nextFocus,
      fullReached: nodes.size >= ACCESS_MAP_V2_STATE_NODE_CAP || edges.size >= ACCESS_MAP_V2_STATE_EDGE_CAP,
    },
    branchEdges: nextBranchEdges,
  };
}
