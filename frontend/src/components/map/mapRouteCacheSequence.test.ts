import { describe, expect, test } from 'vitest';
import { computeMapRoutes, snapshotMapRoutes, type MapRoutesInput, type MapRoutesResult } from './computeMapRoutes';
import type { Box, EdgeRoute, MapGraph, MapOrganization } from './mapGraphModel';
import { MapRouteCache, boxKey, routeBlockedBy, routeCacheKey, type RoutePlan } from './mapRouteCache';
import { EMPTY_PLANE_ANCHORS, layoutContinuousPlane, type PlaneLayoutResult } from './mapPlaneModel';
import { graphForReportsMode, groupReportsByTask } from './mapReportGroups';
import {
  VIEWPORT, fitView, inkLength, mapViewRouteInput, productionShapeGraph, seededDenseGraph, zoomView, type View,
} from './__fixtures__/mapRouteViews';

/*
 * Card cf7d9c83 (owner ruling E833), round 3 (E848, diagnosis 2eefb537).
 *
 * The router keeps two routes per link: the one it draws (E833's repair) and
 * `before`, the one it drew before the repair. "No link gets longer" rests on
 * every corridor claim and every validity decision using `before`. Round 2
 * kept that inside one routing batch, but the Map's route cache (E804) held
 * only the drawn route, claimed corridors with it in later batches and
 * revalidated with it, so after Fit then a zoom in the same band, links got
 * longer than before E833 (review 25918b41).
 *
 * This file drives TWO MapRouteCache instances exactly as useMapRoutes does
 * (snapshot the input, plan, route the batch through the worker's snapshot,
 * store, plan again for the view) through view sequences:
 * - head:   computeMapRoutes(batch), the router as shipped;
 * - oracle: computeMapRoutes(batch, false), the router before E833.
 * At every step:
 *   I1 the miss index lists are identical;
 *   I2 every link's claim (before ?? route) has the oracle's path exactly;
 *   I3 every drawn link's ink is at most the oracle's (+0.5);
 *   I4 no drawn held route crosses a box added since it was computed (ends exempt).
 * Not an invariant: a route through the cache equals a fresh computation. It
 * does not on main either (E804: a drawn route stays while its ends stay).
 */
const SCOPE = 'authority';
const contains = (outer: Box, inner: Box) => outer.x <= inner.x && outer.y <= inner.y
  && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;

interface Step { plan: RoutePlan; view: RoutePlan; drawn: EdgeRoute[]; claims: EdgeRoute[]; held: number; claimsSent: number }
class Driver {
  readonly cache = new MapRouteCache();
  /** Per cache key: the obstacle keys its route was computed against. */
  private readonly computedAgainst = new Map<string, ReadonlySet<string>>();
  constructor(private readonly localCorridorSearch: boolean) {}
  step(raw: MapRoutesInput): Step {
    const input = snapshotMapRoutes(raw);
    const plan = this.cache.plan(input, SCOPE);
    const batch = MapRouteCache.batch(plan);
    // Worker payload: how many held routes travel with a separate claim.
    const held = batch.requests.filter(request => request.fixed).length;
    const claimsSent = batch.requests.filter(request => request.fixedBefore).length;
    if (plan.misses.length) {
      // The worker receives the batch through the client's snapshot.
      const rows: MapRoutesResult = computeMapRoutes(snapshotMapRoutes(batch), this.localCorridorSearch);
      this.cache.store(plan, SCOPE, rows);
      for (const index of plan.misses) this.computedAgainst.set(routeCacheKey(plan.input.requests[index]), plan.obstacles);
    }
    // useMapRoutes plans again once the batch is stored: that plan is the view.
    const view = this.cache.plan(input, SCOPE);
    const drawn = view.held.map(route => route!);
    // `claims` is absent on a build without it: there the claim is the drawn route.
    const claims = view.held.map((route, i) => view.claims?.[i] ?? route!);
    return { plan, view, drawn, claims, held, claimsSent };
  }
  /** I4 for one step: held routes drawn across a box added since they were computed. */
  crossings(step: Step): string[] {
    const found: string[] = [];
    step.view.input.requests.forEach((request, i) => {
      const against = this.computedAgainst.get(routeCacheKey(request));
      if (!against) return;
      for (const box of step.view.input.obstacles) {
        if (against.has(boxKey(box))) continue;
        if (contains(box, request.source) || contains(box, request.target)
          || contains(request.source, box) || contains(request.target, box)) continue;
        if (routeBlockedBy(step.drawn[i], box)) { found.push(request.key); break; }
      }
    });
    return found;
  }
}

