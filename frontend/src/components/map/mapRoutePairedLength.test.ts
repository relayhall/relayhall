import { describe, expect, test } from 'vitest';
import { computeMapRoutes, type MapRoutesInput, type MapRoutesResult } from './computeMapRoutes';
import { LAYOUT_METRICS, isCorridorDetour, routeFlowEdge, type Box, type MapGraph } from './mapGraphModel';
import { EMPTY_PLANE_ANCHORS, layoutContinuousPlane, type PlaneLayoutResult } from './mapPlaneModel';
import { graphForReportsMode, groupReportsByTask } from './mapReportGroups';
import {
  fitView, inkLength, mapViewRouteInput, productionShapeGraph, zoomView, type View,
} from './__fixtures__/mapRouteViews';

/*
 * Card cf7d9c83 (owner ruling E833), round 2. Round 1 fixed the reported
 * far detour at Fit, but its local corridors PRE-EMPTED the shortest-path
 * search wherever they succeeded, so zoomed in the same links got longer and
 * grew U-loops (review f81b3496, B1). The repair now runs the local corridor
 * search only for a plane-wide corridor that is a detour, and keeps its route
 * only when it is strictly shorter.
 *
 * This file pairs every drawn link, view by view, against the router as it
 * was before E833 (`computeMapRoutes(input, false)`: the plane-wide corridor,
 * else the visibility-grid search; nothing else differs), on the anonymized
 * SHAPE of the production read the owner reported from, with the obstacle
 * sets and requests MapView builds for that view (see `mapViewRouteInput`).
 */
const elbowOf = (points: ReadonlyArray<readonly [number, number]>) => {
  const [x0, y0] = points[0], [x1, y1] = points[points.length - 1];
  return Math.abs(x1 - x0) + Math.abs(y1 - y0);
};

/** The views the owner uses: Fit, then zooming in about the second group from the top left (where review
 * f81b3496 zoomed) and about the task with the most links. */
function viewsOf(layout: PlaneLayoutResult, graph: MapGraph): View[] {
  const groups = layout.elements.filter(e => e.kind === 'container').sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const degree = new Map<string, number>();
  for (const edge of graph.edges) for (const id of [edge.from, edge.to]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const hub = layout.elements.filter(e => e.kind === 'tile')
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.id.localeCompare(b.id))[0];
  const centre = (b: Box) => [b.x + b.w / 2, b.y + b.h / 2] as const;
  const views = [fitView(layout)];
  for (const [label, at] of [['second', groups[1]], ['hub', hub]] as const) {
    for (const scale of ZOOMS) views.push(zoomView(`${label}@${scale}`, scale, centre(at)));
  }
  return views;
}
/** Zoom bands as the owner's report and review f81b3496 met them: 0.13, 0.39, 0.65 and reading zoom. */
const ZOOMS = [0.13, 0.39, 0.65, 1] as const;

interface Pairing { scenario: string; longer: string[]; shorter: number; same: number; inkBefore: number;
  inkAfter: number; msBefore: number; msAfter: number; ratios: number[]; onScreenLinks: number }

function pair(scenario: string, input: MapRoutesInput & { onScreen: Set<string> }): Pairing {
  let t = performance.now();
  const before = computeMapRoutes(input, false);
  const msBefore = performance.now() - t;
  t = performance.now();
  const after = computeMapRoutes(input, true);
  const msAfter = performance.now() - t;
  const lengthOf = new Map(before.map(r => [r.key, inkLength(r.route.points)]));
  const result: Pairing = { scenario, longer: [], shorter: 0, same: 0, inkBefore: 0, inkAfter: 0,
    msBefore, msAfter, ratios: [], onScreenLinks: 0 };
  for (const { key, route } of after) {
    const was = lengthOf.get(key)!, now = inkLength(route.points);
    result.inkBefore += was; result.inkAfter += now;
    if (now > was + 0.5) result.longer.push(`${key.slice(0, 40)} ${Math.round(was)} -> ${Math.round(now)}`);
    else if (now < was - 0.5) result.shorter += 1;
    else result.same += 1;
    const [, , from, to] = JSON.parse(key) as string[];
    if (key.startsWith('["task"') && input.onScreen.has(from) && input.onScreen.has(to) && route.points?.length) {
      result.onScreenLinks += 1;
      result.ratios.push(now / Math.max(elbowOf(route.points), MIN_ELBOW));
    }
  }
  return result;
}
/** Two neighbouring tiles' ports can sit almost level; below one lane gap a
 * ratio measures the stub, not the route. */
