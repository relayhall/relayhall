// @vitest-environment jsdom
// Telemetry design v3 section 4.3 (plane 4) on the client: one loop per
// surface, batches of at most 100 ids, the fixed 503 and omitted ids
// tolerated, monotonic expiry against the nine-minute staleness window, the
// twenty-second deadline and the hidden-page pause.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../utils/auth';
import {
  hasActiveWorkSession,
  expireTaskSessionActivity,
  readTaskSessionActivity,
  readTaskSessions,
  sessionActivityApplies,
  sessionLineApplies,
  useTaskSessionActivity,
  type TaskSessionActivity,
} from './useTaskSessionActivity';

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const OBSERVED = '2026-11-24T12:00:00.000Z';
const ago = (seconds: number) => new Date(Date.parse(OBSERVED) - seconds * 1000).toISOString();
const TOTALS = { wallClockMs: 600_000, sessionRunMs: 600_000, allTokens: 42_100, allTokensUnknownConvention: 0, models: ['claude-opus-5'], efforts: ['high'], cost: [] };
const session = (state = 'active', seconds = 60, extra: Record<string, unknown> = {}) => ({
  sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0', connectorId: '33333333-3333-4333-8333-333333333333',
  sourceProduct: 'claude-code', state, by: { kind: 'connector', label: 'Relay' }, linkSource: 'mcp_write',
  startedAt: ago(seconds + 600), lastSeenAt: ago(seconds), lastWriteAt: null, durationMs: 600_000,
  models: ['claude-opus-5'], efforts: ['high'], allTokens: 42_100, allTokensUnknownConvention: 0, cost: [], ...extra,
});
const row = (taskId = id, sessions: unknown[] = [session()], counts: Record<string, unknown> = {}) => ({
  taskId, activeCount: sessions.filter((s) => (s as { state: string }).state === 'active').length,
  idleCount: 0, staleCount: sessions.filter((s) => (s as { state: string }).state === 'stale').length, finishedCount: 0,
  state: sessions.length ? (sessions[0] as { state: string }).state : 'none',
  needsAttention: false, sessions, totals: TOTALS, truncated: false, ...counts,
});
const none = (taskId = id) => row(taskId, [], { state: 'none', totals: { ...TOTALS, wallClockMs: 0, sessionRunMs: 0, allTokens: 0, models: [], efforts: [] } });
const body = (activity: unknown[]) => ({ success: true, observedAt: OBSERVED, staleAfterMs: 540000, activity });
const response = (value: unknown, ok = true, status = 200) => ({ ok, status, json: async () => value }) as Response;
const unavailable = () => response({ success: false, error: 'Task session activity could not be read', code: 'TASK_SESSION_ACTIVITY_UNAVAILABLE' }, false, 503);
const settle = async () => { await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); }); };
const urlOf = (call: number) => String(vi.mocked(authenticatedFetch).mock.calls[call][0]);
const idsOf = (call: number) => urlOf(call).split('ids=')[1].split(',');

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(authenticatedFetch).mockReset();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('which cards read and show session activity', () => {
  test('In Progress, Review and Stuck read; other statuses do not', () => {
    expect(['in-progress', 'review', 'stuck'].map(status => sessionActivityApplies({ status }))).toEqual([true, true, true]);
    expect(['ideas', 'todo', 'completed', 'archived'].map(status => sessionActivityApplies({ status }))).toEqual([false, false, false, false]);
  });

  test('In Progress shows any linked session; Review and Stuck only an active one; nothing linked shows nothing', () => {
    const active = { ...row(), activeCount: 1 } as unknown as TaskSessionActivity;
    const stale = { ...row(id, [session('stale', 900)]), activeCount: 0, staleCount: 1 } as unknown as TaskSessionActivity;
    const empty = none() as unknown as TaskSessionActivity;
    expect(sessionLineApplies('in-progress', stale)).toBe(true);
    expect(sessionLineApplies('review', active)).toBe(true);
    expect(sessionLineApplies('review', stale)).toBe(false);
    expect(sessionLineApplies('stuck', stale)).toBe(false);
    expect(sessionLineApplies('in-progress', empty)).toBe(false);
    expect(sessionLineApplies('in-progress', undefined)).toBe(false);
    expect(sessionLineApplies('todo', active)).toBe(false);
    const passiveRead = { ...row(id, [{ ...session('active', 10), linkSource: 'mcp_read' }]), activeCount: 1 } as unknown as TaskSessionActivity;
    const passiveReported = { ...row(id, [{ ...session('active', 10), linkSource: 'envelope_correlation' }]), activeCount: 1 } as unknown as TaskSessionActivity;
    const unfocusedWrite = { ...row(id, [{ ...session('active', 10), linkSource: 'mcp_write', isFocusedTask: false }]), activeCount: 1 } as unknown as TaskSessionActivity;
    expect(hasActiveWorkSession(active)).toBe(true);
    expect(hasActiveWorkSession(passiveRead)).toBe(false);
    expect(hasActiveWorkSession(passiveReported)).toBe(false);
    expect(hasActiveWorkSession(unfocusedWrite)).toBe(false);
    expect(sessionLineApplies('review', passiveRead)).toBe(false);
    expect(sessionLineApplies('stuck', passiveReported)).toBe(false);
    expect(sessionLineApplies('review', unfocusedWrite)).toBe(false);
    expect(sessionLineApplies('stuck', unfocusedWrite)).toBe(false);
  });
});

