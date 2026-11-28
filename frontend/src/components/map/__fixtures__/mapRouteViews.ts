import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MapRouteRequest, MapRoutesInput } from '../computeMapRoutes';
import {
  aggregateEdgesToDraw, rollUpEdges, type Box, type MapEdge, type MapGraph, type MapOrganization, type MapPhase,
  type MapReport, type MapTaskNode, type PlacedReportPill, type PlacedTile,
} from '../mapGraphModel';
import {
  FADE_EPSILON, PLANE_METRICS, planeDetailBand, planeFade, type PlaneLayoutResult,
} from '../mapPlaneModel';
import { taskOfReportGroup } from '../mapReportGroups';
import { DETAIL_MATRIX } from '../useMapData';
import { planeFitScale } from '../useMapViewState';

/*
 * TEST SUPPORT, never imported by the app (card cf7d9c83, E833). The
 * anonymized shape of the production Map read the owner reported from, and
 * the route input MapView builds for one view of the continuous plane. Shared
 * by mapRoutePairedLength.test.ts and mapRouteCacheSequence.test.ts.
 */
interface Shape {
  statuses: string[]; priorities: string[]; kinds: string[]; projectsWithoutName: number[];
  phases: Array<[number, number]>; nodes: Array<[number, number, number, number | null, number]>;
  edges: Array<[number, number, number]>;
}
const uuid = (ns: number, n: number) => `00000000-0000-4000-${String(8000 + ns)}-${String(n).padStart(12, '0')}`;

export function productionShapeGraph(): MapGraph {
  const shape = JSON.parse(readFileSync(join(__dirname, 'map-production-shape.json'), 'utf8')) as Shape;
  const project = (i: number) => (shape.projectsWithoutName.includes(i) ? null : `Project ${i}`);
  const phases: MapPhase[] = shape.phases.map(([p, position], k) => ({
    id: uuid(1, k), name: `Phase ${k}`, goal: null, projectId: uuid(2, p), position }));
  const nodes: MapTaskNode[] = [];
  const reports: MapReport[] = [];
  let reportId = 0;
  shape.nodes.forEach(([status, priority, p, phase, reportCount], k) => {
    nodes.push({ id: uuid(3, k), title: `Task ${k}`, status: shape.statuses[status] as MapTaskNode['status'],
      priority: shape.priorities[priority] as MapTaskNode['priority'], project: project(p),
      phaseId: phase === null ? null : uuid(1, phase), updated: '2026-11-10T10:00:00.000Z' });
    for (let r = 0; r < reportCount; r += 1) {
      reportId += 1;
      reports.push({ id: uuid(4, reportId), taskId: uuid(3, k), title: `Report ${reportId}` });
    }
  });
  const edges: MapEdge[] = shape.edges.map(([from, to, kind]) => ({
    from: uuid(3, from), to: uuid(3, to), kind: shape.kinds[kind] as MapEdge['kind'] }));
  return { nodes, edges, phases, reports };
}

/* MapView's own values (MapView.tsx: CULL_MARGIN, EDGE_DENSITY_THRESHOLD,
 * routeScale), restated because MapView is a component module. */
export const CULL_MARGIN = 240;
export const EDGE_DENSITY_THRESHOLD = 60;
export const routeScale = (scale: number) => (scale >= 1 ? 1 : scale >= 0.5 ? 0.5 : scale >= 0.35 ? 0.35 : 0.2);
export const VIEWPORT = { width: 1600, height: 900 };

export interface View { name: string; scale: number; offsetX: number; offsetY: number }

export function fitView(layout: PlaneLayoutResult): View {
  const bounds = layout.worldBounds ?? { x: 0, y: 0, w: layout.width, h: layout.height };
  const scale = planeFitScale({ width: bounds.w, height: bounds.h }, VIEWPORT);
  return { name: 'fit', scale, offsetX: (VIEWPORT.width - bounds.w * scale) / 2 - bounds.x * scale,
    offsetY: (VIEWPORT.height - bounds.h * scale) / 2 - bounds.y * scale };
}
export const zoomView = (name: string, scale: number, [cx, cy]: readonly [number, number]): View =>
  ({ name, scale, offsetX: VIEWPORT.width / 2 - cx * scale, offsetY: VIEWPORT.height / 2 - cy * scale });