const MIN_ELBOW = 2 * LAYOUT_METRICS.laneGapY;
/**
 * The absolute bound for links between tiles on screen together: ink at most
 * K x the elbow between the ports. Chosen from the data (the summary this
 * file logs): after the repair the largest ratio on any view here is 2.97;
 * before it, the Vertical Fit view had a link at 7.1, and the U-loop review
 * f81b3496 found in round 1 (344 -> 4,011 between tiles 217 apart) is 11.7.
 * 4 leaves room for a route round one more row of cards and none for a loop.
 */
const K = 4;

const read = productionShapeGraph();
const summary: string[] = [];

describe.each(['horizontal', 'vertical'] as const)('%s, production shape: no link longer than before E833', organization => {
  test.each(['collapsed', 'expanded'] as const)('reports %s: fresh, live update, Re-pack; Fit and zoomed', mode => {
    const graph = graphForReportsMode(read, mode, groupReportsByTask(read.reports ?? []));
    const fresh = layoutContinuousPlane(graph, {}, organization, EMPTY_PLANE_ANCHORS);
    const session = layoutContinuousPlane(graph, {}, organization, fresh.anchors);
    const repacked = layoutContinuousPlane(graph, {}, organization, EMPTY_PLANE_ANCHORS);
    // Re-pack lays out afresh: the same geometry as a fresh layout, so its routes are the fresh routes.
    expect(repacked.elements).toEqual(fresh.elements);
    const layouts: Array<[string, PlaneLayoutResult]> = [['fresh', fresh]];
    if (JSON.stringify(session.elements) !== JSON.stringify(fresh.elements)) layouts.push(['session', session]);
    for (const [name, layout] of layouts) for (const view of viewsOf(layout, graph)) {
      const scenario = `${organization} ${mode} ${name} ${view.name} (${view.scale.toFixed(3)})`;
      const input = mapViewRouteInput(layout, graph, organization, view);
      const p = pair(scenario, input);
      summary.push(`${scenario.padEnd(52)} links ${String(input.requests.length).padStart(4)} longer ${p.longer.length} `
        + `shorter ${p.shorter} same ${p.same} ink ${Math.round(p.inkBefore)} -> ${Math.round(p.inkAfter)} `
        + `ms ${Math.round(p.msBefore)} -> ${Math.round(p.msAfter)} maxRatio ${Math.max(0, ...p.ratios).toFixed(2)}`);
      const big = p.ratios.map((r, i) => [r, i] as const).filter(([r]) => r > 3);
      if (big.length) summary.push(`  ratio>3: ${big.slice(0, 6).map(([r]) => r.toFixed(2)).join(' ')}`);
      if (p.longer.length) summary.push(`  longer: ${p.longer.slice(0, 6).join(' | ')}`);
      expect(p.longer, scenario).toEqual([]);
      expect(p.inkAfter, scenario).toBeLessThanOrEqual(p.inkBefore + 0.5);
      const over = p.ratios.filter(r => r > K);
      expect(over, `${scenario}: links on screen longer than ${K}x their elbow`).toEqual([]);
    }
  });
});

