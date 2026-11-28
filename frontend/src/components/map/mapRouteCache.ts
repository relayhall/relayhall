import type { Box, EdgeRoute } from './mapGraphModel';
import type { MapRouteRequest, MapRoutesInput, MapRoutesResult } from './computeMapRoutes';

/**
 * Live updates arrive in bursts (several people and agents editing at once).
 * Routing waits this long after the LAST geometry change before it
 * recomputes, so a burst costs one recompute. A change that moves a card
 * reaches the routes only after the Map's 300 ms delta-reconcile debounce
 * (useMapData), the read and the layout, so moves in one burst reach routing
 * a few hundred milliseconds apart; 500 ms (the top of the ruled 250-500 ms
 * range) spans that spacing, where 300 ms measured one recompute per move.
 * Existing paths stay drawn throughout, so the wait is never seen as a gap.
 */
export const ROUTE_COALESCE_MS = 500;
/** A stream that never pauses still re-routes at least this often. */
export const ROUTE_COALESCE_MAX_MS = 2000;

export type CachedRoute = EdgeRoute & { pending: false };

const number = (value: number) => Object.is(value, -0) ? '-0' : String(value);
export const boxKey = (box: Box) => `${number(box.x)},${number(box.y)},${number(box.w)},${number(box.h)}`;

/** One route is reusable while its edge and both endpoints' geometry are unchanged. */
export function routeCacheKey(request: MapRouteRequest): string {
  return JSON.stringify([request.key, request.mode, Boolean(request.report),
    boxKey(request.source), boxKey(request.target)]);
}

/** What every route in one cache was computed under; a change empties the cache. */
export function routeContextKey(input: MapRoutesInput, scope: string): string {
  return JSON.stringify([scope, input.organization, input.scale ?? null]);
}

const contains = (outer: Box, inner: Box) => outer.x <= inner.x && outer.y <= inner.y
  && outer.x + outer.w >= inner.x + inner.w && outer.y + outer.h >= inner.y + inner.h;