test('session activity is read from its route in batches of at most 100 ids, one after another', async () => {
  const ids = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  vi.mocked(authenticatedFetch).mockImplementation(async url => response(body(
    String(url).split('ids=')[1].split(',').map(taskId => none(taskId)))));
  const rows = await readTaskSessionActivity(ids, new AbortController().signal);
  expect(authenticatedFetch).toHaveBeenCalledTimes(3);
  expect(urlOf(0)).toContain('/tasks/session-activity?ids=');
  expect([idsOf(0).length, idsOf(1).length, idsOf(2).length]).toEqual([100, 100, 1]);
  expect(rows.size).toBe(201);
});

test('a Task with no linked session is a row in state none, not an error', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([none()])));
  const rows = await readTaskSessionActivity([id], new AbortController().signal);
  expect(rows.get(id)).toMatchObject({ state: 'none', sessions: [], activeCount: 0 });
});

test('an omitted id gets no row: never "none", and never an earlier answer', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([row(id), row(other)])));
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([row(id)])));
  const hook = renderHook(() => useTaskSessionActivity([id, other], 'viewer'));
  await settle();
  expect(hook.result.current.get(other)?.state).toBe('active');
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('active');
  expect(hook.result.current.has(other)).toBe(false);
});

test.each(['foreign', 'duplicate', 'future', 'bad-state', 'bad-session-state', 'hidden-with-label', 'bad-kind',
  'stale-after', 'negative-count', 'bad-tokens', 'no-totals'])('a hostile %s answer refuses the batch', async variant => {
  const rows: Array<Record<string, unknown>> = [row()];
  const first = rows[0].sessions as Array<Record<string, unknown>>;
  let staleAfterMs = 540000;
  if (variant === 'foreign') rows[0].taskId = other;
  if (variant === 'duplicate') rows.push(row());
  if (variant === 'future') first[0].lastSeenAt = '2026-11-24T12:00:05.001Z';
  if (variant === 'bad-state') rows[0].state = 'running';
  if (variant === 'bad-session-state') first[0].state = 'running';
  if (variant === 'hidden-with-label') first[0].by = { kind: 'hidden', label: 'Relay' };
  if (variant === 'bad-kind') first[0].by = { kind: 'principal', label: 'Relay' };
  if (variant === 'stale-after') staleAfterMs = 600000;
  if (variant === 'negative-count') rows[0].activeCount = -1;
  if (variant === 'bad-tokens') first[0].allTokens = '42100';
  if (variant === 'no-totals') delete rows[0].totals;
  vi.mocked(authenticatedFetch).mockResolvedValue(response({ ...body(rows), staleAfterMs }));
  await expect(readTaskSessionActivity([id], new AbortController().signal)).rejects.toThrow(/Invalid session activity/);
});