/**
 * The route input MapView builds for one view of the continuous plane:
 * obstacles = the tiles and Report pills drawn in the viewport, the lane
 * headers and band chips culled to it, and only the phase and project
 * containers that carry ink at this zoom (MapView.tsx `visibleFurniture`,
 * `edgeObstacles`); requests = the task links with an end in the viewport,
 * the container links when no tile is drawn (`planeEdges`), and the Report
 * links when the band draws Reports, in MapView's order.
 */
export function mapViewRouteInput(layout: PlaneLayoutResult, graph: MapGraph, organization: MapOrganization,
  view: View): MapRoutesInput & { onScreen: Set<string> } {
  const fade = planeFade(layout.elements, view.scale);
  const detail = DETAIL_MATRIX[({ full: 'close', compact: 'mid', aggregate: 'overview', silhouette: 'far' } as const)[
    planeDetailBand(PLANE_METRICS.tileCellW * view.scale)]];
  const cull = { left: (-view.offsetX - CULL_MARGIN) / view.scale, top: (-view.offsetY - CULL_MARGIN) / view.scale,
    right: (VIEWPORT.width - view.offsetX + CULL_MARGIN) / view.scale,
    bottom: (VIEWPORT.height - view.offsetY + CULL_MARGIN) / view.scale };
  const inCull = (b: Box) => b.x + b.w >= cull.left && b.x <= cull.right && b.y + b.h >= cull.top && b.y <= cull.bottom;
  const tiles = layout.elements.filter((e): e is PlacedTile => e.kind === 'tile');
  const tileById = new Map(tiles.map(t => [t.id, t]));
  const taskAlpha = (id: string) => fade.task.get(id) ?? 0;
  const eligible = tiles.filter(t => taskAlpha(t.id) > FADE_EPSILON);
  const visibleTiles = eligible.filter(inCull);
  const onScreen = new Set(visibleTiles.map(t => t.id));
  const inkIds = new Set(eligible.map(t => t.id));
  const pills = layout.elements.filter((e): e is PlacedReportPill => e.kind === 'pill');
  const visiblePills = pills.filter(p => onScreen.has(p.taskId) || (inkIds.has(p.taskId) && inCull(p)));
  const drawnPills = visiblePills.filter(p => detail.reports || taskOfReportGroup(p.reportId) !== null);
  const containers: Box[] = [];
  const aggregateBox = new Map<string, Box & { alpha: number }>();
  for (const e of layout.elements) {
    if (e.kind === 'band') {
      const alpha = fade.phase.get(e.id) ?? 0;
      aggregateBox.set(`phase:${e.laneId}\u0000${e.id.slice(`band:${e.laneId}:`.length)}`, { ...box(e), alpha });
      if (e.facts && alpha > FADE_EPSILON) containers.push(box(e));
    } else if (e.kind === 'container') {
      const alpha = fade.project.get(e.id) ?? 0;
      aggregateBox.set(`project:${e.laneId}`, { ...box(e), alpha });
      if (alpha > FADE_EPSILON) containers.push(box(e));
    }
  }
  const obstacles: Box[] = [...visibleTiles, ...drawnPills,
    ...layout.elements.filter(e => (e.kind === 'lane' || e.kind === 'chip') && inCull(e)), ...containers];

  const requests: MapRouteRequest[] = [];
  for (const edge of graph.edges) {
    if (!tileById.has(edge.from) || !tileById.has(edge.to)) continue;
    if (!onScreen.has(edge.from) && !onScreen.has(edge.to)) continue;
    const source = tileById.get(edge.to)!, target = tileById.get(edge.from)!;
    if (Math.min(taskAlpha(edge.from), taskAlpha(edge.to)) > FADE_EPSILON) {
      requests.push({ key: JSON.stringify(['task', edge.kind, edge.from, edge.to]), source, target, mode: 'flow' });
    }
  }
  if (visibleTiles.length === 0) {
    const laneOf = (id: string) => (id.startsWith('project:') ? null : id.slice('phase:'.length).split('\u0000')[0]);
    for (const tier of ['phase', 'project'] as const) {
      const drawn = aggregateEdgesToDraw(rollUpEdges(graph, tier).edges, EDGE_DENSITY_THRESHOLD, null, edge => {
        const from = laneOf(edge.from), to = laneOf(edge.to);
        return from === null || to === null || from !== to;
      }, null);
      for (const edge of drawn) {
        const source = aggregateBox.get(edge.to), target = aggregateBox.get(edge.from);
        if (source && target && Math.min(source.alpha, target.alpha) > FADE_EPSILON) requests.push({
          key: JSON.stringify(['plane', tier, edge.kind, edge.from, edge.to]), source, target, mode: 'flow' });
      }
    }
  }
  if (detail.reports) for (const pill of visiblePills) {
    const target = tileById.get(pill.taskId);
    if (target) requests.push({ key: JSON.stringify(['report', pill.id]), source: pill, target, mode: 'flow', report: true });
  }
  const envelope = layout.worldBounds ?? { x: 0, y: 0, w: layout.width, h: layout.height };
  return { requests, obstacles, envelope, organization, scale: routeScale(view.scale), onScreen };
}
function box(b: Box): Box { return { x: b.x, y: b.y, w: b.w, h: b.h }; }