/** Strict interior crossing: running along a box's edge is not a crossing. */
function segmentCrossesBox(ax: number, ay: number, bx: number, by: number, box: Box): boolean {
  const left = box.x, right = box.x + box.w, top = box.y, bottom = box.y + box.h;
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  for (const [p, q] of [[-dx, ax - left], [dx, right - ax], [-dy, ay - top], [dy, bottom - ay]] as const) {
    if (p === 0) { if (q <= 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  if (t1 - t0 <= 1e-9) return false;
  const mx = ax + dx * (t0 + t1) / 2, my = ay + dy * (t0 + t1) / 2;
  return mx > left && mx < right && my > top && my < bottom;
}

/**
 * Whether a held route can no longer be trusted next to `box`, a box that was
 * not an obstacle when the route was computed. A route without a recorded
 * polyline cannot be checked, so any such box invalidates it.
 */
export function routeBlockedBy(route: EdgeRoute, box: Box): boolean {
  const points = route.points;
  if (!points || points.length < 2) return true;
  for (let i = 1; i < points.length; i++) {
    if (segmentCrossesBox(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1], box)) return true;
  }
  return false;
}

function insideEnvelope(route: EdgeRoute, envelope: Box | null): boolean {
  if (!envelope || !route.points) return true;
  return route.points.every(([x, y]) => x >= envelope.x && y >= envelope.y
    && x <= envelope.x + envelope.w && y <= envelope.y + envelope.h);
}

interface Entry {
  /** The route drawn. */
  route: CachedRoute;
  /**
   * The route's claim when it differs from the drawn route: the route the
   * router drew before E833's repair (card cf7d9c83). Validity, corridor
   * claims and the clipped rule all use `before ?? route`, so this cache
   * holds and misses exactly what it did before the repair.
   */
  before?: CachedRoute;
  /** The obstacle set the route was last checked against. */
  against: ReadonlySet<string>;
  /** The obstacle set the route was computed against (never moves forward). */
  computed: ReadonlySet<string>;
}

export interface RoutePlan {
  input: MapRoutesInput;
  /** The obstacle set this plan was validated against (shared by its results). */
  obstacles: ReadonlySet<string>;
  /** Per request: the held route, or undefined when the request must be routed. */
  held: Array<CachedRoute | undefined>;
  /** Per request: the held route's claim when it differs from `held` (see Entry.before). */
  claims: Array<CachedRoute | undefined>;
  /** Indexes of the requests that must be routed. */
  misses: number[];
}

/**
 * The Map's route cache. A route is held under its edge plus its endpoints'
 * geometry, inside one context (authority scope, organization, zoom band).
 * Held routes are revalidated against obstacles that appeared since they
 * were computed: one that now crosses a new box is routed again, and every
 * other held route is reused untouched. A clipped route (one that found no
 * clear way) is routed again once any obstacle it was computed against is
 * gone, since the way may now be clear.
 */
export class MapRouteCache {
  private context: string | null = null;
  private entries = new Map<string, Entry>();

  /** The routes this cache can serve now, and what must be routed. */
  plan(input: MapRoutesInput, scope: string): RoutePlan {
    const context = routeContextKey(input, scope);
    if (context !== this.context) { this.context = context; this.entries.clear(); }
    const obstacles: ReadonlySet<string> = new Set(input.obstacles.map(boxKey));
    const boxes = new Map(input.obstacles.map(box => [boxKey(box), box]));
    const added = new Map<ReadonlySet<string>, Box[]>();
    const addedSince = (against: ReadonlySet<string>) => {
      let list = added.get(against);
      if (!list) {
        list = [];
        if (against !== obstacles) for (const [key, box] of boxes) if (!against.has(key)) list.push(box);
        added.set(against, list);
      }
      return list;
    };
    const removed = new Map<ReadonlySet<string>, boolean>();
    const removedSince = (computed: ReadonlySet<string>) => {
      let gone = removed.get(computed);
      if (gone === undefined) {
        gone = false;
        if (computed !== obstacles) for (const key of computed) if (!obstacles.has(key)) { gone = true; break; }
        removed.set(computed, gone);
      }
      return gone;
    };
    const held: Array<CachedRoute | undefined> = [];
    const claims: Array<CachedRoute | undefined> = [];
    const misses: number[] = [];
    input.requests.forEach((request, index) => {
      const key = routeCacheKey(request);
      const entry = this.entries.get(key);
      const claim = entry && (entry.before ?? entry.route);
      let valid = Boolean(claim) && insideEnvelope(claim!, input.envelope)
        && !(claim!.clipped && removedSince(entry!.computed));
      if (entry && claim && valid) {
        const ends = (box: Box) => contains(box, request.source) || contains(box, request.target)
          || contains(request.source, box) || contains(request.target, box);
        const added = addedSince(entry.against).filter(box => !ends(box));
        valid = !added.some(box => routeBlockedBy(claim, box));
        // The claim still holds, but a box added since crosses the repaired
        // route drawn (or that route left the plane): draw the claim from now
        // on. It is the route drawn before the repair, so the link is never
        // longer than that, and it is not a miss: nothing is routed again.
        if (valid && entry.before && (!insideEnvelope(entry.route, input.envelope)
          || added.some(box => routeBlockedBy(entry.route, box)))) {
          entry.route = entry.before;
          entry.before = undefined;
        }
        if (valid) entry.against = obstacles;
      }
      if (entry && !valid) this.entries.delete(key);
      held.push(valid ? entry!.route : undefined);
      claims.push(valid ? entry!.before : undefined);
      if (!valid) misses.push(index);
    });
    // Bounded: geometry-keyed entries from earlier positions are dropped once
    // the cache holds far more than the Map draws.
    if (this.entries.size > input.requests.length * 4 + 256) {
      const live = new Set(input.requests.map(routeCacheKey));
      for (const key of this.entries.keys()) if (!live.has(key)) this.entries.delete(key);
    }
    return { input, obstacles, held, claims, misses };
  }

  /** The batch for the routing worker: every request, held ones fixed with their claims. */
  static batch(plan: RoutePlan): MapRoutesInput {
    return { ...plan.input, requests: plan.input.requests.map((request, i) =>
      plan.held[i] ? { ...request, fixed: plan.held[i],
        ...(plan.claims[i] ? { fixedBefore: plan.claims[i] } : {}) } : request) };
  }

  /** Admit the routes a batch computed; returns how many were new. */
  store(plan: RoutePlan, scope: string, rows: MapRoutesResult): number {
    if (routeContextKey(plan.input, scope) !== this.context) return 0;
    let stored = 0;
    for (const index of plan.misses) {
      const request = plan.input.requests[index], row = rows[index];
      if (!row || row.key !== request.key) continue;
      this.entries.set(routeCacheKey(request), { route: { ...row.route, pending: false },
        ...(row.before ? { before: { ...row.before, pending: false as const } } : {}),
        against: plan.obstacles, computed: plan.obstacles });
      stored += 1;
    }
    return stored;
  }

  clear(): void { this.context = null; this.entries.clear(); }
}