/** The views of one sequence, built from the layout it walks. */
type Sequence = (layout: PlaneLayoutResult, graph: MapGraph) => View[];
function centres(layout: PlaneLayoutResult, graph: MapGraph): Array<readonly [number, number]> {
  const groups = layout.elements.filter(e => e.kind === 'container').sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const degree = new Map<string, number>();
  for (const edge of graph.edges) for (const id of [edge.from, edge.to]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const hub = layout.elements.filter(e => e.kind === 'tile')
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.id.localeCompare(b.id))[0];
  const centre = (b: Box) => [b.x + b.w / 2, b.y + b.h / 2] as const;
  return [groups[1], groups[Math.floor(groups.length / 3)], groups[Math.floor(2 * groups.length / 3)], hub].map(centre);
}
const SEQUENCES: Record<string, Sequence> = {
  // Review 25918b41's: Fit, 0.13 about four centres, Fit, a zoom inside the same band, Fit.
  'fit-zoom-fit': (layout, graph) => {
    const at = centres(layout, graph);
    return [fitView(layout), ...at.map((c, i) => zoomView(`0.13#${i}`, 0.13, c)), fitView(layout),
      zoomView('0.197', 0.197, at[0]), fitView(layout)];
  },
  // A tour in the 0.35 band.
  'tour-0.39': (layout, graph) => centres(layout, graph).map((c, i) => zoomView(`0.39#${i}`, 0.39, c)),
  // A seeded walk of small pans at 0.39.
  'pan-walk': (layout, graph) => {
    let state = 833;
    const rnd = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff; };
    let view = zoomView('pan#0', 0.39, centres(layout, graph)[0]);
    const views = [view];
    for (let i = 1; i <= 8; i += 1) {
      view = { name: `pan#${i}`, scale: view.scale, offsetX: view.offsetX + (rnd() - 0.5) * VIEWPORT.width * 0.5,
        offsetY: view.offsetY + (rnd() - 0.5) * VIEWPORT.height * 0.5 };
      views.push(view);
    }
    return views;
  },
};

interface Tally { steps: number; links: number; i1: string[]; i2: string[]; i3: string[]; i4: string[];
  shorter: number; ms: number; held: number; claimsSent: number }
function walk(graph: MapGraph, organization: MapOrganization): Tally {
  const layout = layoutContinuousPlane(graph, {}, organization, EMPTY_PLANE_ANCHORS);
  const head = new Driver(true), oracle = new Driver(false);
  const tally: Tally = { steps: 0, links: 0, i1: [], i2: [], i3: [], i4: [], shorter: 0, ms: 0, held: 0, claimsSent: 0 };
  const started = performance.now();
  for (const [name, sequence] of Object.entries(SEQUENCES)) for (const view of sequence(layout, graph)) {
    const raw = mapViewRouteInput(layout, graph, organization, view);
    const at = `${name} ${view.name}`;
    const a = head.step(raw), b = oracle.step(raw);
    tally.steps += 1;
    tally.held += a.held; tally.claimsSent += a.claimsSent;
    if (JSON.stringify(a.plan.misses) !== JSON.stringify(b.plan.misses)) {
      tally.i1.push(`${at}: misses ${a.plan.misses.length} vs ${b.plan.misses.length}`);
    }
    raw.requests.forEach((request, i) => {
      tally.links += 1;
      if (a.claims[i].d !== b.drawn[i].d) tally.i2.push(`${at} ${request.key.slice(0, 60)}`);
      const now = inkLength(a.drawn[i].points), was = inkLength(b.drawn[i].points);
      if (now > was + 0.5) tally.i3.push(`${at} ${request.key.slice(0, 60)} ${Math.round(was)} -> ${Math.round(now)}`);
      else if (now < was - 0.5) tally.shorter += 1;
    });
    for (const key of head.crossings(a)) tally.i4.push(`${at} ${key.slice(0, 60)}`);
  }
  tally.ms = performance.now() - started;
  return tally;
}

const summary: string[] = [];
const report = (label: string, t: Tally) => summary.push(`${label.padEnd(34)} steps ${t.steps} links ${t.links} `
  + `I1 ${t.i1.length} I2 ${t.i2.length} I3 ${t.i3.length} I4 ${t.i4.length} shorter ${t.shorter} ms ${Math.round(t.ms)} `
  + `held sent ${t.held}, with a claim ${t.claimsSent}`
  + (t.i3.length ? `\n  longer: ${t.i3.slice(0, 4).join(' | ')}` : ''));
function expectHolds(label: string, t: Tally) {
  report(label, t);
  expect(t.i1, `${label}: I1 miss lists`).toEqual([]);
  expect(t.i2, `${label}: I2 claims`).toEqual([]);
  expect(t.i3, `${label}: I3 longer than before E833`).toEqual([]);
  expect(t.i4, `${label}: I4 drawn through a new box`).toEqual([]);
}

const production = productionShapeGraph();
const graphOf = (read: MapGraph, mode: 'collapsed' | 'expanded') =>
  graphForReportsMode(read, mode, groupReportsByTask(read.reports ?? []));

describe('through the route cache, no link is longer than before E833 (I1-I4)', () => {
  test('production shape, Horizontal, Reports expanded', () =>
    expectHolds('production horizontal expanded', walk(graphOf(production, 'expanded'), 'horizontal')));
  test('production shape, Vertical, Reports collapsed', () =>
    expectHolds('production vertical collapsed', walk(graphOf(production, 'collapsed'), 'vertical')));
  test.each(['horizontal', 'vertical'] as const)('seeded dense graph, %s', organization =>
    expectHolds(`dense ${organization}`, walk(graphOf(seededDenseGraph(12345), 'collapsed'), organization)));
});

test('summary (head against the router before E833, both through the cache)', () => {
  // eslint-disable-next-line no-console
  console.log(summary.join('\n'));
  expect(summary.length).toBeGreaterThan(0);
});
