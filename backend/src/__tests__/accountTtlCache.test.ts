/**
 * Card 38dc2510 (V-50): the per-Account TTL cache the plugin bridge puts in
 * front of `telemetryStats`. An Account is only ever handed figures computed
 * for itself; the live companion is telemetryBreakdownRollupsLive test 1.
 */
import { createAccountTtlCache } from '../utils/accountTtlCache';

const A = '10000000-0000-4000-8000-00000000000a';
const B = '10000000-0000-4000-8000-00000000000b';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('createAccountTtlCache', () => {
  test('warm for one Account, another Account is computed for itself and never served the first one\'s answer', async () => {
    const c = clock();
    const cache = createAccountTtlCache<{ account: string }>({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    const computed: string[] = [];
    const figures = (account: string) => async () => { computed.push(account); return { account }; };
    const warmA = await cache.get(A, figures(A));
    const servedB = await cache.get(B, figures(B));
    expect(servedB).toEqual({ account: B });
    expect(servedB).not.toBe(warmA);
    expect(computed).toEqual([A, B]);
    // Both stay separate while warm.
    expect(await cache.get(A, figures(A))).toBe(warmA);
    expect(await cache.get(B, figures(B))).toBe(servedB);
    expect(computed).toEqual([A, B]);
  });

  test('an answer lives for the TTL and is recomputed after it', async () => {
    const c = clock();
    const cache = createAccountTtlCache<number>({ ttlMs: 60_000, maxEntries: 10, now: c.now });
    let n = 0;
    const compute = async () => { n += 1; return n; };
    expect(await cache.get(A, compute)).toBe(1);
    c.advance(59_999);
    expect(await cache.get(A, compute)).toBe(1);
    c.advance(1);
    expect(await cache.get(A, compute)).toBe(2);
  });

  test('single-flight per Account: concurrent reads of one Account share one computation, another Account does not join it', async () => {
    const cache = createAccountTtlCache<string>({ ttlMs: 60_000, maxEntries: 10 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const slow = (account: string) => async () => { calls += 1; await gate; return account; };
    const p1 = cache.get(A, slow(A));
    const p2 = cache.get(A, slow(A));
    const p3 = cache.get(B, slow(B));
    release();
    expect(await Promise.all([p1, p2, p3])).toEqual([A, A, B]);
    expect(calls).toBe(2);
  });

  test('a failure is never stored: the next read computes again', async () => {
    const cache = createAccountTtlCache<string>({ ttlMs: 60_000, maxEntries: 10 });
    await expect(cache.get(A, async () => { throw new Error('statement timeout'); })).rejects.toThrow('statement timeout');
    expect(cache.size).toBe(0);
    expect(await cache.get(A, async () => 'ok')).toBe('ok');
  });

  test('bounded: the oldest Account is evicted first; a TTL of 0 never stores; an empty Account id is refused', async () => {
    const cache = createAccountTtlCache<string>({ ttlMs: 60_000, maxEntries: 2 });
    await cache.get('a1', async () => '1');
    await cache.get('a2', async () => '2');
    await cache.get('a3', async () => '3');
    expect(cache.size).toBe(2);
    expect(await cache.get('a1', async () => 'recomputed')).toBe('recomputed');

    const off = createAccountTtlCache<number>({ ttlMs: 0, maxEntries: 2 });
    let n = 0;
    await off.get(A, async () => ++n);
    expect(await off.get(A, async () => ++n)).toBe(2);
    expect(off.size).toBe(0);

    await expect(cache.get('', async () => 'x')).rejects.toThrow(/Account id/);
  });
});
