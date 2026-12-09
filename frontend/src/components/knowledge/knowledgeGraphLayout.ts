/**
 * Bounded force-directed layout for the local knowledge graph (slice G5,
 * backlinks and graph design v1 §3.7; knowledge views design v5 §11) and
 * deterministic galaxy overview layout (KV-G7b).
 *
 * Layout dependency: d3-force@3.0.0 (ISC licence, published 2021-06-05).
 * Runs a fixed tick budget (at most 300 ticks) with simulation.stop() and
 * freezes immediately so the picture never drifts or spins background timers.
 * Nodes already on screen carry fx/fy at their settled positions so expanding
 * a branch places new nodes beside their parent without moving existing ones.
 */
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';
import type {
  GraphLayoutInput,
  GraphLayoutNodePosition,
  GraphLayoutResult,
} from './knowledgeGraphWorkerProtocol';

export const GRAPH_LAYOUT_MAX_TICKS = 300;
const LINK_DISTANCE = 118;
/**
 * Card 5d588330 (E1240): a note with about fifty neighbours squeezed them onto
 * one ring. A link that touches a busy node is lengthened by the square root of
 * that node's degree, so its neighbours get room to spread.
 */
const LINK_DISTANCE_PER_SQRT_DEGREE = 14;
const LINK_STRENGTH = 0.65;
const CHARGE_STRENGTH = -360;
const CHARGE_DISTANCE_MAX = 640;
const COLLIDE_RADIUS = 50;
/**
 * The canvas is wider than tall, so the pull toward the centre is weaker across
 * than down: the settled cloud is an ellipse that fills the canvas rather than
 * a disc bunched in its middle.
 */
const GRAVITY_STRENGTH_X = 0.03;
const GRAVITY_STRENGTH_Y = 0.06;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

interface SimNode extends SimulationNodeDatum {
  id: string;
  x: number;
  y: number;
  fx?: number;
  fy?: number;
}

interface SimGalaxyNode extends SimulationNodeDatum {
  id: string;
  x: number;
  y: number;
  collideRadius: number;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  source: string | SimNode;
  target: string | SimNode;
}

