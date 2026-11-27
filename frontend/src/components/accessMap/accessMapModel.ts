import type { GraphLayoutInput, GraphLayoutNodePosition } from '../knowledge/knowledgeGraphWorkerProtocol';

export const ACCESS_MAP_MAX_HOPS = 6;
export const ACCESS_MAP_MAX_NODES = 150;
export const ACCESS_MAP_MAX_EDGES = 400;
export const ACCESS_MAP_PAGE_LIMIT = 24;

export const MAP_FULL_BANNER =
  'Map full (150 nodes / 400 edges) — fold a branch to expand further.';

export type AccessMapViewMode = 'canvas' | 'list';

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
  | 'inherits';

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

function initialRingPosition(index: number, total: number, hop: number, parentX: number, parentY: number): { x: number; y: number } {
  const angle = (2 * Math.PI * index) / Math.max(1, total);
  const radius = 140 + hop * 36;
  return {
    x: parentX + Math.cos(angle) * radius,
    y: parentY + Math.sin(angle) * radius,
  };
}

export function applyNeighboursResponse(
  state: AccessMapState,
  response: NeighboursApiResponse,
  appendPage = false,
): AccessMapState {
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
      if (nodes.size >= ACCESS_MAP_MAX_NODES) {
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
      if (edges.size >= ACCESS_MAP_MAX_EDGES) {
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
    }
    // Note: edges connecting branchRootId to its expanded children (nodes that list branchRootId in parents) are pruned
    else if (other) {
      const otherEntry = nodes.get(other);
      if (otherEntry && !otherEntry.parents.has(branchRootId)) {
        remainingEdges.set(eid, edge);
      }
    }
  }

  for (const [, entry] of nodes.entries()) {
    entry.parents.delete(branchRootId);
  }

  // BFS from centreId over remainingEdges (and only through expanded nodes or direct edges) to keep reachable nodes
  const reachable = new Set<string>([state.centreId]);
  const queue: string[] = [state.centreId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of remainingEdges.values()) {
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
  for (const [eid, edge] of [...remainingEdges.entries()]) {
    if (!reachable.has(edge.from) || !reachable.has(edge.to)) remainingEdges.delete(eid);
  }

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

export interface ParsedMapSearchParams {
  centre: string | null;
  open: string[];
  focus: string | null;
  edges: MapEdgeKind[] | null;
  view: AccessMapViewMode | null;
}

export function parseAccessMapSearchParams(search: string): ParsedMapSearchParams {
  const sp = new URLSearchParams(search);
  const centre = sp.get('centre')?.trim() || null;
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