test('without services:read the hidden row (no ids, no spend) is accepted as sent', async () => {
  const hidden = session('active', 60, {
    sessionRef: null, connectorId: null, by: { kind: 'hidden', label: null }, models: [], efforts: [],
    allTokens: null, allTokensUnknownConvention: null, cost: [],
  });
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([row(id, [hidden], {
    totals: { ...TOTALS, allTokens: null, allTokensUnknownConvention: null, models: [], efforts: [], cost: [] },
  })])));
  const rows = await readTaskSessionActivity([id], new AbortController().signal);
  expect(rows.get(id)?.sessions[0]).toMatchObject({ sessionRef: null, by: { kind: 'hidden', label: null }, allTokens: null });
  expect(rows.get(id)?.totals.allTokens).toBeNull();
});

test('a live session turns stale at nine minutes with no refresh, on the monotonic clock', async () => {
  let monotonic = 0; vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  // Last seen 500 s before the read: 40 s of life left. The next read (at
  // 30 s) hangs, so nothing refreshes it before its own deadline (at 40 s).
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([row(id, [session('active', 500)])])));
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  const hook = renderHook(() => useTaskSessionActivity([id], 'viewer'));
  await settle(); expect(hook.result.current.get(id)?.state).toBe('active');
  // A wall clock moved back a day cannot keep it fresh.
  vi.setSystemTime(new Date('2026-11-23T12:00:00.000Z'));
  monotonic = 39_999; await act(async () => { vi.advanceTimersByTime(39_999); });
  expect(hook.result.current.get(id)?.activeCount).toBe(1);
  monotonic = 40_000; await act(async () => { vi.advanceTimersByTime(1); });
  expect(hook.result.current.get(id)).toMatchObject({ state: 'stale', activeCount: 0, staleCount: 1, needsAttention: true });
  expect(hook.result.current.get(id)?.sessions[0].state).toBe('stale');
});

test('the row deadline turns every counted live session stale, listed or not', () => {
  const parsed = {
    ...row(id, [session('active', 60)], { activeCount: 3, idleCount: 1 }),
    sessions: [{ ...session('active', 60), freshUntil: 100 }], freshUntil: 100,
  } as unknown as TaskSessionActivity;
  expect(expireTaskSessionActivity(parsed, 99)).toBe(parsed);
  expect(expireTaskSessionActivity(parsed, 100)).toMatchObject({ activeCount: 0, idleCount: 0, staleCount: 4, state: 'stale', needsAttention: true });
});

test('reading the same session again cannot renew its lifetime', async () => {
  let monotonic = 0; vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([row(id, [session('active', 500)])])));
  // The second read answers the same session, but claims it is only 470 s old.
  vi.mocked(authenticatedFetch).mockResolvedValue(response({ ...body([row(id, [session('active', 500)])]), observedAt: ago(30) }));
  const hook = renderHook(() => useTaskSessionActivity([id], 'viewer'));
  await settle();
  monotonic = 30_000; await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('active');
  monotonic = 40_000; await act(async () => { vi.advanceTimersByTime(10_000); });
  expect(hook.result.current.get(id)?.state).toBe('stale');
});

test('the fixed 503 shows nothing and the loop carries on', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(body([row()])));
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(unavailable());
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([none()])));
  const hook = renderHook(() => useTaskSessionActivity([id], 'viewer'));
  await settle(); expect(hook.result.current.get(id)?.state).toBe('active');
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.size).toBe(0);
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('none');
  expect(authenticatedFetch).toHaveBeenCalledTimes(3);
});

test('a hidden page makes no request until it is visible again, and shows nothing meanwhile', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([row()])));
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  const hook = renderHook(() => useTaskSessionActivity([id], 'viewer'));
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
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([row(id), row(other)])));
  const hook = renderHook(({ ids, viewer }) => useTaskSessionActivity(ids, viewer), { initialProps: { ids: [id, other], viewer: 'one' } });
  await settle(); expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  hook.rerender({ ids: [other.toUpperCase(), id], viewer: 'one' }); await settle();
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(hook.result.current.get(id)?.state).toBe('active');
  // Another viewer never sees the first viewer's rows, even before its read lands.
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  hook.rerender({ ids: [id, other], viewer: 'two' });
  expect(hook.result.current.size).toBe(0);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
});

