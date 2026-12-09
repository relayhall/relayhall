import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  CliUsageError,
  buildPoolConfig,
  formatSafeFailure,
  parseArgs,
  runCli,
} = require('../../scripts/backfill-telemetry-rollups.cjs');

describe('backfill-telemetry-rollups.cjs CLI (E1114 / B1)', () => {
  test('parseArgs handles --status, --run, --enable, --disable, --chunk-days, and --help', () => {
    expect(parseArgs([])).toEqual({ action: 'status', chunkDays: 1, enableAfter: false });
    expect(parseArgs(['--status'])).toEqual({ action: 'status', chunkDays: 1, enableAfter: false });
    expect(parseArgs(['--enable'])).toEqual({ action: 'enable', chunkDays: 1, enableAfter: false });
    expect(parseArgs(['--disable'])).toEqual({ action: 'disable', chunkDays: 1, enableAfter: false });
    expect(parseArgs(['--run', '--chunk-days', '5', '--enable'])).toEqual({
      action: 'run',
      chunkDays: 5,
      enableAfter: true,
    });
    expect(parseArgs(['--enable', '--run', '--chunk-days=3'])).toEqual({
      action: 'run',
      chunkDays: 3,
      enableAfter: true,
    });
    expect(parseArgs(['--help'])).toEqual({ action: 'help', chunkDays: 1, enableAfter: false });

    expect(() => parseArgs(['--unknown'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--chunk-days', '0'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--chunk-days', '31'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--chunk-days', '1.5'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--chunk-days'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--status', '--run'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--enable', '--disable'])).toThrow(CliUsageError);
  });

  test('buildPoolConfig supports DATABASE_URL, DB_*, POSTGRES_* fallbacks, and refuses placeholders', () => {
    expect(buildPoolConfig({ DATABASE_URL: 'postgres://u:p@db.internal:5432/rh' })).toEqual({
      connectionString: 'postgres://u:p@db.internal:5432/rh',
    });

    expect(
      buildPoolConfig({
        DB_HOST: 'relayhall-db',
        DB_PORT: '5432',
        DB_NAME: 'relayhall',
        DB_USER: 'relayhall',
        DB_PASSWORD: 'real-password',
      }),
    ).toEqual({
      host: 'relayhall-db',
      port: 5432,
      database: 'relayhall',
      user: 'relayhall',
      password: 'real-password',
    });

    expect(
      buildPoolConfig({
        POSTGRES_DB: 'rh_pg',
        POSTGRES_USER: 'rh_u',
        POSTGRES_PASSWORD: 'pg-password',
      }),
    ).toEqual({
      host: 'localhost',
      port: 5432,
      database: 'rh_pg',
      user: 'rh_u',
      password: 'pg-password',
    });

    expect(() => buildPoolConfig({ DB_PASSWORD: 'CHANGE_ME_SECURE_PASSWORD' })).toThrow(CliUsageError);
    expect(() => buildPoolConfig({ DB_PORT: 'not-a-port' })).toThrow(CliUsageError);
  });

  test('formatSafeFailure never leaks error messages, details, stacks, or invokes getters', () => {
    const secret = 'postgres://user:SUPER_SECRET_PASSWORD_123@host/db';
    const pgErr = Object.assign(new Error(`connection failed for ${secret}`), {
      code: '28P01',
      detail: `Failing row contains (${secret})`,
    });
    const out = formatSafeFailure(pgErr);
    expect(out).toContain('[class=Error code=PG_AUTH_FAILED id=');
    expect(out).not.toContain(secret);
    expect(out).not.toContain('connection failed');

    let getterRan = false;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'code', {
      enumerable: true,
      get() {
        getterRan = true;
        return '28P01';
      },
    });
    const hostileOut = formatSafeFailure(hostile);
    expect(getterRan).toBe(false);
    expect(hostileOut).toContain('[class=UNKNOWN code=ERROR_UNCLASSIFIED id=');
  });

  test('runCli enforces --enable safety, --run chunking, and --disable', async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      log: (msg: string) => logs.push(msg),
      error: (msg: string) => errors.push(msg),
    };

    // --enable refused while pending
    const pendingState = { id: 1, mode: 'off', backfill_status: 'pending', backfill_watermark: null };
    const pendingDb = {
      query: jest.fn(async () => ({ rows: [pendingState] })),
    };
    const rcPending = await runCli(['--enable'], pendingDb, io);
    expect(rcPending).toBe(1);
    expect(errors[0]).toContain("Refusing --enable: backfill_status is 'pending'");

    // --run --chunk-days 1 --enable across 2 days
    let state = { id: 1, mode: 'off', backfill_status: 'pending', backfill_watermark: null as string | null };
    const queries: string[] = [];
    const runDb = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push(sql);
        if (sql.includes('MIN(observed_at)')) {
          return {
            rows: [{ min_ts: '2026-11-01T00:00:00.000Z', max_ts: '2026-11-02T12:00:00.000Z' }],
          };
        }
        if (sql.includes('SELECT id, mode, backfill_status')) {
          return { rows: [state] };
        }
        if (sql.includes("SET backfill_status = 'running'")) {
          state = { ...state, backfill_status: 'running' };
          return { rows: [] };
        }
        if (sql.includes('SET backfill_watermark = $1::timestamptz')) {
          state = { ...state, backfill_watermark: String(params?.[0] ?? '') };
          return { rows: [] };
        }
        if (sql.includes("SET backfill_status = 'complete'")) {
          state = {
            ...state,
            backfill_status: 'complete',
            mode: params?.[0] ? 'on' : state.mode,
          };
          return { rows: [] };
        }
        return { rows: [] };
      }),
    };
    const rcRun = await runCli(['--run', '--chunk-days', '1', '--enable'], runDb, io);
    expect(rcRun).toBe(0);
    const runOut = JSON.parse(logs[logs.length - 1]);
    expect(runOut.ok).toBe(true);
    expect(runOut.chunks).toBe(2);
    expect(runOut.state.backfill_status).toBe('complete');
    expect(runOut.state.mode).toBe('on');
    expect(queries.filter((q) => q.includes('recompute_telemetry_rollups'))).toHaveLength(2);
  });

  test('executes cleanly in simulated production container layout (no src/, no ts-node, no .env)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-rollup-container-sim-'));
    try {
      const scriptsDir = path.join(tmp, 'scripts');
      const nodeModulesDir = path.join(tmp, 'node_modules');
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.mkdirSync(nodeModulesDir, { recursive: true });

      const backendRoot = path.resolve(__dirname, '../..');
      fs.copyFileSync(
        path.join(backendRoot, 'scripts/backfill-telemetry-rollups.cjs'),
        path.join(scriptsDir, 'backfill-telemetry-rollups.cjs'),
      );
      fs.copyFileSync(
        path.join(backendRoot, 'package.json'),
        path.join(tmp, 'package.json'),
      );

      // Link ONLY production runtime modules used by the script (no ts-node, no typescript, no src/).
      for (const pkg of ['pg', 'pg-pool', 'pg-protocol', 'pg-types', 'pg-int8', 'pgpass', 'postgres-array', 'postgres-bytea', 'postgres-date', 'postgres-interval', 'split2', 'xtend', 'dotenv']) {
        const srcPkg = path.join(backendRoot, 'node_modules', pkg);
        if (fs.existsSync(srcPkg)) {
          fs.symlinkSync(srcPkg, path.join(nodeModulesDir, pkg), 'dir');
        }
      }

      const helpRun = spawnSync(process.execPath, ['scripts/backfill-telemetry-rollups.cjs', '--help'], {
        cwd: tmp,
        encoding: 'utf8',
        env: { PATH: process.env.PATH || '' },
      });
      expect(helpRun.status).toBe(0);
      expect(helpRun.stdout).toContain('node scripts/backfill-telemetry-rollups.cjs --status');
      expect(helpRun.stderr).toBe('');

      const secret = 'SUPER_SECRET_DO_NOT_LEAK_XYZ';
      const failRun = spawnSync(process.execPath, ['scripts/backfill-telemetry-rollups.cjs', '--status'], {
        cwd: tmp,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH || '',
          DB_HOST: '127.0.0.1',
          DB_PORT: '59997',
          DB_NAME: 'relayhall',
          DB_USER: 'relayhall',
          DB_PASSWORD: secret,
        },
      });
      expect(failRun.status).toBe(1);
      expect(failRun.stderr).toContain('[backfill-telemetry-rollups] failed');
      expect(failRun.stderr).not.toContain('MODULE_NOT_FOUND');
      expect(failRun.stderr).not.toContain(secret);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parseArgs and runCli support --session-days --status and --run with C1 backfill guard', async () => {
    expect(parseArgs(['--session-days'])).toEqual({ action: 'status', chunkDays: 1, enableAfter: false, sessionDays: true });
    expect(parseArgs(['--session-days', '--status'])).toEqual({ action: 'status', chunkDays: 1, enableAfter: false, sessionDays: true });
    expect(parseArgs(['--session-days', '--run'])).toEqual({ action: 'run', chunkDays: 1, enableAfter: false, sessionDays: true });
    expect(() => parseArgs(['--session-days', '--enable'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--session-days', '--disable'])).toThrow(CliUsageError);
    expect(() => parseArgs(['--session-days', '--chunk-days', '2'])).toThrow(CliUsageError);

    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      log: (msg: string) => logs.push(msg),
      error: (msg: string) => errors.push(msg),
    };

    const pendingDb = {
      query: jest.fn(async () => ({ rows: [{ id: 1, mode: 'off', backfill_status: 'pending', backfill_watermark: null }] })),
    };
    expect(await runCli(['--session-days', '--run'], pendingDb, io)).toBe(1);
    expect(errors[0]).toContain("Refusing --session-days --run: backfill_status is 'pending'");

    const queries: string[] = [];
    const readyDb = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('FROM telemetry_rollup_state')) {
          return { rows: [{ id: 1, mode: 'on', backfill_status: 'complete', backfill_watermark: '2026-12-01T00:00:00Z' }] };
        }
        if (sql.includes('FROM telemetry_session_days_state')) {
          return { rows: [{ id: 1, recorded_from: '2026-09-03', frozen_through: '2026-12-01', consecutive_failures: 0 }] };
        }
        if (sql.includes('AS day_rows')) {
          return { rows: [{ day_rows: 14, gap_rows: 0 }] };
        }
        return { rows: [] };
      }),
    };
    expect(await runCli(['--session-days', '--status'], readyDb, io)).toBe(0);
    const statusOut = JSON.parse(logs[logs.length - 1]);
    expect(statusOut.sessionDays.dayRows).toBe(14);
    expect(statusOut.sessionDays.rollupBackfillStatus).toBe('complete');

    expect(await runCli(['--session-days', '--run'], readyDb, io)).toBe(0);
    expect(queries.some((q) => q.includes('INSERT INTO telemetry_session_days'))).toBe(true);
    expect(queries.some((q) => q.includes('UPDATE telemetry_session_days_state'))).toBe(true);
  });
});
