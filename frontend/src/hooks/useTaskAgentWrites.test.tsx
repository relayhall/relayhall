// @vitest-environment jsdom
// Task activity contract v2 on the client: one loop per surface, batches of
// at most 100 ids, the fixed 503 and omitted ids tolerated, monotonic expiry
// at nine minutes, the twenty-second deadline and the hidden-page pause.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../utils/auth';
import { readTaskAgentWrites, useTaskAgentWrites } from './useTaskAgentWrites';

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const OBSERVED = '2026-11-12T12:00:00.000Z';
const ago = (seconds: number) => new Date(Date.parse(OBSERVED) - seconds * 1000).toISOString();
const active = (taskId = id, seconds = 60) => ({ taskId, state: 'active', at: ago(seconds), by: { kind: 'connector', label: 'Relay' } });
const body = (writes: unknown[]) => ({ success: true, observedAt: OBSERVED, staleAfterMs: 540000, writes });
const response = (value: unknown, ok = true, status = 200) => ({ ok, status, json: async () => value }) as Response;
const unavailable = () => response({ success: false, error: 'Agent writes are unavailable', code: 'TASK_AGENT_WRITES_UNAVAILABLE' }, false, 503);
const settle = async () => { await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); }); };
const urlOf = (call: number) => String(vi.mocked(authenticatedFetch).mock.calls[call][0]);
const idsOf = (call: number) => urlOf(call).split('ids=')[1].split(',');

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(authenticatedFetch).mockReset();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

test('agent writes are read from the v2 route in batches of at most 100 ids, one after another', async () => {
  const ids = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  vi.mocked(authenticatedFetch).mockImplementation(async url => response(body(
    String(url).split('ids=')[1].split(',').map(taskId => ({ taskId, state: 'none', at: null, by: null })))));
  const rows = await readTaskAgentWrites(ids, new AbortController().signal);
  expect(authenticatedFetch).toHaveBeenCalledTimes(3);
  expect(urlOf(0)).toContain('/tasks/agent-writes?ids=');
  expect([idsOf(0).length, idsOf(1).length, idsOf(2).length]).toEqual([100, 100, 1]);
  expect(rows.size).toBe(201);
});

test('an omitted id gets no row: never "none", and never an earlier answer', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([active(id), active(other)])));
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([active(id)])));
  const hook = renderHook(() => useTaskAgentWrites([id, other], 'viewer'));
  await settle();
  expect(hook.result.current.get(other)?.state).toBe('active');
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('active');
  expect(hook.result.current.has(other)).toBe(false);
});

test.each(['foreign', 'duplicate', 'future', 'bad-state', 'none-with-time', 'hidden-with-label', 'bad-kind', 'stale-after'])('a hostile %s answer refuses the batch', async variant => {
  const rows: Array<Record<string, unknown>> = [active()];
  let staleAfterMs = 540000;
  if (variant === 'foreign') rows[0].taskId = other;
  if (variant === 'duplicate') rows.push(active());
  if (variant === 'future') rows[0].at = '2026-11-12T12:00:05.001Z';
  if (variant === 'bad-state') rows[0].state = 'running';
  if (variant === 'none-with-time') rows[0].state = 'none';
  if (variant === 'hidden-with-label') rows[0].by = { kind: 'hidden', label: 'Relay' };
  if (variant === 'bad-kind') rows[0].by = { kind: 'principal', label: 'Relay' };
  if (variant === 'stale-after') staleAfterMs = 600000;
  vi.mocked(authenticatedFetch).mockResolvedValue(response({ ...body(rows), staleAfterMs }));
  await expect(readTaskAgentWrites([id], new AbortController().signal)).rejects.toThrow(/Invalid agent writes/);
});

test('a write up to 5 s after observedAt is clock skew: age zero, never extra lifetime', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  for (const at of ['2026-11-12T12:00:03.000Z', '2026-11-12T12:00:05.000Z']) {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([{ ...active(), at }])));
    const read = await readTaskAgentWrites([id], new AbortController().signal).catch((error: Error) => error.message);
    expect(typeof read === 'string' ? read : read.get(id)).toMatchObject({ state: 'active', at, ageAtRead: 0, freshUntil: 540000 });
  }
});

