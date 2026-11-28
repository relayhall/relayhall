// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useMapRoutes } from './useMapRoutes';
import { ROUTE_COALESCE_MAX_MS, ROUTE_COALESCE_MS, routeBlockedBy } from './mapRouteCache';
import { computeMapRoutes, type MapRoutesInput } from './computeMapRoutes';
import type { MapRoutesWorkerPort } from './mapRoutesWorkerClient';

const ports: Port[] = [];
class Port implements MapRoutesWorkerPort {
  sent: Parameters<MapRoutesWorkerPort['postMessage']>[0][] = [];
  onmessage: MapRoutesWorkerPort['onmessage'] = null;
  onerror: MapRoutesWorkerPort['onerror'] = null;
  onmessageerror: MapRoutesWorkerPort['onmessageerror'] = null;
  terminate = vi.fn();
  constructor() { ports.push(this); }
  postMessage(request: Parameters<MapRoutesWorkerPort['postMessage']>[0]) { this.sent.push(request); }
  finish(index: number) { const request = this.sent[index]; this.onmessage?.({ data: {
    id: request.id, ok: true, result: computeMapRoutes(request.input),
  } } as MessageEvent); }
}
const input = (): MapRoutesInput => ({ organization: 'horizontal', obstacles: [], envelope: null,
  requests: [{ key: 'edge', mode: 'flow', source: { x: 0, y: 0, w: 10, h: 10 }, target: { x: 100, y: 0, w: 10, h: 10 } }] });
