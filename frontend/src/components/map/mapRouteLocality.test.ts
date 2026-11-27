import { describe, expect, test } from 'vitest';
import { computeMapRoutes, type MapRouteRequest, type MapRoutesResult } from './computeMapRoutes';
import {
  LAYOUT_METRICS, type Box, type MapEdge, type MapGraph, type MapOrganization, type MapPhase,
  type MapReport, type MapTaskNode,
} from './mapGraphModel';
import { EMPTY_PLANE_ANCHORS, layoutContinuousPlane, type PlaneLayoutResult } from './mapPlaneModel';
import { graphForReportsMode, groupReportsByTask } from './mapReportGroups';

/*
 * Card cf7d9c83 (owner ruling E833): with many small projects stacked in one
 * narrow column above one wide project, links between the small projects
 * left the column, ran far out into empty plane to ONE shared point and came
 * back.
 *
 * The corridor router took its corridors from the gaps between obstacle
 * spans merged across the WHOLE plane. The wide project spans past the
 * column, so the gap beside the column was missing from that merged list;
 * the nearest "corridor" on that side was the first gap in the wide project
 * (between two of its phases, or past its far end), and every such link was
 * sent there and back (the curved simplifier then drew the two long legs as
 * diagonals meeting at one point). A corridor only has to be clear where the
 * route actually runs.
 *
 * The fixture is synthetic, with the production shape: eight one-phase
 * projects (one of them stuck) over a six-phase project, links between
 * non-adjacent small projects and a chain inside the wide one.
 */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fixture(): MapGraph {
  const nodes: MapTaskNode[] = [];
  const phases: MapPhase[] = [];
  const edges: MapEdge[] = [];
  const reports: MapReport[] = [];
  const small: Record<string, string[]> = {};
  let next = 1000;
  'ABCDEFGH'.split('').forEach((p, i) => {
    const phaseId = id(100 + i);
    phases.push({ id: phaseId, name: `Phase ${p}`, goal: null, projectId: id(10 + i), position: 0 });
    small[p] = [];
    for (let t = 0; t < 2; t += 1) {
      const taskId = id(next++);
      small[p].push(taskId);
      nodes.push({ id: taskId, title: `Task ${p}${t + 1}`, status: p === 'C' ? 'stuck' : t ? 'todo' : 'in-progress',
        priority: 'normal', project: `Project ${p}`, phaseId, updated: '2026-11-10T10:00:00.000Z' });
    }
  });
  const wide: string[] = [];
  for (let ph = 0; ph < 6; ph += 1) {
    const phaseId = id(200 + ph);
    phases.push({ id: phaseId, name: `Wide phase ${ph + 1}`, goal: null, projectId: id(99), position: ph });
    for (let t = 0; t < 6; t += 1) {
      const taskId = id(next++);
      wide.push(taskId);
      nodes.push({ id: taskId, title: `Wide task ${ph + 1}.${t + 1}`, status: 'todo', priority: 'normal',
        project: 'Project Wide', phaseId, updated: '2026-11-10T10:00:00.000Z' });
      if (t > 0) edges.push({ from: taskId, to: wide[wide.length - 2], kind: 'dependency' });
    }
  }
  edges.push({ from: small.E[0], to: small.A[0], kind: 'dependency' });
  edges.push({ from: small.F[0], to: small.B[1], kind: 'dependency' });
  edges.push({ from: small.G[1], to: small.C[0], kind: 'dependency' });
  edges.push({ from: small.H[0], to: small.D[0], kind: 'knowledge' });
  nodes.forEach((node, i) => {
    if (i % 5 === 0) for (let r = 0; r < 2; r += 1) {
      reports.push({ id: id(5000 + i * 2 + r), taskId: node.id, title: `Report ${i}.${r}` });
    }
  });
  return { nodes, edges, phases, reports };
}

/** The obstacle sets MapView hands the router: at reading zoom every painted
 * box; zoomed out to fit, the containers that have taken over from the task
 * furniture (lanes, chips and phase bands culled), plus the tiles. */
const OBSTACLE_KINDS = {
  painted: ['tile', 'pill', 'lane', 'chip', 'band', 'container'],
  fitted: ['tile', 'container'],
} as const;

/** As MapView routes the plane: task links route as 'flow' around the obstacle set. */
function routesOf(layout: PlaneLayoutResult, graph: MapGraph, organization: MapOrganization, scale: number,
  kinds: readonly string[] = OBSTACLE_KINDS.painted) {
  const tiles = new Map(layout.elements.filter(e => e.kind === 'tile').map(e => [e.id, e as Box]));
  const obstacles: Box[] = layout.elements
    .filter(e => kinds.includes(e.kind))
    .map(({ x, y, w, h }) => ({ x, y, w, h }));
  const requests: MapRouteRequest[] = [];
  for (const edge of graph.edges) {
    const source = tiles.get(edge.to), target = tiles.get(edge.from);
    if (source && target) requests.push({ key: `${edge.from}>${edge.to}`, source, target, mode: 'flow' });
  }
  const envelope = layout.worldBounds ?? { x: 0, y: 0, w: layout.width, h: layout.height };
  return computeMapRoutes({ requests, obstacles, envelope, organization, scale });
}