interface SimGalaxyLink extends SimulationLinkDatum<SimGalaxyNode> {
  source: string | SimGalaxyNode;
  target: string | SimGalaxyNode;
  distance: number;
  strength: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function finiteCoord(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : fallback;
}

export function computeKnowledgeGraphLayout(input: GraphLayoutInput): GraphLayoutResult {
  const startedAt = nowMs();
  const requestedTicks = input.ticks ?? GRAPH_LAYOUT_MAX_TICKS;
  const tickBudget = Math.max(0, Math.min(GRAPH_LAYOUT_MAX_TICKS, Math.floor(requestedTicks)));

  if (input.nodes.length === 0) {
    return { positions: [], ticksRun: 0, durationMs: Math.max(0, nowMs() - startedAt) };
  }

  const hasUnpinned = input.nodes.some((node) => !node.pinned);
  if (!hasUnpinned || tickBudget === 0) {
    const positions: GraphLayoutNodePosition[] = input.nodes.map((node) => ({
      id: node.id,
      x: finiteCoord(node.x, 0),
      y: finiteCoord(node.y, 0),
    }));
    return { positions, ticksRun: 0, durationMs: Math.max(0, nowMs() - startedAt) };
  }

  const knownIds = new Set<string>();
  const simNodes: SimNode[] = [];
  let sumX = 0;
  let sumY = 0;

  for (const node of input.nodes) {
    if (knownIds.has(node.id)) continue;
    knownIds.add(node.id);
    const x = finiteCoord(node.x, 0);
    const y = finiteCoord(node.y, 0);
    sumX += x;
    sumY += y;
    simNodes.push({
      id: node.id,
      x,
      y,
      ...(node.pinned ? { fx: x, fy: y } : {}),
    });
  }

  const centerX = simNodes.length > 0 ? sumX / simNodes.length : 0;
  const centerY = simNodes.length > 0 ? sumY / simNodes.length : 0;

  const simLinks: SimLink[] = [];
  const degree = new Map<string, number>();
  for (const edge of input.edges) {
    if (edge.source !== edge.target && knownIds.has(edge.source) && knownIds.has(edge.target)) {
      simLinks.push({ source: edge.source, target: edge.target });
      degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
      degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    }
  }
  const linkDistance = (link: SimLink): number => {
    const a = typeof link.source === 'string' ? link.source : link.source.id;
    const b = typeof link.target === 'string' ? link.target : link.target.id;
    const busiest = Math.max(degree.get(a) ?? 1, degree.get(b) ?? 1);
    return LINK_DISTANCE + Math.sqrt(Math.max(0, busiest - 1)) * LINK_DISTANCE_PER_SQRT_DEGREE;
  };

  const simulation = forceSimulation<SimNode>(simNodes)
    .force(
      'link',
      forceLink<SimNode, SimLink>(simLinks)
        .id((d) => d.id)
        .distance(linkDistance)
        .strength(LINK_STRENGTH),
    )
    .force('charge', forceManyBody<SimNode>().strength(CHARGE_STRENGTH).distanceMax(CHARGE_DISTANCE_MAX))
    .force('collide', forceCollide<SimNode>(COLLIDE_RADIUS).iterations(2))
    .force('x', forceX<SimNode>(centerX).strength(GRAVITY_STRENGTH_X))
    .force('y', forceY<SimNode>(centerY).strength(GRAVITY_STRENGTH_Y))
    .stop();

  simulation.tick(tickBudget);

  const positions: GraphLayoutNodePosition[] = simNodes.map((node, index) => ({
    id: node.id,
    x: finiteCoord(node.x, finiteCoord(input.nodes[index]?.x, 0)),
    y: finiteCoord(node.y, finiteCoord(input.nodes[index]?.y, 0)),
  }));

  return {
    positions,
    ticksRun: tickBudget,
    durationMs: Math.max(0, nowMs() - startedAt),
  };
}

/**
 * Card 5d588330 (owner ruling E1235, "when moving some elements around, it
 * should repel others to kind of self-organize"): the live drag simulation of
 * the per-note Canvas. It uses the same d3-force set-up as the settled layout
 * above (link, charge, collision, centring); the dragged note is held at the
 * pointer and every other note is free, so its neighbours are pushed away and
 * the graph re-organises. The page drives `tick` once per animation frame, or
 * calls `settle` once when the person prefers reduced motion.
 */
export const LOCAL_DRAG_ALPHA = 0.35;
export const LOCAL_DRAG_ALPHA_MIN = 0.02;
/** Hard cap on animation frames per drag, including the cool-down after release. */
export const LOCAL_DRAG_MAX_FRAMES = 240;

export interface LocalGraphDragSimulation {
  moveDragged: (x: number, y: number) => void;
  release: () => void;
  tick: (steps?: number) => GraphLayoutNodePosition[];
  settle: () => GraphLayoutNodePosition[];
  alpha: () => number;
  stop: () => void;
}

export function createLocalGraphDragSimulation(input: {
  nodes: ReadonlyArray<{ id: string; x: number; y: number }>;
  edges: ReadonlyArray<{ source: string; target: string }>;
  draggedId: string;
}): LocalGraphDragSimulation {
  const knownIds = new Set<string>();
  const simNodes: SimNode[] = [];
  let sumX = 0;
  let sumY = 0;
  for (const node of input.nodes) {
    if (knownIds.has(node.id)) continue;
    knownIds.add(node.id);
    const x = finiteCoord(node.x, 0);
    const y = finiteCoord(node.y, 0);
    sumX += x;
    sumY += y;
    simNodes.push({ id: node.id, x, y, ...(node.id === input.draggedId ? { fx: x, fy: y } : {}) });
  }
  const centerX = simNodes.length > 0 ? sumX / simNodes.length : 0;
  const centerY = simNodes.length > 0 ? sumY / simNodes.length : 0;
  const simLinks: SimLink[] = [];
  const degree = new Map<string, number>();
  for (const edge of input.edges) {
    if (edge.source !== edge.target && knownIds.has(edge.source) && knownIds.has(edge.target)) {
      simLinks.push({ source: edge.source, target: edge.target });
      degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
      degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    }
  }
  const linkDistance = (link: SimLink): number => {
    const a = typeof link.source === 'string' ? link.source : link.source.id;
    const b = typeof link.target === 'string' ? link.target : link.target.id;
    const busiest = Math.max(degree.get(a) ?? 1, degree.get(b) ?? 1);
    return LINK_DISTANCE + Math.sqrt(Math.max(0, busiest - 1)) * LINK_DISTANCE_PER_SQRT_DEGREE;
  };
  const simulation = forceSimulation<SimNode>(simNodes)
    .force(
      'link',
      forceLink<SimNode, SimLink>(simLinks)
        .id((d) => d.id)
        .distance(linkDistance)
        .strength(LINK_STRENGTH),
    )
    .force('charge', forceManyBody<SimNode>().strength(CHARGE_STRENGTH).distanceMax(CHARGE_DISTANCE_MAX))
    .force('collide', forceCollide<SimNode>(COLLIDE_RADIUS).iterations(2))
    .force('x', forceX<SimNode>(centerX).strength(GRAVITY_STRENGTH_X))
    .force('y', forceY<SimNode>(centerY).strength(GRAVITY_STRENGTH_Y))
    .alpha(LOCAL_DRAG_ALPHA)
    .alphaMin(LOCAL_DRAG_ALPHA_MIN)
    .stop();
  const dragged = simNodes.find((n) => n.id === input.draggedId);
  const snapshot = (): GraphLayoutNodePosition[] =>
    simNodes.map((n) => ({ id: n.id, x: finiteCoord(n.x, 0), y: finiteCoord(n.y, 0) }));
  return {
    moveDragged(x, y) {
      if (!dragged) return;
      dragged.fx = x;
      dragged.fy = y;
      dragged.x = x;
      dragged.y = y;
      if (simulation.alpha() < LOCAL_DRAG_ALPHA) simulation.alpha(LOCAL_DRAG_ALPHA);
    },
    release() {
      // The dropped note stays where it was put.
    },
    tick(steps = 1) {
      simulation.tick(Math.max(1, Math.floor(steps)));
      return snapshot();
    },
    settle() {
      let guard = 0;
      while (simulation.alpha() >= LOCAL_DRAG_ALPHA_MIN && guard < GRAPH_LAYOUT_MAX_TICKS) {
        simulation.tick();
        guard += 1;
      }
      return snapshot();
    },
    alpha: () => simulation.alpha(),
    stop: () => simulation.stop(),
  };
}

export interface GalaxyClusterLayoutNodeInput {
  id: string;
  radius: number;
  cloudRadius: number;
}

export interface GalaxyClusterLayoutEdgeInput {
  from: string;
  to: string;
  weight: number;
}

/**
 * Deterministic bounded force-directed galaxy overview layout (KV-G7b).
 * Starts on a golden-angle spiral so layout is repeatable without random seeds,
 * pulls clusters linked by `clusterEdges` together, prevents cloud overlap via
 * proportional collision radii, and centres the resulting constellation.
 */
export function computeGalaxyOverviewLayout(input: {
  nodes: readonly GalaxyClusterLayoutNodeInput[];
  edges: readonly GalaxyClusterLayoutEdgeInput[];
  width: number;
  height: number;
}): GraphLayoutNodePosition[] {
  const { nodes, edges, width, height } = input;
  const cx = width / 2;
  const cy = height / 2;
  if (nodes.length === 0) return [];
  if (nodes.length === 1) {
    return [{ id: nodes[0].id, x: Math.round(cx), y: Math.round(cy) }];
  }

  const byId = new Map<string, SimGalaxyNode>();
  const simNodes: SimGalaxyNode[] = nodes.map((node, index) => {
    const spiralR = 64 * Math.sqrt(index + 0.5);
    const angle = index * GOLDEN_ANGLE;
    const simNode: SimGalaxyNode = {
      id: node.id,
      x: cx + Math.cos(angle) * spiralR,
      y: cy + Math.sin(angle) * spiralR,
      collideRadius: Math.max(24, node.radius + node.cloudRadius + 16),
    };
    byId.set(node.id, simNode);
    return simNode;
  });

  const simLinks: SimGalaxyLink[] = [];
  for (const edge of edges) {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b || a === b) continue;
    simLinks.push({
      source: edge.from,
      target: edge.to,
      distance: a.collideRadius + b.collideRadius + 24,
      strength: Math.min(0.85, 0.25 + Math.log1p(Math.max(1, edge.weight)) * 0.14),
    });
  }

