/**
 * DATABASE HEALTH INSTRUMENTATION (Item 25, performance release requirement).
 *
 * Two things must reach the owner at once, and both are measured here, in
 * process, with no database round trip of their own (a monitor that needs the
 * database to say the database is stuck says nothing when it matters):
 *
 *   1. a query that runs for 30 s or longer (`relayhall_db_slow_queries_total`,
 *      plus the age of the oldest statement still running, so a query that is
 *      stuck RIGHT NOW is visible before it ends or is cancelled), and
 *   2. pool exhaustion: an acquisition that found every connection of a pool
 *      busy and had to queue (`relayhall_db_pool_exhausted_total`), and an
 *      acquisition that gave up waiting (`relayhall_db_pool_acquire_timeouts_total`).
 *
 * The families are rendered as Prometheus text exposition by
 * `renderDatabaseHealthMetrics()` and served through the existing collector
 * route (`GET /metrics`) to a collector whose Account holds the deployment
 * administrator role only: they describe the deployment, not an Account.
 *
 * Nothing here records SQL text, parameters or row data. A slow statement is
 * identified in the log by its pool, its duration and its first keyword only.
 */
import type { Pool, PoolClient } from 'pg';

/** A statement at or above this many milliseconds is a slow query. */
export const SLOW_QUERY_THRESHOLD_MS = 30_000;
/** PostgreSQL `query_canceled`: what a `statement_timeout` cancellation answers. */
export const STATEMENT_TIMEOUT_SQLSTATE = '57014';
/** Peak waiter gauge window: the highest queue seen within the last five minutes. */
const PEAK_WINDOW_SLOTS = 5;
const PEAK_SLOT_MS = 60_000;

export interface PoolHealthCounters {
  name: string;
  max: number;
  statementTimeoutMs: number;
  acquisitions: number;
  exhausted: number;
  acquireTimeouts: number;
  slowQueries: number;
  statementTimeouts: number;
  queryErrors: number;
}

export interface PoolHealthSnapshot extends PoolHealthCounters {
  total: number;
  idle: number;
  waiting: number;
  peakWaiting: number;
  oldestInflightMs: number;
}

interface TrackedPool {
  pool: Pool;
  counters: PoolHealthCounters;
  inflight: Map<number, number>;
  peaks: { slot: number; value: number }[];
}

const tracked = new Map<string, TrackedPool>();
let inflightSequence = 0;
let clock: () => number = () => Date.now();
let slowQueryLogger: (line: string) => void = (line) => { console.warn(line); };

/** Test seam: a deterministic clock and a captured logger. */
export function setDatabaseHealthTestHooks(hooks: { now?: () => number; log?: (line: string) => void }): void {
  if (hooks.now) clock = hooks.now;
  if (hooks.log) slowQueryLogger = hooks.log;
}

/** Test seam: forget every tracked pool and restore the real clock and logger. */
export function resetDatabaseHealthForTests(): void {
  tracked.clear();
  inflightSequence = 0;
  clock = () => Date.now();
  slowQueryLogger = (line) => { console.warn(line); };
}

function recordPeak(entry: TrackedPool, waiting: number): void {
  const slot = Math.floor(clock() / PEAK_SLOT_MS);
  const last = entry.peaks[entry.peaks.length - 1];
  if (last && last.slot === slot) {
    if (waiting > last.value) last.value = waiting;
  } else {
    entry.peaks.push({ slot, value: waiting });
  }
  while (entry.peaks.length > 0 && entry.peaks[0].slot <= slot - PEAK_WINDOW_SLOTS) entry.peaks.shift();
}

function peakWaiting(entry: TrackedPool): number {
  const slot = Math.floor(clock() / PEAK_SLOT_MS);
  let peak = 0;
  for (const p of entry.peaks) if (p.slot > slot - PEAK_WINDOW_SLOTS && p.value > peak) peak = p.value;
  return peak;
}

/** pg-pool's own acquisition deadline: a plain Error with no SQLSTATE. */
export function isAcquireTimeout(err: unknown): boolean {
  return err instanceof Error && !(err as { code?: unknown }).code
    && /timeout exceeded when trying to connect/i.test(err.message);
}

