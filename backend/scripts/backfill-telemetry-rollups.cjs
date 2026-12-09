#!/usr/bin/env node
'use strict';
/**
 * Chunked idempotent backfill and mode control for Telemetry Rollup v1.1 (E1114).
 *
 * Pure CommonJS (runs directly inside the production relayhall-backend container
 * under `node` with `--omit=dev`, without `ts-node` or `backend/src`).
 *
 * Usage:
 *   node scripts/backfill-telemetry-rollups.cjs --status
 *   node scripts/backfill-telemetry-rollups.cjs --run [--chunk-days 1] [--enable]
 *   node scripts/backfill-telemetry-rollups.cjs --enable
 *   node scripts/backfill-telemetry-rollups.cjs --disable
 *
 * Safety invariants:
 * - Upgrades with existing session_events envelope rows start with mode='off'
 *   and backfill_status='pending'.
 * - `--enable` refuses while backfill_status is 'pending' or 'running' unless
 *   backfill completes cleanly (or status is 'not_needed' / 'complete').
 * - Rebuilds invoke recompute_telemetry_rollups(from, to), which NEVER wipes
 *   or shrinks telemetry_usage_rollups_daily.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const ENV_EXAMPLE_POSTGRES_PASSWORD = 'CHANGE_ME_SECURE_PASSWORD';

const SAFE_ERROR_CLASSES = Object.freeze({
  Error: 'Error',
  TypeError: 'TypeError',
  RangeError: 'RangeError',
  AggregateError: 'AggregateError',
  DatabaseError: 'DatabaseError',
  CliUsageError: 'CliUsageError',
});

const SAFE_ERROR_CODES = Object.freeze({
  ECONNREFUSED: 'ECONNREFUSED',
  ECONNRESET: 'ECONNRESET',
  ENOTFOUND: 'ENOTFOUND',
  ETIMEDOUT: 'ETIMEDOUT',
  EPIPE: 'EPIPE',
  '28P01': 'PG_AUTH_FAILED',
  '28000': 'PG_AUTH_INVALID',
  '3D000': 'PG_INVALID_CATALOG',
  '42P01': 'PG_UNDEFINED_TABLE',
  '42883': 'PG_UNDEFINED_FUNCTION',
  '57P01': 'PG_ADMIN_SHUTDOWN',
  '57014': 'PG_QUERY_CANCELED',
  '53300': 'PG_TOO_MANY_CONNECTIONS',
  '23505': 'PG_UNIQUE_VIOLATION',
  '23514': 'PG_CHECK_VIOLATION',
});

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function ownDataString(obj, key) {
  if (!obj || typeof obj !== 'object') return null;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !('value' in desc)) return null;
  return typeof desc.value === 'string' ? desc.value : null;
}

/**
 * Secret-safe failure formatter: never serializes caught message, detail, stack,
 * or connection strings, and never invokes own-property getters.
 */
function formatSafeFailure(caught) {
  let errorClass = 'UNKNOWN';
  let code = 'ERROR_UNCLASSIFIED';
  const id = crypto.randomUUID();
  try {
    const rawCode = ownDataString(caught, 'code');
    if (rawCode && Object.prototype.hasOwnProperty.call(SAFE_ERROR_CODES, rawCode)) {
      code = SAFE_ERROR_CODES[rawCode];
    }
    const rawName = ownDataString(caught, 'name');
    if (rawName && Object.prototype.hasOwnProperty.call(SAFE_ERROR_CLASSES, rawName)) {
      errorClass = SAFE_ERROR_CLASSES[rawName];
    } else if (caught instanceof Error) {
      const ctorName = ownDataString(caught.constructor, 'name');
      if (ctorName && Object.prototype.hasOwnProperty.call(SAFE_ERROR_CLASSES, ctorName)) {
        errorClass = SAFE_ERROR_CLASSES[ctorName];
      } else {
        errorClass = 'Error';
      }
    }
  } catch {
    errorClass = 'UNKNOWN';
    code = 'INSPECTION_REFUSED';
  }
  return `[backfill-telemetry-rollups] failed [class=${errorClass} code=${code} id=${id}]`;
}

function loadOptionalEnv() {
  let dotenv;
  try {
    dotenv = require('dotenv');
  } catch (err) {
    const code = ownDataString(err, 'code');
    if (code === 'MODULE_NOT_FOUND') return;
    throw err;
  }
  // Never fail when .env is absent (e.g. inside the production container).
  dotenv.config();
  const repoRootEnv = path.resolve(__dirname, '../../.env');
  if (fs.existsSync(repoRootEnv)) {
    dotenv.config({ path: repoRootEnv });
  }
}