beforeEach(() => { ports.length = 0; vi.stubGlobal('Worker', Port); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function mount(value: MapRoutesInput | null = input()) {
  return renderHook(({ value, scope }: { value: MapRoutesInput | null; scope: string; revision?: object }) => useMapRoutes(value, scope),
    { initialProps: { value, scope: 'authority1', revision: {} as object } });
}

test('pending ink becomes exact current routes only after completed batch', async () => {
  const value = input(), h = mount(value);
  expect(h.result.current.pending).toBe(true); expect(h.result.current.rows.get('edge')).toMatchObject({ pending: true });
  await act(async () => ports[0].finish(0));
  expect(h.result.current.complete).toBe(true); expect(h.result.current.rows.get('edge')).toEqual({ ...computeMapRoutes(value)[0].route, pending: false });
});
test('equal geometry under a new graph revision retains accepted routes; a scope change does not', async () => {
  const revision = {}, value = input(); const h = mount(value);
  h.rerender({ value, scope: 'authority1', revision }); const port = ports.at(-1)!;
  await act(async () => port.finish(0));
  h.rerender({ value: structuredClone(value), scope: 'authority1', revision });
  expect(h.result.current.complete).toBe(true); expect(port.sent).toHaveLength(1);
  // A live update is a new graph revision with the same geometry (E804).
  h.rerender({ value: structuredClone(value), scope: 'authority1', revision: {} });
  expect(h.result.current.complete).toBe(true); expect(port.sent).toHaveLength(1); expect(port.terminate).not.toHaveBeenCalled();
  h.rerender({ value, scope: 'authority2', revision: {} });
  expect(h.result.current.complete).toBe(false); expect(h.result.current.rows.get('edge')?.pending).toBe(true);
  expect(port.terminate).toHaveBeenCalledOnce();
});
test('rapid geometry changes coalesce and old replies cannot end pending state', async () => {
  const revision = {}, value = input(), h = mount(value);
  h.rerender({ value, scope: 'authority1', revision }); const port = ports.at(-1)!;
  for (const x of [200, 300, 400]) h.rerender({ value: { ...value, requests: [{ ...value.requests[0], target: { ...value.requests[0].target, x } }] }, scope: 'authority1', revision });
  expect(port.sent).toHaveLength(1);
  await act(async () => port.finish(0)); expect(h.result.current.pending).toBe(true); expect(port.sent).toHaveLength(2);
  expect(port.sent[1].input.requests[0].target.x).toBe(400);
  await act(async () => port.finish(1)); expect(h.result.current.complete).toBe(true);
});
test('authority loss clears ink immediately and captured old callbacks cannot restore it', async () => {
  const h = mount(), port = ports[0], callback = port.onmessage;
  h.rerender({ value: null, scope: 'authority1', revision: {} });
  expect(h.result.current.rows.size).toBe(0); expect(port.terminate).toHaveBeenCalledOnce();
  await act(async () => callback?.({ data: { id: port.sent[0].id, ok: true, result: computeMapRoutes(port.sent[0].input) } } as MessageEvent));
  expect(h.result.current.rows.size).toBe(0);
});
test('deleted relationships and empty batches cannot retain old ink or pending settlement', async () => {
  const revision = {}, value = input(), h = mount(value);
  h.rerender({ value, scope: 'authority1', revision }); const port = ports.at(-1)!;
  await act(async () => port.finish(0));
  h.rerender({ value: { ...value, requests: [] }, scope: 'authority1', revision });
  expect(h.result.current.rows.size).toBe(0); expect(h.result.current.pending).toBe(false); expect(h.result.current.complete).toBe(true);
  expect(port.terminate).toHaveBeenCalledOnce();
});
test('worker faults remain explicit with temporary ink until user retry succeeds', async () => {
  const h = mount(); await act(async () => ports[0].onerror?.(new Event('error')));
  expect(h.result.current.error).not.toBeNull(); expect(h.result.current.complete).toBe(false);
  expect(h.result.current.rows.get('edge')?.pending).toBe(true); expect(ports).toHaveLength(1);
  act(() => h.result.current.retry()); expect(ports).toHaveLength(2); expect(h.result.current.error).toBeNull();
  await act(async () => ports[1].finish(0)); expect(h.result.current.complete).toBe(true);
});
test('a malformed current reply fails instead of settling with missing relationships', async () => {
  const h = mount(); await act(async () => ports[0].onmessage?.({ data: { id: ports[0].sent[0].id, ok: true, result: [] } } as MessageEvent));
  expect(h.result.current.error?.message).toBe('Invalid Map routes reply'); expect(h.result.current.complete).toBe(false);
});
test('no-Worker compatibility keeps exact synchronous output', () => {
  vi.stubGlobal('Worker', undefined); const value = input(), h = mount(value);
  expect(h.result.current.complete).toBe(true); expect(h.result.current.rows.get('edge')).toEqual({ ...computeMapRoutes(value)[0].route, pending: false });
  expect(ports).toHaveLength(0);
});

// ---- E804: cached, incremental, coalesced routing -------------------------
const box = (x: number, y: number) => ({ x, y, w: 40, h: 30 });
/**
 * Three independent relationships in three rows, every card an obstacle.
 * `moveB` moves card b (A's target); `chain` adds relationship B from b to d,
 * so b is the target of one edge and the source of another.
 */
function estate(moveA = 0, { moveB = 0, chain = false, extra = [] as Array<ReturnType<typeof box>> } = {}): MapRoutesInput {
  const a = box(0 + moveA, 0), b = box(300 + moveB, 0), c = box(0, 200), d = box(300, 200), e = box(0, 400), f = box(300, 400);
  return { organization: 'horizontal', obstacles: [a, b, c, d, e, f, ...extra], envelope: { x: -100, y: -100, w: 700, h: 700 }, scale: 1,
    requests: [{ key: 'A', mode: 'flow', source: a, target: b }, ...(chain ? [{ key: 'B', mode: 'flow' as const, source: b, target: d }] : []),
      { key: 'C', mode: 'flow', source: c, target: d }, { key: 'E', mode: 'flow', source: e, target: f }] };
}
/** A wall across every row: no route can find a clear way past it. */
const WALL = { x: 150, y: -100, w: 40, h: 700 };
const routed = (request: Port['sent'][number]) => request.input.requests.filter(r => !r.fixed).map(r => r.key);
async function settled(value: MapRoutesInput) {
  const h = mount(value); const port = ports.at(-1)!;
  await act(async () => port.finish(0));
  expect(h.result.current.complete).toBe(true);
  return { h, port };
}

test('a cache hit does not re-route: same geometry in new objects sends nothing and keeps each route object', async () => {
  const { h, port } = await settled(estate());
  const before = new Map(h.result.current.rows);
  h.rerender({ value: structuredClone(estate()), scope: 'authority1', revision: {} });
  // A new obstacle clear of every held route does not disturb them either.
  h.rerender({ value: { ...estate(), obstacles: [...estate().obstacles, box(150, 100)] }, scope: 'authority1', revision: {} });
  expect(port.sent).toHaveLength(1); expect(h.result.current.complete).toBe(true);
  for (const key of ['A', 'C', 'E']) expect(h.result.current.rows.get(key)).toBe(before.get(key));
});

test('a moved node re-routes only its own edges, where it is source and where it is target; the others ride along fixed', async () => {
  vi.useFakeTimers();
  try {
    // Card b is A's target and B's source.
    const { h, port } = await settled(estate(0, { chain: true }));
    const before = new Map(h.result.current.rows);
    const moved = estate(0, { chain: true, moveB: 20 });
    h.rerender({ value: moved, scope: 'authority1', revision: {} });
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MS); });
    expect(port.sent).toHaveLength(2);
    expect(routed(port.sent[1])).toEqual(['A', 'B']);
    expect(port.sent[1].input.requests.find(r => r.key === 'C')?.fixed?.d).toBe(before.get('C')?.d);
    await act(async () => port.finish(1));
    expect(h.result.current.rows.get('C')).toBe(before.get('C')); expect(h.result.current.rows.get('E')).toBe(before.get('E'));
    const fresh = new Map(computeMapRoutes(port.sent[1].input).map(row => [row.key, row.route]));
    for (const key of ['A', 'B']) expect(h.result.current.rows.get(key)).toEqual({ ...fresh.get(key), pending: false });
  } finally { vi.useRealTimers(); }
});