describe('the far detour stays fixed on the production shape at Fit', () => {
  /*
   * The owner's picture: two links at Fit leave the narrow column of small
   * projects, run out past the far end of the wide project (about 3,000 units)
   * and converge there. A link has no business beyond the box spanned by its
   * own two ends, grown by two lane gaps for the stubs and the separation
   * between parallel links. (Distance from the nearest drawn group is not the
   * measure at Fit: the column is narrow, and the plane beside it, between
   * its ends, is where a link between two of its projects has to run.)
   * A link between two ends level with each other must still go round what
   * stands between them, beyond that box: on this shape by up to 684 units
   * (Vertical, round a phase band), before and after E833 alike. So: no link
   * may run further beyond its ends than it did, and none FAR beyond them.
   */
  const MARGIN = 2 * LAYOUT_METRICS.laneGapY;
  /** A third of the reported 3,000; above the 684 a link here needs to get round a group. */
  const FAR = 1000;
  const beyondEnds = (routes: MapRoutesResult, input: MapRoutesInput) => routes.flatMap(({ key, route }) => {
    const request = input.requests.find(r => r.key === key)!;
    const { source, target } = request;
    const box = { x: Math.min(source.x, target.x) - MARGIN, y: Math.min(source.y, target.y) - MARGIN,
      right: Math.max(source.x + source.w, target.x + target.w) + MARGIN,
      bottom: Math.max(source.y + source.h, target.y + target.h) + MARGIN };
    const worst = Math.max(0, ...(route.points ?? []).map(([x, y]) => Math.max(box.x - x, x - box.right, box.y - y, y - box.bottom)));
    return [[key, worst] as const];
  });
  test.each(['horizontal', 'vertical'] as const)('%s: no link runs far beyond the box of its own ends', organization => {
    let before = 0;
    for (const mode of ['collapsed', 'expanded'] as const) {
      const graph = graphForReportsMode(read, mode, groupReportsByTask(read.reports ?? []));
      const layout = layoutContinuousPlane(graph, {}, organization, EMPTY_PLANE_ANCHORS);
      const input = mapViewRouteInput(layout, graph, organization, fitView(layout));
      expect(input.requests.length, 'Fit draws links').toBeGreaterThan(0);
      const was = new Map(beyondEnds(computeMapRoutes(input, false), input));
      const now = beyondEnds(computeMapRoutes(input, true), input);
      const far = (list: Iterable<readonly [string, number]>) => [...list].filter(([, d]) => d > FAR)
        .map(([key, d]) => `${key.slice(0, 48)} ${Math.round(d)} beyond its ends`);
      summary.push(`${organization} ${mode} Fit, far beyond its ends before E833: [${far(was).join(' | ')}] after: [${far(now).join(' | ')}]`);
      expect(far(now), `${organization} ${mode}`).toEqual([]);
      expect(now.filter(([key, d]) => d > was.get(key)! + 0.5).map(([key]) => key), `${organization} ${mode}: further out than before`).toEqual([]);
      before += far(was).length;
    }
    // The owner's report: Horizontal at Fit. Proves the fixture still shows the fault to the old router.
    if (organization === 'horizontal') expect(before).toBeGreaterThan(0);
  });
});

test('a lane clear only where the link runs is found, though a box elsewhere closes it plane-wide', () => {
  // A wall between two tiles; far to the right, outside the link's extent, one tall box covers the wall's
  // whole height, so the plane-wide lanes are above and below THAT box. The link needs the lane just
  // above or below the wall: local to it, and closed on the plane-wide list.
  const source = { x: 0, y: 0, w: 100, h: 60 }, target = { x: 1000, y: 0, w: 100, h: 60 };
  const wall = { x: 400, y: -200, w: 200, h: 460 }, far = { x: 3000, y: -1000, w: 200, h: 2000 };
  const lengthOf = (localSearch: boolean) => {
    const route = routeFlowEdge(source, target, [wall, far], null, 'horizontal', false, 0, false, localSearch);
    expect(route.clipped).toBe(false);
    return inkLength(route.points);
  };
  // Before E833: up past the tall box's top (y -1000) and back: about 3,000.
  expect(lengthOf(false)).toBeGreaterThan(2500);
  // Now: over or under the wall itself.
  expect(lengthOf(true)).toBeLessThan(1500);
});

test('the detour gate: only a route far beyond its elbow is searched again, however long the link', () => {
  // A plain elbow and a route round one row of cards are not detours; the reported far detours are.
  expect(isCorridorDetour([[0, 0], [400, 0], [400, 300], [800, 300]], 0, 0, 800, 300)).toBe(false);
  expect(isCorridorDetour([[0, 0], [20, 0], [20, -200], [780, -200], [780, 300], [800, 300]], 0, 0, 800, 300)).toBe(false);
  expect(isCorridorDetour([[0, 0], [20, 0], [20, -480], [780, -480], [780, 300], [800, 300]], 0, 0, 800, 300)).toBe(false);
  expect(isCorridorDetour([[0, 0], [20, 0], [20, -490], [780, -490], [780, 300], [800, 300]], 0, 0, 800, 300)).toBe(true);
  expect(isCorridorDetour([[0, 0], [3000, 0], [3000, 300], [800, 300]], 0, 0, 800, 300)).toBe(true);
  // The second link of the owner's Fit view: 3,044 out past the wide project and back on a 12,570 elbow.
  expect(isCorridorDetour([[2578, 6724], [5622, 6724], [5622, 11684], [8, 11684], [8, 16716], [0, 16716]],
    2578, 6724, 0, 16716)).toBe(true);
});

test('summary (main -> head per view)', () => {
  // eslint-disable-next-line no-console
  console.log(summary.join('\n'));
  expect(summary.length).toBeGreaterThan(0);
});