function buildPoolConfig(env = process.env) {
  const databaseUrl = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (databaseUrl !== '') {
    return { connectionString: databaseUrl };
  }

  const password = env.DB_PASSWORD ?? env.POSTGRES_PASSWORD ?? 'dev_password_change_me';
  if (password === ENV_EXAMPLE_POSTGRES_PASSWORD) {
    throw new CliUsageError(
      'Refusing placeholder POSTGRES_PASSWORD/DB_PASSWORD from .env.example',
    );
  }

  const rawPort = env.DB_PORT || '5432';
  if (!/^\d+$/.test(String(rawPort).trim())) {
    throw new CliUsageError('Invalid DB_PORT: must be an integer between 1 and 65535');
  }
  const port = Number.parseInt(String(rawPort).trim(), 10);
  if (port < 1 || port > 65535) {
    throw new CliUsageError('Invalid DB_PORT: must be an integer between 1 and 65535');
  }

  return {
    host: env.DB_HOST || 'localhost',
    port,
    database: env.DB_NAME || env.POSTGRES_DB || 'relayhall_dev',
    user: env.DB_USER || env.POSTGRES_USER || 'relayhall_dev',
    password,
  };
}

function printUsage() {
  console.log(
    [
      'Usage:',
      '  node scripts/backfill-telemetry-rollups.cjs --status',
      '  node scripts/backfill-telemetry-rollups.cjs --run [--chunk-days 1] [--enable]',
      '  node scripts/backfill-telemetry-rollups.cjs --enable',
      '  node scripts/backfill-telemetry-rollups.cjs --disable',
      '  node scripts/backfill-telemetry-rollups.cjs --session-days --status',
      '  node scripts/backfill-telemetry-rollups.cjs --session-days --run',
    ].join('\n'),
  );
}

function parseChunkDays(rawVal) {
  if (typeof rawVal !== 'string' || !/^\d+$/.test(rawVal.trim())) {
    throw new CliUsageError('--chunk-days must be an integer between 1 and 30');
  }
  const next = Number.parseInt(rawVal.trim(), 10);
  if (!Number.isInteger(next) || next < 1 || next > 30) {
    throw new CliUsageError('--chunk-days must be an integer between 1 and 30');
  }
  return next;
}

function parseArgs(argv) {
  let sawStatus = false;
  let sawRun = false;
  let sawEnable = false;
  let sawDisable = false;
  let sawSessionDays = false;
  let sawChunkDays = false;
  let help = false;
  let chunkDays = 1;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      help = true;
    } else if (a === '--session-days') {
      sawSessionDays = true;
    } else if (a === '--status') {
      sawStatus = true;
    } else if (a === '--run') {
      sawRun = true;
    } else if (a === '--enable') {
      sawEnable = true;
    } else if (a === '--disable') {
      sawDisable = true;
    } else if (a === '--chunk-days') {
      if (i + 1 >= argv.length) {
        throw new CliUsageError('--chunk-days must be an integer between 1 and 30');
      }
      chunkDays = parseChunkDays(argv[i + 1]);
      sawChunkDays = true;
      i += 1;
    } else if (a.startsWith('--chunk-days=')) {
      chunkDays = parseChunkDays(a.slice('--chunk-days='.length));
      sawChunkDays = true;
    } else {
      throw new CliUsageError(`Unknown flag: ${a}`);
    }
  }

  if (help) {
    return sawSessionDays
      ? { action: 'help', chunkDays, enableAfter: false, sessionDays: true }
      : { action: 'help', chunkDays, enableAfter: false };
  }

  if (sawRun && (sawStatus || sawDisable)) {
    throw new CliUsageError('--run cannot be combined with --status or --disable');
  }
  if (sawStatus && (sawEnable || sawDisable)) {
    throw new CliUsageError('--status cannot be combined with --enable or --disable');
  }
  if (sawDisable && sawEnable) {
    throw new CliUsageError('--disable cannot be combined with --enable');
  }

  if (sawSessionDays && (sawEnable || sawDisable || sawChunkDays)) {
    throw new CliUsageError('--session-days supports only --status or --run');
  }

  let action = 'status';
  let enableAfter = false;
  if (sawRun) {
    action = 'run';
    enableAfter = sawEnable;
  } else if (sawEnable) {
    action = 'enable';
  } else if (sawDisable) {
    action = 'disable';
  }

  if (sawSessionDays) {
    return { action, chunkDays, enableAfter, sessionDays: true };
  }
  return { action, chunkDays, enableAfter };
}