test('a target-only move re-routes the edge', async () => {
  vi.useFakeTimers();
  try {
    const { h, port } = await settled(estate());
    h.rerender({ value: estate(0, { moveB: 20 }), scope: 'authority1', revision: {} });
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MS); });
    expect(port.sent).toHaveLength(2); expect(routed(port.sent[1])).toEqual(['A']);
    await act(async () => port.finish(1));
    expect(h.result.current.complete).toBe(true);
    expect(h.result.current.rows.get('A')?.d).toBe(computeMapRoutes(estate(0, { moveB: 20 }))[0].route.d);
  } finally { vi.useRealTimers(); }
});

const changeA = (value: MapRoutesInput, edit: Partial<MapRoutesInput['requests'][number]>): MapRoutesInput =>
  ({ ...value, requests: value.requests.map(r => r.key === 'A' ? { ...r, ...edit } : r) });
async function expectRerouteAfter(edit: Partial<MapRoutesInput['requests'][number]>) {
  vi.useFakeTimers();
  try {
    const { h, port } = await settled(estate());
    h.rerender({ value: changeA(estate(), edit), scope: 'authority1', revision: {} });
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MS); });
    expect(port.sent).toHaveLength(2); expect(routed(port.sent[1])).toEqual(['A']);
    await act(async () => port.finish(1));
    expect(h.result.current.rows.get('A')).toEqual({ ...computeMapRoutes(port.sent[1].input)[0].route, pending: false });
  } finally { vi.useRealTimers(); }
}

test('a changed routing mode re-routes the edge at the same geometry', () => expectRerouteAfter({ mode: 'legacy-edge' }));

test('a changed Report flag re-routes the edge at the same geometry', () => expectRerouteAfter({ report: true }));

test('a clipped route is routed again, unclipped, once the obstacle that clipped it is gone', async () => {
  vi.useFakeTimers();
  try {
    const walled = estate(0, { extra: [WALL] });
    expect(computeMapRoutes(walled).map(row => row.route.clipped)).toEqual([true, true, true]);
    const { h, port } = await settled(walled);
    expect(h.result.current.rows.get('A')?.clipped).toBe(true);
    h.rerender({ value: estate(), scope: 'authority1', revision: {} });
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MS); });
    expect(port.sent).toHaveLength(2); expect(routed(port.sent[1])).toEqual(['A', 'C', 'E']);
    await act(async () => port.finish(1));
    expect(h.result.current.complete).toBe(true);
    for (const [i, key] of ['A', 'C', 'E'].entries()) {
      expect(h.result.current.rows.get(key)).toEqual({ ...computeMapRoutes(estate())[i].route, pending: false });
      expect(h.result.current.rows.get(key)?.clipped).toBe(false);
    }
  } finally { vi.useRealTimers(); }
});

test('a new card across a held route re-routes that route only', async () => {
  vi.useFakeTimers();
  try {
    const { h, port } = await settled(estate());
    const blocker = { x: 150, y: 190, w: 40, h: 50 }; // sits on row C's straight run
    h.rerender({ value: { ...estate(), obstacles: [...estate().obstacles, blocker] }, scope: 'authority1', revision: {} });
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MS); });
    expect(port.sent).toHaveLength(2); expect(routed(port.sent[1])).toEqual(['C']);
    expect(h.result.current.rows.get('C')?.pending).toBe(false);
  } finally { vi.useRealTimers(); }
});