function statementKeyword(text: unknown): string {
  const sql = typeof text === 'string' ? text : (text && typeof (text as { text?: unknown }).text === 'string'
    ? (text as { text: string }).text : '');
  const keyword = /^\s*([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase() ?? 'UNKNOWN';
  return keyword.slice(0, 12);
}

function finishQuery(entry: TrackedPool, id: number, err: unknown, text: unknown): void {
  const started = entry.inflight.get(id);
  entry.inflight.delete(id);
  if (started === undefined) return;
  const elapsed = clock() - started;
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  const timedOut = code === STATEMENT_TIMEOUT_SQLSTATE;
  if (err) entry.counters.queryErrors += 1;
  if (timedOut) entry.counters.statementTimeouts += 1;
  if (elapsed >= SLOW_QUERY_THRESHOLD_MS || timedOut) {
    entry.counters.slowQueries += 1;
    slowQueryLogger(`[db] slow query pool=${entry.counters.name} elapsed_ms=${elapsed} `
      + `statement=${statementKeyword(text)} outcome=${timedOut ? 'statement_timeout' : err ? 'error' : 'ok'}`);
  }
}

/**
 * Time every statement a client of this pool runs. pg-pool itself calls
 * `client.query(text, values, callback)`, so wrapping the client covers
 * `pool.query`, `pool.connect()` transactions and every helper alike.
 * Submittables (cursors, streams) are passed through untimed.
 */
function instrumentClient(name: string, client: PoolClient): void {
  const marked = client as PoolClient & { __relayhallTimed?: boolean };
  if (marked.__relayhallTimed) return;
  marked.__relayhallTimed = true;
  const original = client.query.bind(client) as (...args: unknown[]) => unknown;
  (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]): unknown => {
    const entry = tracked.get(name);
    const first = args[0];
    if (!entry || (first && typeof (first as { submit?: unknown }).submit === 'function')) return original(...args);
    const id = ++inflightSequence;
    entry.inflight.set(id, clock());
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      const callback = last as (err: unknown, res: unknown) => void;
      args[args.length - 1] = (err: unknown, res: unknown) => {
        finishQuery(entry, id, err, first);
        callback(err, res);
      };
      try {
        return original(...args);
      } catch (err) {
        finishQuery(entry, id, err, first);
        throw err;
      }
    }
    let result: unknown;
    try {
      result = original(...args);
    } catch (err) {
      finishQuery(entry, id, err, first);
      throw err;
    }
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<unknown>).then(
        () => finishQuery(entry, id, null, first),
        (err) => finishQuery(entry, id, err, first),
      );
    } else {
      finishQuery(entry, id, null, first);
    }
    return result;
  };
}

/**
 * Register a pool under a stable label and instrument it. A second
 * registration under the same name replaces the counters (tests).
 */
export function instrumentPool(pool: Pool, name: string, options: { max: number; statementTimeoutMs: number }): Pool {
  tracked.set(name, {
    pool,
    counters: {
      name, max: options.max, statementTimeoutMs: options.statementTimeoutMs,
      acquisitions: 0, exhausted: 0, acquireTimeouts: 0, slowQueries: 0, statementTimeouts: 0, queryErrors: 0,
    },
    inflight: new Map(),
    peaks: [],
  });
  const marked = pool as Pool & { __relayhallInstrumented?: boolean };
  if (marked.__relayhallInstrumented) return pool;
  marked.__relayhallInstrumented = true;
  if (typeof pool.on === 'function') {
    pool.on('connect', (client: PoolClient) => instrumentClient(name, client));
  }

  // Acquisition accounting. `pool.query` acquires through `pool.connect`
  // internally, so wrapping `connect` sees both. Exhaustion = every
  // connection of the pool is checked out at the moment of asking, so the
  // caller queues behind the others.
  if (typeof pool.connect !== 'function') return pool;
  const originalConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]): unknown => {
    const entry = tracked.get(name);
    if (!entry) return originalConnect(...args);
    entry.counters.acquisitions += 1;
    const total = Number(pool.totalCount ?? 0);
    const idle = Number(pool.idleCount ?? 0);
    const saturated = total >= entry.counters.max && idle === 0;
    if (saturated) entry.counters.exhausted += 1;
    recordPeak(entry, Number(pool.waitingCount ?? 0) + (saturated ? 1 : 0));
    const callback = typeof args[0] === 'function'
      ? args[0] as (err: unknown, client?: unknown, done?: unknown) => void : null;
    if (callback) {
      return originalConnect((err: unknown, client: unknown, done: unknown) => {
        if (err && isAcquireTimeout(err)) entry.counters.acquireTimeouts += 1;
        callback(err, client, done);
      });
    }
    const result = originalConnect() as Promise<PoolClient>;
    return result.catch((err: unknown) => {
      if (isAcquireTimeout(err)) entry.counters.acquireTimeouts += 1;
      throw err;
    });
  };
  return pool;
}