function resolveRetentionDays(env = process.env) {
  const raw = env.RELAYHALL_TELEMETRY_RETENTION_DAYS;
  if (raw === undefined || String(raw).trim() === '') return 90;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError('RELAYHALL_TELEMETRY_RETENTION_DAYS must be an integer between 1 and 3650');
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
    throw new CliUsageError('RELAYHALL_TELEMETRY_RETENTION_DAYS must be an integer between 1 and 3650');
  }
  return parsed;
}

async function readSessionDaysStatus(queryable) {
  const stateRes = await queryable.query(
    `SELECT id,
            recorded_from::text AS recorded_from,
            frozen_through::text AS frozen_through,
            consecutive_failures,
            last_success_at,
            last_failure_at
       FROM telemetry_session_days_state
      WHERE id = 1`,
  );
  const countRes = await queryable.query(
    `SELECT (SELECT COUNT(*)::int FROM telemetry_session_days) AS day_rows,
            (SELECT COUNT(*)::int FROM telemetry_session_day_gaps) AS gap_rows`,
  );
  const rollupState = await readState(queryable);
  return {
    state: stateRes.rows[0] ?? null,
    dayRows: Number(countRes.rows[0]?.day_rows ?? 0),
    gapRows: Number(countRes.rows[0]?.gap_rows ?? 0),
    rollupBackfillStatus: rollupState?.backfill_status ?? null,
  };
}

async function runSessionDaysFreeze(queryable, io = console, now = new Date()) {
  const rollupState = await readState(queryable);
  const status = rollupState?.backfill_status ?? null;
  if (status !== 'complete' && status !== 'not_needed') {
    io.error(
      `Refusing --session-days --run: backfill_status is '${status ?? 'missing'}'. Run --run first.`,
    );
    return 1;
  }
  const retentionDays = resolveRetentionDays(process.env);
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);

  const runInConn = async (conn, hasTransaction) => {
    if (hasTransaction) {
      await conn.query('BEGIN');
      await conn.query("SET LOCAL statement_timeout = '30s'");
    }
    try {
      await conn.query(
        `INSERT INTO telemetry_session_days (usage_day, account_id, connector_id, source_product, sessions)
         SELECT (b.bucket_hour AT TIME ZONE 'UTC')::date, b.account_id, b.connector_id, b.source_product,
                COUNT(DISTINCT b.session_ref)
           FROM telemetry_session_account_hourly_buckets b
          WHERE b.bucket_hour < $1
          GROUP BY 1, 2, 3, 4
         ON CONFLICT (usage_day, account_id, connector_id, source_product)
         DO UPDATE SET sessions = EXCLUDED.sessions, updated_at = NOW()
          WHERE EXCLUDED.sessions > telemetry_session_days.sessions`,
        [todayStart],
      );
      await conn.query(
        `UPDATE telemetry_session_days_state
            SET recorded_from        = COALESCE(recorded_from, ($2::timestamptz AT TIME ZONE 'UTC')::date + 1),
                frozen_through       = ($1::timestamptz AT TIME ZONE 'UTC')::date - 1,
                consecutive_failures = 0,
                last_success_at      = NOW()
          WHERE id = 1`,
        [todayStart, cutoff],
      );
      if (hasTransaction) await conn.query('COMMIT');
    } catch (err) {
      if (hasTransaction) await conn.query('ROLLBACK').catch(() => {});
      throw err;
    }
  };

  if (typeof queryable.connect === 'function') {
    const client = await queryable.connect();
    try {
      await runInConn(client, true);
    } finally {
      client.release();
    }
  } else {
    await runInConn(queryable, false);
  }

  io.log(JSON.stringify({ ok: true, sessionDays: await readSessionDaysStatus(queryable) }, null, 2));
  return 0;
}

async function readState(queryable) {
  const res = await queryable.query(
    'SELECT id, mode, backfill_status, backfill_watermark, updated_at FROM telemetry_rollup_state WHERE id = 1',
  );
  return res.rows[0] ?? null;
}