  const simulation = forceSimulation<SimGalaxyNode>(simNodes)
    .force(
      'link',
      forceLink<SimGalaxyNode, SimGalaxyLink>(simLinks)
        .id((d) => d.id)
        .distance((link) => link.distance)
        .strength((link) => link.strength),
    )
    .force('charge', forceManyBody<SimGalaxyNode>().strength(-360).distanceMax(640))
    .force('collide', forceCollide<SimGalaxyNode>((d) => d.collideRadius).iterations(3))
    .force('x', forceX<SimGalaxyNode>(cx).strength(0.08))
    .force('y', forceY<SimGalaxyNode>(cy).strength(0.08))
    .stop();

  simulation.tick(160);

  let sumX = 0;
  let sumY = 0;
  for (const node of simNodes) {
    sumX += Number.isFinite(node.x) ? node.x : cx;
    sumY += Number.isFinite(node.y) ? node.y : cy;
  }
  const shiftX = cx - sumX / simNodes.length;
  const shiftY = cy - sumY / simNodes.length;

  return simNodes.map((node) => ({
    id: node.id,
    x: finiteCoord((Number.isFinite(node.x) ? node.x : cx) + shiftX, cx),
    y: finiteCoord((Number.isFinite(node.y) ? node.y : cy) + shiftY, cy),
  }));
}
// ── KV-G8 & KV-G10: Live d3-force Elastic Web & Expanded-Bubble Boundary Physics ──

export const GALAXY_PHYSICS_ALPHA_MIN = 0.005;

export interface LiveGalaxyHubInput {
  id: string;
  x: number;
  y: number;
  radius: number;
  cloudRadius: number;
  expandedChildCount?: number;
  bubbleRadius?: number;
  pinned?: boolean;
}

export interface LiveGalaxyNoteInput {
  id: string;
  x: number;
  y: number;
  visualKind: 'moc' | 'decision' | 'document' | 'note';
  clusterIds: readonly string[];
  pinned?: boolean;
}

export interface LiveGalaxyPhysicsInput {
  hubs: readonly LiveGalaxyHubInput[];
  notes: readonly LiveGalaxyNoteInput[];
  hubEdges: readonly GalaxyClusterLayoutEdgeInput[];
  noteEdges: readonly { fromId: string; toId: string }[];
  width: number;
  height: number;
  focusedClusterId?: string | null;
  focusedSubnodeId?: string | null;
}

export interface LiveGalaxyPhysicsSnapshot {
  hubPositions: Map<string, { x: number; y: number }>;
  notePositions: Map<string, { x: number; y: number }>;
  alpha: number;
  running: boolean;
}

interface SimElasticNode extends SimulationNodeDatum {
  id: string;
  kind: 'hub' | 'note';
  visualKind?: 'moc' | 'decision' | 'document' | 'note';
  clusterIds: readonly string[];
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  fx?: number;
  fy?: number;
  radius: number;
  cloudRadius: number;
  expandedChildCount: number;
  baseBubbleRadius: number;
  bubbleRadius: number;
  collideRadius: number;
  charge: number;
  userPinned: boolean;
}

interface SimElasticLink extends SimulationLinkDatum<SimElasticNode> {
  source: string | SimElasticNode;
  target: string | SimElasticNode;
  kind: 'hub-hub' | 'hub-child' | 'note-note';
  distance: number;
  strength: number;
}

export interface LiveGalaxyPhysicsSimulation {
  syncGraph: (input: LiveGalaxyPhysicsInput, reheatAlpha?: number) => LiveGalaxyPhysicsSnapshot;
  reheat: (targetAlpha?: number) => LiveGalaxyPhysicsSnapshot;
  dragStart: (kind: 'hub' | 'note', id: string, x: number, y: number) => void;
  dragMove: (kind: 'hub' | 'note', id: string, x: number, y: number) => LiveGalaxyPhysicsSnapshot;
  dragEnd: (kind: 'hub' | 'note', id: string) => LiveGalaxyPhysicsSnapshot;
  tick: (steps?: number) => LiveGalaxyPhysicsSnapshot;
  getSnapshot: () => LiveGalaxyPhysicsSnapshot;
  getAlpha: () => number;
  isRunning: () => boolean;
  stop: () => void;
}