export function inkLength(points: ReadonlyArray<readonly [number, number]> | undefined): number {
  let length = 0;
  for (let i = 1; i < (points?.length ?? 0); i += 1) {
    length += Math.hypot(points![i][0] - points![i - 1][0], points![i][1] - points![i - 1][1]);
  }
  return length;
}

/**
 * A seeded dense graph of the reported kind (round-2 review 25918b41): one
 * wide project, then 14 narrow one-phase projects with dense links inside the
 * column, two-way pairs, self links, and links from the column into the wide
 * project, plus a few tasks with no project. Synthetic, deterministic.
 */
export function seededDenseGraph(seed: number): MapGraph {
  let state = seed;
  const rnd = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff; };
  const pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)];
  const statuses: MapTaskNode['status'][] = ['todo', 'in-progress', 'review', 'stuck'];
  const priorities: MapTaskNode['priority'][] = ['low', 'normal', 'high', 'urgent'];
  const specs = [{ phases: 7, tasks: 9, noProject: false },
    ...Array.from({ length: 14 }, (_, i) => ({ phases: 1, tasks: 2 + (i % 4), noProject: false })),
    { phases: 1, tasks: 5, noProject: true }];
  const nodes: MapTaskNode[] = [], phases: MapPhase[] = [], edges: MapEdge[] = [], reports: MapReport[] = [];
  let task = 0, phase = 0, report = 0;
  const byProject: string[][] = [];
  specs.forEach((spec, p) => {
    const list: string[] = [];
    for (let ph = 0; ph < spec.phases; ph += 1) {
      const phaseId = uuid(1, phase++);
      phases.push({ id: phaseId, name: `Phase ${p}.${ph}`, goal: null, projectId: uuid(2, p), position: ph + 1 });
      for (let t = 0; t < spec.tasks; t += 1) {
        const id = uuid(3, task++);
        nodes.push({ id, title: `Task ${task}`, status: pick(statuses), priority: pick(priorities),
          project: spec.noProject ? null : `Project ${p}`, phaseId, updated: '2026-11-10T10:00:00.000Z' });
        const count = Math.floor(rnd() * 4);
        for (let r = 0; r < count; r += 1) { report += 1; reports.push({ id: uuid(4, report), taskId: id, title: `Report ${report}` }); }
        if (list.length && rnd() < 0.6) edges.push({ from: id, to: list[list.length - 1], kind: 'dependency' });
        list.push(id);
      }
    }
    byProject.push(list);
  });
  for (let i = 1; i < byProject.length; i += 1) for (let j = i + 1; j < byProject.length; j += 1) if (rnd() < 0.35) {
    const a = pick(byProject[i]), b = pick(byProject[j]);
    edges.push({ from: a, to: b, kind: rnd() < 0.5 ? 'dependency' : 'knowledge' });
    if (rnd() < 0.3) edges.push({ from: b, to: a, kind: 'knowledge' });
  }
  for (let i = 1; i < byProject.length; i += 3) edges.push({ from: byProject[i][0], to: byProject[i][0], kind: 'knowledge' });
  for (let i = 1; i < byProject.length; i += 1) edges.push({ from: pick(byProject[i]), to: pick(byProject[0]), kind: 'dependency' });
  return { nodes, edges, phases, reports };
}