/** How far a link may run outside every drawn group: two lane gaps. Links
 * routed side by side keep a separation between them, so the outermost of
 * several parallel links runs a little further out than the gap between two
 * lanes; the reported fault ran thousands of units out. */
const MARGIN = 2 * LAYOUT_METRICS.laneGapY;

/**
 * Every point of every link between drawn endpoints lies inside the union of
 * the drawn groups (project containers and phase bands), each grown by
 * MARGIN. A link may run beside a group and through the gap between two,
 * never out into plane no group occupies. Segments are sampled every 8 units,
 * so a straight run or a diagonal shortcut through empty plane is caught, not
 * just its corners.
 */
function strays(layout: PlaneLayoutResult, routes: MapRoutesResult): string[] {
  const groups = layout.elements.filter(e => e.kind === 'container' || e.kind === 'band');
  const outside = (x: number, y: number) => Math.min(...groups.map(g => Math.hypot(
    Math.max(g.x - x, 0, x - g.x - g.w), Math.max(g.y - y, 0, y - g.y - g.h))));
  const found: string[] = [];
  for (const { key, route } of routes) {
    const points = route.points ?? [];
    if (points.length < 2) { found.push(`${key} has no route points`); continue; }
    let worst = 0, at = '';
    for (let i = 1; i < points.length; i += 1) {
      const [ax, ay] = points[i - 1], [bx, by] = points[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 8));
      for (let s = 0; s <= steps; s += 1) {
        const x = ax + (bx - ax) * s / steps, y = ay + (by - ay) * s / steps;
        const distance = outside(x, y);
        if (distance > worst) { worst = distance; at = `${Math.round(x)},${Math.round(y)}`; }
      }
    }
    if (worst > MARGIN) found.push(`${key} runs ${Math.round(worst)} out at ${at}`);
  }
  return found;
}

describe.each(['horizontal', 'vertical'] as const)('%s: links stay beside the drawn groups (E833)', organization => {
  test.each(['collapsed', 'expanded'] as const)('reports %s: fresh layout, live update and Re-pack', mode => {
    const read = fixture();
    const graph = graphForReportsMode(read, mode, groupReportsByTask(read.reports));
    const fresh = layoutContinuousPlane(graph, {}, organization, EMPTY_PLANE_ANCHORS);
    // The session's order fed back (a live update), then Re-pack: the order is discarded and laid out afresh.
    const session = layoutContinuousPlane(graph, {}, organization, fresh.anchors);
    const repacked = layoutContinuousPlane(graph, {}, organization, EMPTY_PLANE_ANCHORS);
    for (const [name, layout] of [['fresh', fresh], ['session', session], ['re-pack', repacked]] as const) {
      for (const [set, kinds] of Object.entries(OBSTACLE_KINDS)) for (const scale of [0.2, 0.35, 0.5, 1]) {
        const routes = routesOf(layout, graph, organization, scale, kinds);
        expect(routes).toHaveLength(graph.edges.length);
        expect(strays(layout, routes), `${organization} ${mode} ${name} ${set} scale ${scale}`).toEqual([]);
      }
    }
  });
});

test('the fixture has the reported shape: a narrow column over a wide project, with cross-project links', () => {
  // Guards against a fixture that proves nothing.
  const graph = fixture();
  const layout = layoutContinuousPlane(graph, {}, 'horizontal', EMPTY_PLANE_ANCHORS);
  const containers = layout.elements.filter(e => e.kind === 'container');
  const column = containers.filter(c => c.w < 600);
  const wide = containers.filter(c => c.w > 2000);
  expect(column).toHaveLength(8);
  expect(wide).toHaveLength(1);
  const columnRight = Math.max(...column.map(c => c.x + c.w));
  const columnBottom = Math.max(...column.map(c => c.y + c.h));
  expect(wide[0].y).toBeGreaterThan(columnBottom);
  const columnLeft = Math.min(...column.map(c => c.x));
  // The four cross-project links must leave the column (on either side) to get
  // round the projects between their ends, and must not be given up as unrouted.
  const routes = routesOf(layout, graph, 'horizontal', 0.2);
  const around = routes.filter(r => (r.route.points ?? [])
    .some(([x, y]) => (x > columnRight || x < columnLeft) && y < columnBottom));
  expect(around.length).toBeGreaterThanOrEqual(4);
  for (const r of around) expect(r.route.clipped, r.key).toBe(false);
});