function detectPrefersReducedMotion(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }
  return false;
}

function computeFallbackBubbleRadius(radius: number, expandedChildCount: number): number {
  if (expandedChildCount <= 0) return 0;
  return Math.max(
    radius + 56 + Math.sqrt(expandedChildCount) * 21,
    radius + 40 + Math.sqrt(expandedChildCount) * 19 + 24,
  );
}

function deterministicPairAngle(idA: string, idB: string): number {
  const text = `${idA}\u0000${idB}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (((h >>> 0) % 3600) / 3600) * Math.PI * 2;
}

function separationUnitVector(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  idA: string,
  idB: string,
): { ux: number; uy: number; dist: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const dist = Math.hypot(dx, dy);
  if (dist >= 0.01) {
    return { ux: dx / dist, uy: dy / dist, dist };
  }
  const ox = bx - cx;
  const oy = by - cy;
  const od = Math.hypot(ox, oy);
  if (od >= 0.01) {
    return { ux: ox / od, uy: oy / od, dist };
  }
  const angle = deterministicPairAngle(idA, idB);
  return { ux: Math.cos(angle), uy: Math.sin(angle), dist };
}

export function createLiveGalaxyPhysicsSimulation(options?: {
  onUpdate?: (snapshot: LiveGalaxyPhysicsSnapshot) => void;
  prefersReducedMotion?: boolean;
  requestFrame?: (cb: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
}): LiveGalaxyPhysicsSimulation {
  const onUpdate = options?.onUpdate;
  const reqFrame: (cb: FrameRequestCallback) => number =
    options?.requestFrame ??
    (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (cb) => setTimeout(() => cb(nowMs()), 16) as unknown as number);
  const cancelFrame: (id: number) => void =
    options?.cancelFrame ??
    (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
      ? window.cancelAnimationFrame.bind(window)
      : (id) => clearTimeout(id));

  const nodesById = new Map<string, SimElasticNode>();
  let simNodes: SimElasticNode[] = [];
  let simLinks: SimElasticLink[] = [];
  let currentNoteEdges: Array<{ fromId: string; toId: string }> = [];
  let width = 960;
  let height = 560;
  let focusedClusterId: string | null = null;
  let focusedSubnodeId: string | null = null;
  let activeDragId: string | null = null;
  let rafId: number | null = null;
  let running = false;

  const simulation = forceSimulation<SimElasticNode>([])
    .alphaDecay(0.045)
    .velocityDecay(0.36)
    .stop();

  function getExpandedOwnerHubs(note: SimElasticNode): SimElasticNode[] {
    const owners: SimElasticNode[] = [];
    for (const cid of note.clusterIds) {
      const hub = nodesById.get(cid);
      if (hub && hub.kind === 'hub' && hub.expandedChildCount > 0) {
        owners.push(hub);
      }
    }
    return owners;
  }

  function translateHubWithSingleClusterChildren(
    hub: SimElasticNode,
    dx: number,
    dy: number,
    updateFixed = false,
  ): void {
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
    hub.x += dx;
    hub.y += dy;
    if (updateFixed && hub.fx !== undefined) {
      hub.fx = hub.x;
      hub.fy = hub.y;
    }
    for (const candidate of simNodes) {
      if (
        candidate.kind === 'note' &&
        !candidate.userPinned &&
        activeDragId !== candidate.id &&
        candidate.clusterIds.includes(hub.id)
      ) {
        const owners = getExpandedOwnerHubs(candidate);
        if (owners.length === 1 && owners[0].id === hub.id) {
          candidate.x += dx;
          candidate.y += dy;
        }
      }
    }
  }

  function containOwnSingleHubChildrenAndSyncBubbleRadii(): void {
    // 1. Pull non-pinned single-hub own children inside H.bubbleRadius - 20 (using immutable baseBubbleRadius - 25 to avoid ratcheting)
    for (const node of simNodes) {
      if (node.kind !== 'note' || node.userPinned || activeDragId === node.id) continue;
      const owners = getExpandedOwnerHubs(node);
      if (owners.length !== 1) continue;
      const hub = owners[0];
      const maxInnerDist = Math.max(hub.radius + 20, hub.baseBubbleRadius - 25);
      const dx = node.x - hub.x;
      const dy = node.y - hub.y;
      const dist = Math.hypot(dx, dy);
      if (dist > maxInnerDist && dist > 0.01) {
        const ux = dx / dist;
        const uy = dy / dist;
        node.x = hub.x + ux * maxInnerDist;
        node.y = hub.y + uy * maxInnerDist;
        const radialVel = (node.vx ?? 0) * ux + (node.vy ?? 0) * uy;
        if (radialVel > 0) {
          node.vx = (node.vx ?? 0) - radialVel * ux;
          node.vy = (node.vy ?? 0) - radialVel * uy;
        }
      }
    }

    // 2. Synchronize H.bubbleRadius with member children so simulation boundary matches computeHubContainmentBubble
    for (const hub of simNodes) {
      if (hub.kind !== 'hub') continue;
      if (hub.expandedChildCount <= 0) {
        hub.bubbleRadius = 0;
        continue;
      }
      let nextR = hub.baseBubbleRadius;
      let memberCount = 0;
      for (const note of simNodes) {
        if (note.kind !== 'note' || !note.clusterIds.includes(hub.id)) continue;
        memberCount += 1;
        const owners = getExpandedOwnerHubs(note);
        if (owners.length <= 1) {
          const d = Math.hypot(note.x - hub.x, note.y - hub.y) + 24;
          if (d > nextR) nextR = d;
        }
      }
      const countFloor = hub.radius + 32 + Math.sqrt(Math.max(memberCount, hub.expandedChildCount)) * 12;
      if (countFloor > nextR) nextR = countFloor;
      hub.bubbleRadius = nextR;
    }
  }

  function applyExpandedBubblePairPass(scale: number, applyVelocity: boolean): void {
    const cx = width / 2;
    const cy = height / 2;
    const expandedHubs = simNodes.filter(
      (n) => n.kind === 'hub' && n.expandedChildCount > 0 && n.bubbleRadius > 0,
    );
    for (let i = 0; i < expandedHubs.length; i += 1) {
      const h1 = expandedHubs[i];
      for (let j = i + 1; j < expandedHubs.length; j += 1) {
        const h2 = expandedHubs[j];
        const minDist = h1.bubbleRadius + h2.bubbleRadius + 28;
        const { ux, uy, dist } = separationUnitVector(
          h1.x,
          h1.y,
          h2.x,
          h2.y,
          cx,
          cy,
          h1.id,
          h2.id,
        );
        if (dist >= minDist) continue;
        const delta = (minDist - dist) * scale;
        const h1Locked =
          activeDragId === h1.id ||
          (h1.userPinned && !h2.userPinned && activeDragId !== h2.id);
        const h2Locked =
          activeDragId === h2.id ||
          (h2.userPinned && !h1.userPinned && activeDragId !== h1.id);

        if (h1Locked) {
          translateHubWithSingleClusterChildren(h2, ux * delta, uy * delta, true);
          if (applyVelocity) {
            h2.vx = (h2.vx ?? 0) + ux * delta * 0.35;
            h2.vy = (h2.vy ?? 0) + uy * delta * 0.35;
          }
        } else if (h2Locked) {
          translateHubWithSingleClusterChildren(h1, -ux * delta, -uy * delta, true);
          if (applyVelocity) {
            h1.vx = (h1.vx ?? 0) - ux * delta * 0.35;
            h1.vy = (h1.vy ?? 0) - uy * delta * 0.35;
          }
        } else {
          translateHubWithSingleClusterChildren(
            h1,
            -ux * delta * 0.5,
            -uy * delta * 0.5,
            h1.fx !== undefined,
          );
          translateHubWithSingleClusterChildren(
            h2,
            ux * delta * 0.5,
            uy * delta * 0.5,
            h2.fx !== undefined,
          );
          if (applyVelocity) {
            h1.vx = (h1.vx ?? 0) - ux * delta * 0.25;
            h1.vy = (h1.vy ?? 0) - uy * delta * 0.25;
            h2.vx = (h2.vx ?? 0) + ux * delta * 0.25;
            h2.vy = (h2.vy ?? 0) + uy * delta * 0.25;
          }
        }
      }
    }
  }

  function applyExpandedHubVsUnrelatedPass(scale: number, applyVelocity: boolean): void {
    const cx = width / 2;
    const cy = height / 2;
    const expandedHubs = simNodes.filter(
      (n) => n.kind === 'hub' && n.expandedChildCount > 0 && n.bubbleRadius > 0,
    );
    for (const h of expandedHubs) {
      const hBubbleR = h.bubbleRadius;
      for (const u of simNodes) {
        if (u.id === h.id) continue;
        // Expanded hub vs expanded hub is handled by applyExpandedBubblePairPass
        if (u.kind === 'hub' && u.expandedChildCount > 0) continue;
        if (u.kind === 'note') {
          if (u.clusterIds.includes(h.id)) continue;
          // Single-hub children of another expanded hub move cohesively with their own hub's bubble
          const uOwners = getExpandedOwnerHubs(u);
          if (uOwners.length === 1 && !u.userPinned) continue;
        }
        const uClearance =
          u.kind === 'hub' ? u.radius + u.cloudRadius + 10 : u.collideRadius + 6;
        const minDist = hBubbleR + uClearance + 22;
        const { ux, uy, dist } = separationUnitVector(
          h.x,
          h.y,
          u.x,
          u.y,
          cx,
          cy,
          h.id,
          u.id,
        );
        if (dist >= minDist) continue;
        const delta = (minDist - dist) * scale;
        const hPinned = h.userPinned || activeDragId === h.id;
        const uPinned = u.userPinned || activeDragId === u.id;
        const isOtherExpandedChild = u.kind === 'note' && getExpandedOwnerHubs(u).length > 0;

        if (hPinned && (!uPinned || activeDragId === h.id)) {
          u.x += ux * delta;
          u.y += uy * delta;
          if (u.fx !== undefined) {
            u.fx = u.x;
            u.fy = u.y;
          }
          if (applyVelocity) {
            u.vx = (u.vx ?? 0) + ux * delta * 0.4;
            u.vy = (u.vy ?? 0) + uy * delta * 0.4;
          }
        } else if (uPinned) {
          translateHubWithSingleClusterChildren(h, -ux * delta, -uy * delta, h.fx !== undefined);
          if (applyVelocity) {
            h.vx = (h.vx ?? 0) - ux * delta * 0.4;
            h.vy = (h.vy ?? 0) - uy * delta * 0.4;
          }
        } else if (isOtherExpandedChild) {
          u.x += ux * delta;
          u.y += uy * delta;
          if (applyVelocity) {
            u.vx = (u.vx ?? 0) + ux * delta * 0.35;
            u.vy = (u.vy ?? 0) + uy * delta * 0.35;
          }
        } else {
          u.x += ux * delta * 0.8;
          u.y += uy * delta * 0.8;
          translateHubWithSingleClusterChildren(h, -ux * delta * 0.2, -uy * delta * 0.2, false);
          if (applyVelocity) {
            u.vx = (u.vx ?? 0) + ux * delta * 0.35;
            u.vy = (u.vy ?? 0) + uy * delta * 0.35;
            h.vx = (h.vx ?? 0) - ux * delta * 0.12;
            h.vy = (h.vy ?? 0) - uy * delta * 0.12;
          }
        }
      }
    }
  }

  function enforceExpandedBubbleBoundaries(): void {
    if (!simulation.force('expandedBubbleExclusion')) return;
    for (let pass = 0; pass < 3; pass += 1) {
      containOwnSingleHubChildrenAndSyncBubbleRadii();
      applyExpandedBubblePairPass(1, false);
      applyExpandedHubVsUnrelatedPass(1, false);
    }
    containOwnSingleHubChildrenAndSyncBubbleRadii();
    applyExpandedBubblePairPass(1, false);
  }

  function rebuildForces(): void {
    const cx = width / 2;
    const cy = height / 2;
    simulation.nodes(simNodes);
    simulation
      .force(
        'link',
        forceLink<SimElasticNode, SimElasticLink>(simLinks)
          .id((d) => d.id)
          .distance((l) => l.distance)
          .strength((l) => l.strength),
      )
      .force(
        'charge',
        forceManyBody<SimElasticNode>()
          .strength((d) => d.charge)
          .distanceMax(580),
      )
      .force(
        'collide',
        forceCollide<SimElasticNode>((d) => d.collideRadius)
          .strength(0.88)
          .iterations(2),
      )
      .force('expandedBubbleExclusion', (alpha: number) => {
        for (const node of simNodes) {
          if (
            node.kind === 'note' &&
            node.clusterIds.length > 0 &&
            !node.userPinned &&
            activeDragId !== node.id
          ) {
            if (focusedSubnodeId && node.id === focusedSubnodeId) continue;
            const primaryHub = nodesById.get(node.clusterIds[0]);
            if (primaryHub) {
              node.vx = (node.vx ?? 0) + (primaryHub.x - node.x) * 0.05 * alpha;
              node.vy = (node.vy ?? 0) + (primaryHub.y - node.y) * 0.05 * alpha;
            }
          }
        }
        containOwnSingleHubChildrenAndSyncBubbleRadii();
        const forceScale = Math.min(1, Math.max(0.25, alpha * 0.9));
        applyExpandedBubblePairPass(forceScale, true);
        applyExpandedHubVsUnrelatedPass(forceScale, true);
      })
      .force(
        'x',
        forceX<SimElasticNode>((d) => {
          if (focusedSubnodeId && d.id === focusedSubnodeId) return cx;
          if (focusedClusterId && d.id === focusedClusterId) return cx;
          return cx;
        }).strength((d) => {
          if (focusedSubnodeId && d.id === focusedSubnodeId) return 0.24;
          if (focusedClusterId && d.id === focusedClusterId) return 0.22;
          if (d.kind === 'hub') return d.expandedChildCount > 0 ? 0.012 : 0.05;
          return d.clusterIds.length === 0 ? 0.08 : 0;
        }),
      )
      .force(
        'y',
        forceY<SimElasticNode>((d) => {
          if (focusedSubnodeId && d.id === focusedSubnodeId) return cy;
          if (focusedClusterId && d.id === focusedClusterId) return cy;
          return cy;
        }).strength((d) => {
          if (focusedSubnodeId && d.id === focusedSubnodeId) return 0.24;
          if (focusedClusterId && d.id === focusedClusterId) return 0.22;
          if (d.kind === 'hub') return d.expandedChildCount > 0 ? 0.012 : 0.05;
          return d.clusterIds.length === 0 ? 0.08 : 0;
        }),
      );
  }

  function buildSnapshot(): LiveGalaxyPhysicsSnapshot {
    const hubPositions = new Map<string, { x: number; y: number }>();
    const notePositions = new Map<string, { x: number; y: number }>();
    for (const node of simNodes) {
      const pos = {
        x: finiteCoord(node.x, width / 2),
        y: finiteCoord(node.y, height / 2),
      };
      if (node.kind === 'hub') {
        hubPositions.set(node.id, pos);
      } else {
        notePositions.set(node.id, pos);
      }
    }
    return {
      hubPositions,
      notePositions,
      alpha: Math.round(simulation.alpha() * 10000) / 10000,
      running,
    };
  }

  function stopLoop(): void {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
    running = false;
    simulation.stop();
  }

  function stepFrame(): void {
    rafId = null;
    if (!running) return;
    simulation.tick(2);
    enforceExpandedBubbleBoundaries();
    if (simulation.alpha() < GALAXY_PHYSICS_ALPHA_MIN && activeDragId === null) {
      running = false;
      simulation.stop();
      const snap = buildSnapshot();
      onUpdate?.(snap);
      return;
    }
    const snap = buildSnapshot();
    onUpdate?.(snap);
    if (running) {
      rafId = reqFrame(stepFrame);
    }
  }

  function triggerReheat(targetAlpha = 0.38): LiveGalaxyPhysicsSnapshot {
    const reduced = detectPrefersReducedMotion(options?.prefersReducedMotion);
    const nextAlpha = Math.max(simulation.alpha(), targetAlpha);
    simulation.alpha(nextAlpha);
    if (reduced) {
      stopLoop();
      // Instant deterministic settle under prefers-reduced-motion
      let guard = 0;
      while (simulation.alpha() >= GALAXY_PHYSICS_ALPHA_MIN && guard < 120) {
        simulation.tick(1);
        enforceExpandedBubbleBoundaries();
        guard += 1;
      }
      enforceExpandedBubbleBoundaries();
      simulation.alpha(0);
      const snap = buildSnapshot();
      onUpdate?.(snap);
      return snap;
    }
    // Run 2 immediate ticks so synchronous callers/drags feel instant
    simulation.tick(2);
    enforceExpandedBubbleBoundaries();
    if (simulation.alpha() < GALAXY_PHYSICS_ALPHA_MIN && activeDragId === null) {
      stopLoop();
      const snap = buildSnapshot();
      onUpdate?.(snap);
      return snap;
    }
    running = true;
    if (rafId === null) {
      rafId = reqFrame(stepFrame);
    }
    const snap = buildSnapshot();
    onUpdate?.(snap);
    return snap;
  }

  return {
    syncGraph(input: LiveGalaxyPhysicsInput, reheatAlpha = 0.32): LiveGalaxyPhysicsSnapshot {
      width = input.width || 960;
      height = input.height || 560;
      focusedClusterId = input.focusedClusterId ?? null;
      focusedSubnodeId = input.focusedSubnodeId ?? null;
      currentNoteEdges = [...input.noteEdges];

      const memberNoteCounts = new Map<string, number>();
      const seenInputNotes = new Set<string>();
      for (const note of input.notes) {
        if (seenInputNotes.has(note.id)) continue;
        seenInputNotes.add(note.id);
        for (const cid of note.clusterIds) {
          memberNoteCounts.set(cid, (memberNoteCounts.get(cid) ?? 0) + 1);
        }
      }

      const nextNodes: SimElasticNode[] = [];
      const seen = new Set<string>();

      for (const hub of input.hubs) {
        if (seen.has(hub.id)) continue;
        seen.add(hub.id);
        const existing = nodesById.get(hub.id);
        const expandedCount = Math.max(
          hub.expandedChildCount ?? 0,
          memberNoteCounts.get(hub.id) ?? 0,
        );
        const collideRadius = Math.max(24, hub.radius + 16);
        const fallbackBubbleR = computeFallbackBubbleRadius(hub.radius, expandedCount);
        const baseBubbleRadius =
          expandedCount > 0 ? Math.max(fallbackBubbleR, hub.bubbleRadius ?? 0) : 0;
        const x = existing ? finiteCoord(existing.x, hub.x) : finiteCoord(hub.x, width / 2);
        const y = existing ? finiteCoord(existing.y, hub.y) : finiteCoord(hub.y, height / 2);
        const userPinned = Boolean(hub.pinned || existing?.userPinned);
        const node: SimElasticNode = {
          id: hub.id,
          kind: 'hub',
          clusterIds: [hub.id],
          x,
          y,
          vx: existing?.vx ?? 0,
          vy: existing?.vy ?? 0,
          ...(userPinned || activeDragId === hub.id
            ? { fx: hub.pinned ? hub.x : x, fy: hub.pinned ? hub.y : y }
            : {}),
          radius: hub.radius,
          cloudRadius: hub.cloudRadius,
          expandedChildCount: expandedCount,
          baseBubbleRadius,
          bubbleRadius: baseBubbleRadius,
          collideRadius,
          charge: expandedCount > 0 ? -480 : -340,
          userPinned,
        };
        nodesById.set(hub.id, node);
        nextNodes.push(node);
      }

      for (const note of input.notes) {
        if (seen.has(note.id)) continue;
        seen.add(note.id);
        const existing = nodesById.get(note.id);
        const x = existing ? finiteCoord(existing.x, note.x) : finiteCoord(note.x, width / 2);
        const y = existing ? finiteCoord(existing.y, note.y) : finiteCoord(note.y, height / 2);
        const isMoc = note.visualKind === 'moc';
        const userPinned = Boolean(note.pinned || existing?.userPinned);
        const node: SimElasticNode = {
          id: note.id,
          kind: 'note',
          visualKind: note.visualKind,
          clusterIds: note.clusterIds,
          x,
          y,
          vx: existing?.vx ?? 0,
          vy: existing?.vy ?? 0,
          ...(userPinned || activeDragId === note.id
            ? { fx: note.pinned ? note.x : x, fy: note.pinned ? note.y : y }
            : {}),
          radius: isMoc ? 11 : 8.5,
          cloudRadius: 0,
          expandedChildCount: 0,
          baseBubbleRadius: 0,
          bubbleRadius: 0,
          collideRadius: isMoc ? 22 : 15,
          charge: isMoc ? -135 : -75,
          userPinned,
        };
        nodesById.set(note.id, node);
        nextNodes.push(node);
      }

      for (const oldId of [...nodesById.keys()]) {
        if (!seen.has(oldId)) nodesById.delete(oldId);
      }

      simNodes = nextNodes;
      containOwnSingleHubChildrenAndSyncBubbleRadii();

      const nextLinks: SimElasticLink[] = [];

      for (const edge of input.hubEdges) {
        const a = nodesById.get(edge.from);
        const b = nodesById.get(edge.to);
        if (!a || !b || a === b) continue;
        const aEffectiveR =
          a.expandedChildCount > 0 ? a.bubbleRadius : a.radius + a.cloudRadius + 16;
        const bEffectiveR =
          b.expandedChildCount > 0 ? b.bubbleRadius : b.radius + b.cloudRadius + 16;
        const eitherExpanded = a.expandedChildCount > 0 || b.expandedChildCount > 0;
        const baseStrength = Math.min(0.85, 0.25 + Math.log1p(Math.max(1, edge.weight)) * 0.14);
        nextLinks.push({
          source: a.id,
          target: b.id,
          kind: 'hub-hub',
          distance: Math.max(aEffectiveR + bEffectiveR + 36, a.collideRadius + b.collideRadius + 28),
          strength: eitherExpanded ? Math.min(0.16, baseStrength * 0.35) : baseStrength,
        });
      }

      // Hub-to-child containment tether springs (compact Fermat/ring packing inside bubble)
      const hubMocIndex = new Map<string, number>();
      const hubLeafIndex = new Map<string, number>();
      for (const note of input.notes) {
        const noteNode = nodesById.get(note.id);
        if (!noteNode) continue;
        for (const cid of note.clusterIds) {
          const hubNode = nodesById.get(cid);
          if (!hubNode) continue;
          const isMoc = note.visualKind === 'moc';
          let targetDistance: number;
          if (isMoc) {
            const mIdx = hubMocIndex.get(cid) ?? 0;
            hubMocIndex.set(cid, mIdx + 1);
            targetDistance = hubNode.radius + 34 + Math.floor(mIdx / 8) * 24;
          } else {
            const lIdx = hubLeafIndex.get(cid) ?? 0;
            hubLeafIndex.set(cid, lIdx + 1);
            targetDistance = hubNode.radius + 40 + Math.sqrt(lIdx) * 19;
          }
          nextLinks.push({
            source: hubNode.id,
            target: noteNode.id,
            kind: 'hub-child',
            distance: targetDistance,
            strength: isMoc ? 0.78 : 0.68,
          });
        }
      }

      // Note-to-note wikilink springs
      for (const edge of input.noteEdges) {
        const a = nodesById.get(edge.fromId);
        const b = nodesById.get(edge.toId);
        if (!a || !b || a === b) continue;
        nextLinks.push({
          source: a.id,
          target: b.id,
          kind: 'note-note',
          distance: 56,
          strength: 0.56,
        });
      }

      simLinks = nextLinks;
      rebuildForces();
      return triggerReheat(reheatAlpha);
    },

    reheat(targetAlpha = 0.38): LiveGalaxyPhysicsSnapshot {
      return triggerReheat(targetAlpha);
    },

    dragStart(_kind: 'hub' | 'note', id: string, x: number, y: number): void {
      activeDragId = id;
      const node = nodesById.get(id);
      if (node) {
        node.x = x;
        node.y = y;
        node.fx = x;
        node.fy = y;
        node.userPinned = true;
      }
    },

    dragMove(kind: 'hub' | 'note', id: string, x: number, y: number): LiveGalaxyPhysicsSnapshot {
      activeDragId = id;
      const node = nodesById.get(id);
      if (!node) return buildSnapshot();
      const dx = x - node.x;
      const dy = y - node.y;
      node.x = x;
      node.y = y;
      node.fx = x;
      node.fy = y;
      node.userPinned = true;

      if (kind === 'hub' && (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)) {
        // Hub-to-child containment tether entrainment: unpin children & connected web so they pull smoothly with the hub
        const childSet = new Set<string>();
        for (const candidate of simNodes) {
          if (candidate.kind === 'note' && candidate.clusterIds.includes(id)) {
            childSet.add(candidate.id);
            candidate.fx = undefined;
            candidate.fy = undefined;
            candidate.userPinned = false;
            candidate.x += dx;
            candidate.y += dy;
          }
        }
        // Also entrain notes connected via wikilinks to this hub's children
        for (const edge of currentNoteEdges) {
          const peerId = childSet.has(edge.fromId)
            ? edge.toId
            : childSet.has(edge.toId)
              ? edge.fromId
              : null;
          if (peerId && !childSet.has(peerId)) {
            const peer = nodesById.get(peerId);
            if (peer && peer.kind === 'note') {
              peer.fx = undefined;
              peer.fy = undefined;
              peer.userPinned = false;
              peer.x += dx * 0.65;
              peer.y += dy * 0.65;
            }
          }
        }
      }
      return triggerReheat(0.52);
    },

    dragEnd(_kind: 'hub' | 'note', id: string): LiveGalaxyPhysicsSnapshot {
      if (activeDragId === id) {
        activeDragId = null;
      }
      return triggerReheat(0.28);
    },

    tick(steps = 1): LiveGalaxyPhysicsSnapshot {
      simulation.tick(Math.max(1, steps));
      enforceExpandedBubbleBoundaries();
      if (simulation.alpha() < GALAXY_PHYSICS_ALPHA_MIN && activeDragId === null) {
        stopLoop();
      }
      const snap = buildSnapshot();
      onUpdate?.(snap);
      return snap;
    },

    getSnapshot(): LiveGalaxyPhysicsSnapshot {
      return buildSnapshot();
    },

    getAlpha(): number {
      return simulation.alpha();
    },

    isRunning(): boolean {
      return running;
    },

    stop(): void {
      stopLoop();
    },
  };
}