test('an active write turns stale at nine minutes with no refresh, on the monotonic clock', async () => {
  let monotonic = 0; vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  // 500 s old at the read: 40 s of life left. The next read (at 30 s) hangs,
  // so nothing refreshes it before its own deadline (at 50 s) would end it.
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([active(id, 500)])));
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  const hook = renderHook(() => useTaskAgentWrites([id], 'viewer'));
  await settle(); expect(hook.result.current.get(id)?.state).toBe('active');
  // A wall clock moved back a day cannot keep it fresh.
  vi.setSystemTime(new Date('2026-11-11T12:00:00.000Z'));
  monotonic = 39_999; await act(async () => { vi.advanceTimersByTime(39_999); });
  expect(hook.result.current.get(id)?.state).toBe('active');
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  monotonic = 40_000; await act(async () => { vi.advanceTimersByTime(1); });
  expect(hook.result.current.get(id)?.state).toBe('stale');
  expect(hook.result.current.get(id)?.at).toBe(ago(500));
});

test('reading the same write again cannot renew its lifetime', async () => {
  let monotonic = 0; vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([active(id, 500)])));
  // The second read answers the same write, but claims it is only 470 s old.
  vi.mocked(authenticatedFetch).mockResolvedValue(response({ ...body([active(id, 500)]), observedAt: ago(30) }));
  const hook = renderHook(() => useTaskAgentWrites([id], 'viewer'));
  await settle();
  monotonic = 30_000; await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('active');
  monotonic = 40_000; await act(async () => { vi.advanceTimersByTime(10_000); });
  expect(hook.result.current.get(id)?.state).toBe('stale');
});

test('the fixed 503 shows nothing and the loop carries on', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([active()])));
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(unavailable());
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([{ taskId: id, state: 'none', at: null, by: null }])));
  const hook = renderHook(() => useTaskAgentWrites([id], 'viewer'));
  await settle(); expect(hook.result.current.get(id)?.state).toBe('active');
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.size).toBe(0);
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('none');
  expect(authenticatedFetch).toHaveBeenCalledTimes(3);
});

test('a hidden page makes no agent-writes request until it is visible again, and shows nothing meanwhile', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([active()])));
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  const hook = renderHook(() => useTaskAgentWrites([id], 'viewer'));
  await act(async () => { vi.advanceTimersByTime(120_000); });
  expect(authenticatedFetch).not.toHaveBeenCalled();
  act(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await settle(); expect(hook.result.current.get(id)?.state).toBe('active');
  act(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  expect(hook.result.current.size).toBe(0);
  await act(async () => { vi.advanceTimersByTime(120_000); });
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
});

test('the read is keyed on the viewer and the id set only', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([active(id), active(other)])));
  const hook = renderHook(({ ids, viewer }) => useTaskAgentWrites(ids, viewer), { initialProps: { ids: [id, other], viewer: 'one' } });
  await settle(); expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  // The same set in another order and case is the same scope: no new read.
  hook.rerender({ ids: [other.toUpperCase(), id], viewer: 'one' }); await settle();
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(hook.result.current.get(id)?.state).toBe('active');
  // Another viewer never sees the first viewer's rows, even before its read lands.
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  hook.rerender({ ids: [id, other], viewer: 'two' });
  expect(hook.result.current.size).toBe(0);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
});

test('unmount aborts the read', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  const hook = renderHook(() => useTaskAgentWrites([id], 'viewer'));
  const signal = vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal;
  hook.unmount();
  expect(signal?.aborted).toBe(true);
});

test('a hung read is abandoned at twenty seconds and its late answer cannot publish', async () => {
  let late!: (value: Response) => void;
  vi.mocked(authenticatedFetch).mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([{ taskId: id, state: 'none', at: null, by: null }])));
  const hook = renderHook(() => useTaskAgentWrites([id], 'viewer'));
  await act(async () => { vi.advanceTimersByTime(19_999); });
  expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => { late(response(body([active()]))); }); await settle();
  expect(hook.result.current.has(id)).toBe(false);
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('none');
});

test('one loop for the whole surface: thirty seconds between reads, all ids in one request', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([active(id), active(other)])));
  renderHook(() => useTaskAgentWrites([id, other], 'viewer'));
  await settle(); expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(idsOf(0).sort()).toEqual([id, other]);
  await act(async () => { vi.advanceTimersByTime(29_999); }); expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(1); }); await settle();
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
});
