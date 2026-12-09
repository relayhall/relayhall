/**
 * Item 25 — Live PG16 proof of:
 *   1. Separate bounded small `telemetryReadPool` isolated from the main `pool`
 *      (saturating telemetryReadPool never blocks auth/health/board queries on main).
 *   2. Startup `statement_timeout` enforced on every read on both pools,
 *      cancelling runaway statements (`57014`) and incrementing Prometheus counters.
 */
import { Pool } from 'pg';
import { standaloneReportTestTarget } from './support/standaloneReportTestTarget';

const parsed = standaloneReportTestTarget(process.env.RELAYHALL_TEST_DB_URL, process.env.CI);
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: parsed.pathname.slice(1),
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_DB_STATEMENT_TIMEOUT_MS: '2000',
  RELAYHALL_TELEMETRY_DB_STATEMENT_TIMEOUT_MS: '1000',
  RELAYHALL_TELEMETRY_DB_POOL_MAX: '2',
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { pool, telemetryReadPool } = require('../db/connection') as { pool: Pool; telemetryReadPool: Pool };
const { poolHealthSnapshot, renderDatabaseHealthMetrics } = require('../db/poolMetrics');

jest.setTimeout(30000);

describe('Item 25 live PG16 statement timeout & telemetry pool isolation', () => {
  afterAll(async () => {
    await Promise.allSettled([telemetryReadPool.end(), pool.end()]);
  });

  test('both pools enforce server-side statement_timeout on every read and record 57014 metrics', async () => {
    const mainTimeout = await pool.query<{ statement_timeout: string }>('SHOW statement_timeout');
    const telemetryTimeout = await telemetryReadPool.query<{ statement_timeout: string }>('SHOW statement_timeout');
    expect(mainTimeout.rows[0].statement_timeout).toBe('2s');
    expect(telemetryTimeout.rows[0].statement_timeout).toBe('1s');

    await expect(telemetryReadPool.query('SELECT pg_sleep(3)')).rejects.toMatchObject({ code: '57014' });
    const snap = poolHealthSnapshot('telemetry');
    expect(snap.statementTimeouts).toBeGreaterThanOrEqual(1);
    expect(snap.slowQueries).toBeGreaterThanOrEqual(1);
    expect(renderDatabaseHealthMetrics()).toContain('relayhall_db_statement_timeouts_total{pool="telemetry"}');
  });

  test('saturating telemetryReadPool never blocks main pool health/auth/board queries', async () => {
    const held1 = await telemetryReadPool.connect();
    const held2 = await telemetryReadPool.connect();
    try {
      // Hold both connections in telemetryReadPool (max=2) so a 3rd telemetry read queues.
      const queuedTelemetry = telemetryReadPool.query('SELECT 1 AS ok');

      // Meanwhile, main pool answers immediately without waiting on telemetryReadPool.
      const t0 = Date.now();
      const healthRes = await pool.query<{ ok: number }>('SELECT 1 AS ok');
      const mainElapsedMs = Date.now() - t0;
      expect(healthRes.rows[0].ok).toBe(1);
      expect(mainElapsedMs).toBeLessThan(500);

      // Release held telemetry connections so the queued telemetry query succeeds.
      held1.release();
      held2.release();
      const telRes = await queuedTelemetry;
      expect(telRes.rows[0].ok).toBe(1);
      expect(poolHealthSnapshot('telemetry').exhausted).toBeGreaterThanOrEqual(1);
    } finally {
      try { held1.release(); } catch { /* already released */ }
      try { held2.release(); } catch { /* already released */ }
    }
  });
});