/** A read-only copy of one pool's counters and live state. */
export function poolHealthSnapshot(name: string): PoolHealthSnapshot | null {
  const entry = tracked.get(name);
  if (!entry) return null;
  const now = clock();
  let oldest = 0;
  for (const started of entry.inflight.values()) oldest = Math.max(oldest, now - started);
  const waiting = Number(entry.pool.waitingCount ?? 0);
  return {
    ...entry.counters,
    total: Number(entry.pool.totalCount ?? 0),
    idle: Number(entry.pool.idleCount ?? 0),
    waiting,
    peakWaiting: Math.max(peakWaiting(entry), waiting),
    oldestInflightMs: oldest,
  };
}

/** Labels of every instrumented pool, sorted. */
export function trackedPoolNames(): string[] {
  return [...tracked.keys()].sort();
}

/**
 * Prometheus text exposition for every tracked pool. Pool labels are fixed
 * code constants (`main`, `telemetry`, ...), never caller input.
 */
export function renderDatabaseHealthMetrics(): string {
  const snapshots = trackedPoolNames()
    .map((n) => poolHealthSnapshot(n))
    .filter((s): s is PoolHealthSnapshot => s !== null);
  const lines: string[] = [];
  const family = (name: string, type: 'gauge' | 'counter', help: string, value: (s: PoolHealthSnapshot) => number) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const s of snapshots) lines.push(`${name}{pool="${s.name}"} ${value(s)}`);
  };
  lines.push('# HELP relayhall_db_slow_query_threshold_seconds A statement at or above this duration counts as a slow query.',
    '# TYPE relayhall_db_slow_query_threshold_seconds gauge',
    `relayhall_db_slow_query_threshold_seconds ${SLOW_QUERY_THRESHOLD_MS / 1000}`);
  family('relayhall_db_pool_max_connections', 'gauge', 'Configured connection ceiling of the pool.', (s) => s.max);
  family('relayhall_db_pool_connections', 'gauge', 'Connections currently open in the pool.', (s) => s.total);
  family('relayhall_db_pool_idle_connections', 'gauge', 'Open connections currently idle.', (s) => s.idle);
  family('relayhall_db_pool_waiting_clients', 'gauge', 'Callers queued for a connection right now.', (s) => s.waiting);
  family('relayhall_db_pool_waiting_clients_peak5m', 'gauge', 'Highest queue for a connection within the last five minutes.', (s) => s.peakWaiting);
  family('relayhall_db_pool_acquisitions_total', 'counter', 'Connection acquisitions requested.', (s) => s.acquisitions);
  family('relayhall_db_pool_exhausted_total', 'counter', 'Acquisitions that found every connection busy and had to queue.', (s) => s.exhausted);
  family('relayhall_db_pool_acquire_timeouts_total', 'counter', 'Acquisitions that gave up waiting for a connection.', (s) => s.acquireTimeouts);
  family('relayhall_db_statement_timeout_seconds', 'gauge', 'Server-side statement_timeout every connection of the pool carries.', (s) => s.statementTimeoutMs / 1000);
  family('relayhall_db_slow_queries_total', 'counter', 'Statements that ran for the slow-query threshold or longer, or were cancelled by statement_timeout.', (s) => s.slowQueries);
  family('relayhall_db_statement_timeouts_total', 'counter', 'Statements cancelled by statement_timeout.', (s) => s.statementTimeouts);
  family('relayhall_db_query_errors_total', 'counter', 'Statements that answered an error.', (s) => s.queryErrors);
  family('relayhall_db_query_inflight_oldest_seconds', 'gauge', 'Age of the oldest statement still running on the pool.', (s) => Math.round(s.oldestInflightMs / 100) / 10);
  return `${lines.join('\n')}\n`;
}
