import { EventEmitter } from 'events';
import type { Pool } from 'pg';
import {
  DEFAULT_STATEMENT_TIMEOUT_MS,
  DEFAULT_TELEMETRY_POOL_MAX,
  DEFAULT_TELEMETRY_STATEMENT_TIMEOUT_MS,
  MAIN_POOL_MAX,
  mainPoolMax,
  mainStatementTimeoutMs,
  telemetryPoolMax,
  telemetryStatementTimeoutMs,
} from '../db/connection';
import {
  SLOW_QUERY_THRESHOLD_MS,
  STATEMENT_TIMEOUT_SQLSTATE,
  instrumentPool,
  poolHealthSnapshot,
  renderDatabaseHealthMetrics,
  resetDatabaseHealthForTests,
  setDatabaseHealthTestHooks,
} from '../db/poolMetrics';

class FakeClient extends EventEmitter {
  constructor(private readonly handler: (sql: string) => Promise<{ rows: unknown[] }> | { rows: unknown[] }) {
    super();
  }
  query(text: unknown, valuesOrCb?: unknown, maybeCb?: unknown): unknown {
    const cb = typeof valuesOrCb === 'function' ? valuesOrCb : typeof maybeCb === 'function' ? maybeCb : null;
    const sql = typeof text === 'string' ? text : String((text as { text?: string })?.text ?? '');
    const exec = async () => this.handler(sql);
    if (cb) {
      exec().then((r) => (cb as (e: unknown, r?: unknown) => void)(null, r), (e) => (cb as (e: unknown) => void)(e));
      return undefined;
    }
    return exec();
  }
  release(): void {}
}

class FakePool extends EventEmitter {
  totalCount = 0;
  idleCount = 0;
  waitingCount = 0;
  constructor(private readonly clientFactory: () => FakeClient) { super(); }
  connect(cb?: (err: unknown, client?: FakeClient, done?: () => void) => void): unknown {
    const client = this.clientFactory();
    this.emit('connect', client);
    if (cb) {
      queueMicrotask(() => cb(null, client, () => {}));
      return undefined;
    }
    return Promise.resolve(client);
  }
  async query(text: string): Promise<unknown> {
    const client = await (this.connect() as Promise<FakeClient>);
    return client.query(text);
  }
}

describe('database timeout bounds and pool Prometheus instrumentation', () => {
  afterEach(() => {
    resetDatabaseHealthForTests();
  });

  test('statement timeout and telemetry pool bounds clamp safely and never disable', () => {
    expect(mainStatementTimeoutMs({})).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(telemetryStatementTimeoutMs({})).toBe(DEFAULT_TELEMETRY_STATEMENT_TIMEOUT_MS);
    expect(mainPoolMax({})).toBe(MAIN_POOL_MAX);
    expect(mainPoolMax({ DB_POOL_MAX: '10' })).toBe(10);
    expect(mainPoolMax({ DB_POOL_MAX: '0' })).toBe(1);
    expect(mainPoolMax({ DB_POOL_MAX: '100' })).toBe(50);
    expect(mainPoolMax({ DB_POOL_MAX: 'garbage' })).toBe(MAIN_POOL_MAX);
    expect(telemetryPoolMax({})).toBe(DEFAULT_TELEMETRY_POOL_MAX);

    expect(mainStatementTimeoutMs({ RELAYHALL_DB_STATEMENT_TIMEOUT_MS: '0' })).toBe(1_000);
    expect(mainStatementTimeoutMs({ RELAYHALL_DB_STATEMENT_TIMEOUT_MS: '9999999' })).toBe(120_000);
    expect(mainStatementTimeoutMs({ RELAYHALL_DB_STATEMENT_TIMEOUT_MS: 'garbage' })).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(telemetryStatementTimeoutMs({ RELAYHALL_TELEMETRY_DB_STATEMENT_TIMEOUT_MS: '500' })).toBe(1_000);
    expect(telemetryPoolMax({ RELAYHALL_TELEMETRY_DB_POOL_MAX: '0' })).toBe(1);
    expect(telemetryPoolMax({ RELAYHALL_TELEMETRY_DB_POOL_MAX: '100' })).toBe(8);
  });

  test('records slow queries >=30s, statement timeouts, exhaustion, and in-flight age without leaking SQL', async () => {
    let now = 10_000;
    const warnings: string[] = [];
    setDatabaseHealthTestHooks({ now: () => now, log: (line) => warnings.push(line) });

    let mode: 'fast' | 'slow' | 'timeout' = 'fast';
    const fakePool = new FakePool(() => new FakeClient(async () => {
      if (mode === 'slow') now += SLOW_QUERY_THRESHOLD_MS + 250;
      if (mode === 'timeout') {
        now += 15_000;
        const err = new Error('canceling statement due to statement timeout') as Error & { code?: string };
        err.code = STATEMENT_TIMEOUT_SQLSTATE;
        throw err;
      }
      return { rows: [] };
    }));
    instrumentPool(fakePool as unknown as Pool, 'telemetry', { max: 4, statementTimeoutMs: 15_000 });

    fakePool.totalCount = 4;
    fakePool.idleCount = 0;
    fakePool.waitingCount = 2;
    await fakePool.query("SELECT 'secret-parameter' FROM session_events");

    mode = 'slow';
    await fakePool.query('SELECT * FROM session_events');

    mode = 'timeout';
    await expect(fakePool.query('SELECT * FROM telemetry_usage_rollups_daily')).rejects.toThrow(/statement timeout/);

    const snap = poolHealthSnapshot('telemetry')!;
    expect(snap.acquisitions).toBe(3);
    expect(snap.exhausted).toBe(3);
    expect(snap.peakWaiting).toBe(3);
    expect(snap.slowQueries).toBe(2);
    expect(snap.statementTimeouts).toBe(1);
    expect(snap.queryErrors).toBe(1);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('pool=telemetry');
    expect(warnings[0]).toContain('statement=SELECT');
    expect(warnings[0]).not.toContain('session_events');
    expect(warnings[0]).not.toContain('secret-parameter');

    const text = renderDatabaseHealthMetrics();
    expect(text).toContain('relayhall_db_slow_query_threshold_seconds 30');
    expect(text).toContain('relayhall_db_pool_max_connections{pool="telemetry"} 4');
    expect(text).toContain('relayhall_db_pool_exhausted_total{pool="telemetry"} 3');
    expect(text).toContain('relayhall_db_slow_queries_total{pool="telemetry"} 2');
    expect(text).toContain('relayhall_db_statement_timeouts_total{pool="telemetry"} 1');
  });

  test('records acquire timeout failures on connect()', async () => {
    const fakePool = new FakePool(() => new FakeClient(() => ({ rows: [] })));
    fakePool.connect = () => Promise.reject(new Error('timeout exceeded when trying to connect'));
    instrumentPool(fakePool as unknown as Pool, 'main', { max: 20, statementTimeoutMs: 30_000 });
    await expect(fakePool.connect()).rejects.toThrow(/timeout exceeded/);
    expect(poolHealthSnapshot('main')!.acquireTimeouts).toBe(1);
  });
});