test('no ids makes no request', async () => {
  const hook = renderHook(() => useTaskSessionActivity([], 'viewer'));
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(authenticatedFetch).not.toHaveBeenCalled();
  expect(hook.result.current.size).toBe(0);
});

test('unmount aborts the read', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  const hook = renderHook(() => useTaskSessionActivity([id], 'viewer'));
  const signal = vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal;
  hook.unmount();
  expect(signal?.aborted).toBe(true);
});

test('a hung read is abandoned at twenty seconds and its late answer cannot publish', async () => {
  let late!: (value: Response) => void;
  vi.mocked(authenticatedFetch).mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([none()])));
  const hook = renderHook(() => useTaskSessionActivity([id], 'viewer'));
  await act(async () => { vi.advanceTimersByTime(19_999); });
  expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => { late(response(body([row()]))); }); await settle();
  expect(hook.result.current.has(id)).toBe(false);
  await act(async () => { vi.advanceTimersByTime(30_000); }); await settle();
  expect(hook.result.current.get(id)?.state).toBe('none');
});

test('one loop for the whole surface: thirty seconds between reads, all ids in one request', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(body([row(id), row(other)])));
  renderHook(() => useTaskSessionActivity([id, other], 'viewer'));
  await settle(); expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(idsOf(0).sort()).toEqual([id, other]);
  await act(async () => { vi.advanceTimersByTime(29_999); }); expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(1); }); await settle();
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
});

describe('one Task\'s sessions (GET /tasks/{id}/sessions)', () => {
  const page = (extra: Record<string, unknown> = {}) => ({
    success: true, observedAt: OBSERVED, staleAfterMs: 540000, ...row(id), total: 1, offset: 0, limit: 50, nextOffset: null, ...extra,
  });

  test('sends the page parameters and returns the list with its paging', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(response(page()));
    const list = await readTaskSessions(id, { includeFinished: true, limit: 50 });
    expect(urlOf(0)).toContain(`/tasks/${id}/sessions?includeFinished=true&limit=50`);
    expect(list).toMatchObject({ taskId: id, total: 1, limit: 50, nextOffset: null, activeCount: 1 });
  });

  test('a 404 is "Task not found", a 503 a refusal, a malformed page invalid', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response({ success: false, code: 'TASK_NOT_FOUND' }, false, 404));
    await expect(readTaskSessions(id, {})).rejects.toThrow('Task not found');
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(unavailable());
    await expect(readTaskSessions(id, {})).rejects.toThrow('Agent sessions could not be read');
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(page({ taskId: other })));
    await expect(readTaskSessions(id, {})).rejects.toThrow(/Invalid/);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(page({ total: -1 })));
    await expect(readTaskSessions(id, {})).rejects.toThrow(/Invalid/);
  });

  test('parses optional lastTaskActivityAt and isFocusedTask while rejecting malformed values', async () => {
    const validRow = row(id);
    const validBase = validRow.sessions[0] as Record<string, unknown>;
    validRow.sessions[0] = {
      ...validBase,
      lastTaskActivityAt: OBSERVED,
      isFocusedTask: false,
    };
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(page(validRow)));
    const parsed = await readTaskSessions(id, {});
    expect(parsed.sessions[0]).toMatchObject({ lastTaskActivityAt: OBSERVED, isFocusedTask: false });

    const badFocus = row(id);
    badFocus.sessions[0] = { ...(badFocus.sessions[0] as Record<string, unknown>), isFocusedTask: 'yes' };
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(page(badFocus)));
    await expect(readTaskSessions(id, {})).rejects.toThrow(/Invalid/);

    const badTime = row(id);
    badTime.sessions[0] = { ...(badTime.sessions[0] as Record<string, unknown>), lastTaskActivityAt: 'not-a-time' };
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(page(badTime)));
    await expect(readTaskSessions(id, {})).rejects.toThrow(/Invalid/);
  });
});