async function runBackfill(queryable, chunkDays, enableAfter, io = console) {
  const rangeRes = await queryable.query(
    `SELECT MIN(observed_at) AS min_ts, MAX(observed_at) AS max_ts
       FROM session_events
      WHERE schema_version IS NOT NULL`,
  );
  const minTsRaw = rangeRes.rows[0]?.min_ts;
  const maxTsRaw = rangeRes.rows[0]?.max_ts;
  if (!minTsRaw || !maxTsRaw) {
    await queryable.query(
      `UPDATE telemetry_rollup_state
          SET backfill_status = 'not_needed',
              backfill_watermark = NOW(),
              mode = CASE WHEN $1 THEN 'on' ELSE mode END,
              updated_at = NOW()
        WHERE id = 1`,
      [enableAfter],
    );
    io.log(JSON.stringify({ ok: true, message: 'No envelope rows to backfill', state: await readState(queryable) }, null, 2));
    return 0;
  }

  const state = await readState(queryable);
  const minMs = new Date(minTsRaw).getTime();
  const maxMs = new Date(maxTsRaw).getTime();
  const startMs = state?.backfill_watermark && state.backfill_status !== 'complete'
    ? Math.max(minMs, new Date(state.backfill_watermark).getTime())
    : minMs;

  await queryable.query(
    `UPDATE telemetry_rollup_state SET backfill_status = 'running', updated_at = NOW() WHERE id = 1`,
  );

  const chunkMs = chunkDays * 86_400_000;
  let cursor = startMs;
  let chunks = 0;
  while (cursor <= maxMs) {
    const chunkEnd = Math.min(cursor + chunkMs, maxMs);
    await queryable.query(
      'SELECT recompute_telemetry_rollups($1::timestamptz, $2::timestamptz)',
      [new Date(cursor).toISOString(), new Date(chunkEnd).toISOString()],
    );
    chunks += 1;
    await queryable.query(
      `UPDATE telemetry_rollup_state
          SET backfill_watermark = $1::timestamptz,
              updated_at = NOW()
        WHERE id = 1`,
      [new Date(chunkEnd).toISOString()],
    );
    cursor = chunkEnd + 1;
  }

  await queryable.query(
    `UPDATE telemetry_rollup_state
        SET backfill_status = 'complete',
            mode = CASE WHEN $1 THEN 'on' ELSE mode END,
            updated_at = NOW()
      WHERE id = 1`,
    [enableAfter],
  );
  io.log(JSON.stringify({ ok: true, chunks, state: await readState(queryable) }, null, 2));
  return 0;
}

async function runCli(argv, queryable, io = console) {
  const args = parseArgs(argv);
  if (args.action === 'help') {
    if (io === console) printUsage();
    else io.log('Usage: node scripts/backfill-telemetry-rollups.cjs [--status|--run|--enable|--disable|--session-days]');
    return 0;
  }
  if (args.sessionDays) {
    if (args.action === 'status') {
      io.log(JSON.stringify({ ok: true, sessionDays: await readSessionDaysStatus(queryable) }, null, 2));
      return 0;
    }
    return runSessionDaysFreeze(queryable, io);
  }
  if (args.action === 'status') {
    io.log(JSON.stringify({ ok: true, state: await readState(queryable) }, null, 2));
    return 0;
  }
  if (args.action === 'disable') {
    await queryable.query(
      `UPDATE telemetry_rollup_state SET mode = 'off', updated_at = NOW() WHERE id = 1`,
    );
    io.log(JSON.stringify({ ok: true, state: await readState(queryable) }, null, 2));
    return 0;
  }
  if (args.action === 'enable') {
    const current = await readState(queryable);
    if (!current || (current.backfill_status !== 'complete' && current.backfill_status !== 'not_needed')) {
      io.error(
        `Refusing --enable: backfill_status is '${current?.backfill_status ?? 'missing'}'. Run --run first.`,
      );
      return 1;
    }
    await queryable.query(
      `UPDATE telemetry_rollup_state SET mode = 'on', updated_at = NOW() WHERE id = 1`,
    );
    io.log(JSON.stringify({ ok: true, state: await readState(queryable) }, null, 2));
    return 0;
  }
  return runBackfill(queryable, args.chunkDays, args.enableAfter, io);
}

async function main() {
  loadOptionalEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.action === 'help') {
    printUsage();
    return;
  }
  const pool = new Pool(buildPoolConfig(process.env));
  try {
    const exitCode = await runCli(process.argv.slice(2), pool, console);
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    if (err instanceof CliUsageError) {
      console.error(`[backfill-telemetry-rollups] ${err.message}`);
    } else {
      console.error(formatSafeFailure(err));
    }
    process.exitCode = 1;
  });
}

module.exports = {
  CliUsageError,
  buildPoolConfig,
  formatSafeFailure,
  loadOptionalEnv,
  parseArgs,
  readSessionDaysStatus,
  readState,
  resolveRetentionDays,
  runBackfill,
  runCli,
  runSessionDaysFreeze,
};