test('a burst of live updates coalesces to one recompute, and paths stay drawn throughout', async () => {
  vi.useFakeTimers();
  try {
    const { h, port } = await settled(estate());
    const drawn = h.result.current.rows.get('A');
    for (let i = 1; i <= 20; i++) {
      h.rerender({ value: estate(i), scope: 'authority1', revision: {} });
      await act(async () => { vi.advanceTimersByTime(50); });
      expect(h.result.current.pending).toBe(false);
      expect(h.result.current.rows.get('A')).toBe(drawn);
    }
    expect(port.sent).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MS); });
    expect(port.sent).toHaveLength(2); expect(routed(port.sent[1])).toEqual(['A']);
    expect(port.sent[1].input.requests[0].source.x).toBe(20);
    await act(async () => port.finish(1));
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(port.sent).toHaveLength(2); expect(h.result.current.complete).toBe(true);
  } finally { vi.useRealTimers(); }
});

test('an update stream that never pauses still re-routes within the max wait', async () => {
  vi.useFakeTimers();
  try {
    const { h, port } = await settled(estate());
    for (let i = 1; i * 100 <= ROUTE_COALESCE_MAX_MS + 100; i++) {
      h.rerender({ value: estate(i), scope: 'authority1', revision: {} });
      await act(async () => { vi.advanceTimersByTime(100); });
    }
    expect(port.sent).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

test('a live update keeps the drawn path for a relationship whose route is being recomputed (no pending ink)', async () => {
  vi.useFakeTimers();
  try {
    const { h } = await settled(estate());
    const drawn = h.result.current.rows.get('A');
    h.rerender({ value: estate(20), scope: 'authority1', revision: {} });
    expect(h.result.current.rows.get('A')).toBe(drawn);
    expect(h.result.current.rows.get('A')?.pending).toBe(false);
    expect(h.result.current.pending).toBe(false); expect(h.result.current.complete).toBe(false);
  } finally { vi.useRealTimers(); }
});

// ---- E833 round 3 (card cf7d9c83): the cache holds a repaired route's claim ----
const repairedEstate = (extra: Array<{ x: number; y: number; w: number; h: number }> = []): MapRoutesInput => ({
  organization: 'horizontal', envelope: null,
  obstacles: [{ x: 400, y: -200, w: 200, h: 460 }, { x: 3000, y: -1000, w: 200, h: 2000 }, ...extra],
  requests: [{ key: 'edge', mode: 'flow', source: { x: 0, y: 0, w: 100, h: 60 }, target: { x: 1000, y: 0, w: 100, h: 60 } }] });
/** A small card on the repaired route's longest straight run, clear of the route drawn before the repair. */
function blockerOnRepaired() {
  const [row] = computeMapRoutes(repairedEstate());
  const points = row.route.points!;
  let best = 1, length = 0;
  for (let i = 1; i < points.length; i++) {
    const run = Math.abs(points[i][0] - points[i - 1][0]) + Math.abs(points[i][1] - points[i - 1][1]);
    if (run > length) { length = run; best = i; }
  }
  const x = (points[best][0] + points[best - 1][0]) / 2, y = (points[best][1] + points[best - 1][1]) / 2;
  const blocker = { x: x - 5, y: y - 5, w: 10, h: 10 };
  expect(routeBlockedBy(row.route, blocker)).toBe(true);
  expect(routeBlockedBy(row.before!, blocker)).toBe(false);
  return { row, blocker };
}
test('no-Worker path: the repaired route is drawn, and its before survives in the cache', () => {
  vi.stubGlobal('Worker', undefined);
  const { row, blocker } = blockerOnRepaired();
  expect(row.before).toBeDefined();
  const h = mount(repairedEstate());
  expect(h.result.current.rows.get('edge')).toEqual({ ...row.route, pending: false });
  // A new card across the repaired route, clear of its claim: the claim is drawn, nothing is routed again.
  h.rerender({ value: repairedEstate([blocker]), scope: 'authority1', revision: {} });
  expect(h.result.current.complete).toBe(true);
  expect(h.result.current.rows.get('edge')).toEqual({ ...row.before, pending: false });
});
test('worker path: a card across a held repaired route draws its claim without a re-route', async () => {
  vi.useFakeTimers();
  try {
    const { row, blocker } = blockerOnRepaired();
    const { h, port } = await settled(repairedEstate());
    expect(h.result.current.rows.get('edge')).toEqual({ ...row.route, pending: false });
    h.rerender({ value: repairedEstate([blocker]), scope: 'authority1', revision: {} });
    await act(async () => { vi.advanceTimersByTime(ROUTE_COALESCE_MAX_MS); });
    expect(port.sent).toHaveLength(1);
    expect(h.result.current.complete).toBe(true);
    expect(h.result.current.rows.get('edge')).toEqual({ ...row.before, pending: false });
  } finally { vi.useRealTimers(); }
});
