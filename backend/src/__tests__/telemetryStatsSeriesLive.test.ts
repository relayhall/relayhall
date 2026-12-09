/**
 * E1202 S1 — Interactive Stats Series, Session-Days Freeze, C1/C2 Retention Isolation,
 * and Authorization Scope Live PG16 Verification Suite.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and refuses to skip when unset.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express from 'express';
import http from 'http';
import { Pool } from 'pg';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is not set. Run against a disposable migrated PG16 database.',
  );
}
const parsedUrl = new URL(TEST_DB_URL);
const DB_NAME = parsedUrl.pathname.replace(/^\//, '');
if (['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'].includes(DB_NAME)) {
  throw new Error(`Refusing destructive live test on deployment database ${DB_NAME}`);
}

process.env.DB_HOST = parsedUrl.hostname;
process.env.DB_PORT = parsedUrl.port || '5432';
process.env.DB_NAME = DB_NAME;
process.env.DB_USER = decodeURIComponent(parsedUrl.username);
process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password);
process.env.NODE_ENV = 'test';

/* eslint-disable @typescript-eslint/no-var-requires */
import type { TelemetryReadScope } from '../services/TelemetryReadScope';
import type { AuthRequest } from '../middleware/auth';
import type { TelemetryProjectionService as TelemetryProjectionServiceType } from '../services/TelemetryProjectionService';
import { replayInRolledBackTransaction } from './support/migrationReplay';
import { statsScopeFromOwn } from '../services/StatsAudience';
import { requiredScopeFor } from '../utils/scopeMap';

const { pool: defaultPool } = require('../db/connection');
const {
  TelemetryProjectionService,
  resetTelemetryRollupModeCache,
  resetTelemetrySeriesCache,
} = require('../services/TelemetryProjectionService');
const { TelemetryRetentionService } = require('../services/TelemetryRetentionService');
const telemetryRouter = require('../routes/telemetry').default;

jest.setTimeout(120_000);

const ACCT_A = '10000000-0000-4000-8000-0000000001a1';
const ACCT_B = '10000000-0000-4000-8000-0000000001b2';
const CONN_A = '20000000-0000-4000-8000-0000000001a1';
const CONN_B = '20000000-0000-4000-8000-0000000001b2';

const SCOPE_A: TelemetryReadScope = { kind: 'account', accountId: ACCT_A };
const SCOPE_B: TelemetryReadScope = { kind: 'account', accountId: ACCT_B };
const SCOPE_ROOT: TelemetryReadScope = { kind: 'root' };

async function insertEnvelope(
  pool: Pool,
  opts: {
    observedAt: string;
    accountId: string;
    connectorId: string;
    sourceProduct: string;
    sessionRef: string | null;
    eventKind?: string;
    adapter?: string;
    provider?: string | null;
    resolved?: string | null;
    input?: number;
    output?: number;
    cachedRead?: number;
    cachedWrite?: number;
    costAmount?: string | number | null;
    costCurrency?: string | null;
    costBasis?: string | null;
  },
): Promise<string> {
  const eventId = crypto.randomUUID();
  const payload: Record<string, unknown> = {
    source: {
      adapter: opts.adapter ?? 'otlp.claude-code',
      adapter_version: '1.0.0',
      mechanism: 'push',
      support_level: 'tested',
      last_verified: '2026-11-27',
    },
    ...(opts.provider || opts.resolved
      ? {
          model: {
            ...(opts.provider ? { provider: opts.provider } : {}),
            ...(opts.resolved ? { resolved: opts.resolved } : {}),
          },
        }
      : {}),
    usage: {
      ...(opts.input !== undefined ? { input_tokens: opts.input } : {}),
      ...(opts.output !== undefined ? { output_tokens: opts.output } : {}),
      ...(opts.cachedRead !== undefined ? { cached_read_tokens: opts.cachedRead } : {}),
      ...(opts.cachedWrite !== undefined ? { cached_write_tokens: opts.cachedWrite } : {}),
      ...(opts.costAmount !== undefined && opts.costAmount !== null
        ? {
            cost: {
              amount: opts.costAmount,
              ...(opts.costCurrency ? { currency: opts.costCurrency } : {}),
              ...(opts.costBasis ? { basis: opts.costBasis } : {}),
            },
          }
        : {}),
    },
  };
  const payloadText = JSON.stringify(payload);
  const payloadHash = crypto.createHash('sha256').update(payloadText).digest('hex');
  await pool.query(
    `INSERT INTO session_events (
       event_id, idempotency_key, schema_version, policy_tier,
       source, source_instance, stream_generation, payload_hash, redaction_policy_version,
       account_id, connector_id, source_product, session_ref,
       event_kind, observed_at, source_occurred_at, source_event_id, payload
     ) VALUES (
       $1::uuid, $2, 'rh.ai.telemetry/1.1', 0,
       $5, 'inst-1', 'gen-1', $10, 'tier0-v1',
       $3, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz, $1::text, $9::jsonb
     )`,
    [
      eventId,
      `${opts.connectorId}:${eventId}`,
      opts.accountId,
      opts.connectorId,
      opts.sourceProduct,
      opts.sessionRef,
      opts.eventKind ?? 'model_call',
      opts.observedAt,
      payloadText,
      payloadHash,
    ],
  );
  return eventId;
}

describe('E1202 S1 Telemetry Stats Series & Retention Freeze Live PG16 Verification', () => {
  let pool: Pool;
  let service: TelemetryProjectionServiceType;
  const savedEnvMode = process.env.RELAYHALL_TELEMETRY_ROLLUPS;
  const savedFreezeMax = process.env.RELAYHALL_TELEMETRY_SESSION_FREEZE_MAX_FAILURES;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL, max: 6 });
    service = new TelemetryProjectionService(pool);
    await seedPrincipals();
    await resetFixtures();
  });

  afterAll(async () => {
    if (savedEnvMode === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedEnvMode;
    if (savedFreezeMax === undefined) delete process.env.RELAYHALL_TELEMETRY_SESSION_FREEZE_MAX_FAILURES;
    else process.env.RELAYHALL_TELEMETRY_SESSION_FREEZE_MAX_FAILURES = savedFreezeMax;
    resetTelemetryRollupModeCache();
    resetTelemetrySeriesCache();
    await resetFixtures();
    await pool.query(
      `UPDATE telemetry_rollup_state
          SET mode = 'on', backfill_status = 'not_needed', backfill_watermark = NULL, updated_at = NOW()
        WHERE id = 1`,
    );
    await pool.end();
    await defaultPool.end().catch(() => {});
  });

  async function seedPrincipals() {
    for (const [id, kind, handle, display, parent] of [
      [ACCT_A, 'human', 'e1202_acct_a', 'E1202 Account A', null],
      [ACCT_B, 'human', 'e1202_acct_b', 'E1202 Account B', null],
      [CONN_A, 'service', 'e1202_conn_a', 'E1202 Connector A', ACCT_A],
      [CONN_B, 'service', 'e1202_conn_b', 'E1202 Connector B', ACCT_B],
    ] as const) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, parent_principal_id, status)
         VALUES ($1::uuid, $2, $3, $4, $5::uuid, 'active')
         ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`,
        [id, kind, handle, display, parent],
      );
    }
  }

  async function resetFixtures() {
    await pool.query(
      `TRUNCATE session_events,
                telemetry_session_account_hourly_buckets,
                telemetry_usage_rollups_hourly,
                telemetry_usage_rollups_daily,
                telemetry_model_session_hourly,
                telemetry_session_days,
                telemetry_session_day_gaps
       CASCADE`,
    );
    await pool.query(
      `UPDATE telemetry_session_days_state
          SET recorded_from = NULL, frozen_through = NULL, consecutive_failures = 0,
              last_success_at = NULL, last_failure_at = NULL
        WHERE id = 1`,
    );
    await pool.query(
      `UPDATE telemetry_rollup_state
          SET mode = 'on', backfill_status = 'complete', backfill_watermark = NOW(), updated_at = NOW()
        WHERE id = 1`,
    );
    resetTelemetryRollupModeCache();
    resetTelemetrySeriesCache();
  }

  test('migration 224 replays idempotently in a rolled-back transaction', async () => {
    const sql = fs.readFileSync(
      path.resolve(__dirname, '../migrations/224_telemetry_stats_series.sql'),
      'utf8',
    );
    const tables = await replayInRolledBackTransaction(pool, '224_telemetry_stats_series.sql', async (client) => {
      await client.query(sql);
      const res = await client.query(
        `SELECT tablename FROM pg_tables
          WHERE schemaname = 'public'
            AND tablename IN ('telemetry_session_days', 'telemetry_session_day_gaps', 'telemetry_session_days_state')`,
      );
      await client.query('ROLLBACK');
      return res.rows.map((r: { tablename: string }) => r.tablename).sort();
    });
    expect(tables).toEqual([
      'telemetry_session_day_gaps',
      'telemetry_session_days',
      'telemetry_session_days_state',
    ]);
  });

  test('series() computes all 6 ranges, ISO UTC weeks, 24h sum parity, unknown convention sub-band, and unstated + top-8 folding', async () => {
    await resetFixtures();
    const now = new Date('2026-12-02T14:25:00.000Z');

    // Insert 12 distinct harnesses (0..11) + unknown convention tokens + cost pairs into ACCT_A
    for (let i = 0; i < 12; i += 1) {
      const count = 12 - i;
      for (let j = 0; j < count; j += 1) {
        await insertEnvelope(pool, {
          observedAt: '2026-12-02T14:10:00.000Z',
          accountId: ACCT_A,
          connectorId: CONN_A,
          sourceProduct: `harness-${String(i).padStart(2, '0')}`,
          sessionRef: `sess-${i}-${j}`,
          adapter: i === 11 ? 'custom.unknown' : 'otlp.claude-code',
          provider: i === 0 ? null : i % 2 === 0 ? 'anthropic' : 'openai',
          resolved: i === 0 ? null : `model-${String(i).padStart(2, '0')}`,
          input: 100,
          output: 50,
          cachedRead: i === 11 ? 0 : 25,
          costAmount: i < 11 ? '0.5' : null,
          costCurrency: i < 11 ? `C${String(i).padStart(2, '0')}` : null,
          costBasis: i < 11 ? 'reported' : null,
        });
      }
    }

    // 24h range: 24 hourly buckets, last bucket partial, top 8 + other (no unstated harnesses)
    const r24 = await service.series(statsScopeFromOwn(SCOPE_A), { range: '24h', by: 'harness', now });
    expect(r24.grain).toBe('hour');
    expect(r24.buckets).toHaveLength(24);
    expect(r24.series).toHaveLength(9); // top 8 + other
    expect(r24.series.filter((s: any) => s.folded)).toHaveLength(1);
    expect(r24.series[0].points[23].partial).toBe(true);
    expect(r24.series[0].points[22].partial).toBe(false);

    // 24h additive sum == telemetry_usage_rollups_hourly sum for the exact window
    const hourlyRes = await pool.query(
      `SELECT SUM(events)::bigint AS events, SUM(all_tokens)::numeric AS all_tokens
         FROM telemetry_usage_rollups_hourly
        WHERE account_id = $1 AND bucket_hour >= $2 AND bucket_hour < $3`,
      [ACCT_A, r24.from, r24.to],
    );
    const totalEvents = r24.series.reduce((sum: number, s: any) =>
      sum + s.points.reduce((ps: number, p: any) => ps + p.events, 0), 0);
    const totalAllTokens = r24.series.reduce((sum: number, s: any) =>
      sum + s.points.reduce((ps: number, p: any) => ps + p.allTokens, 0), 0);
    expect(totalEvents).toBe(Number(hourlyRes.rows[0].events));
    expect(totalAllTokens).toBe(Number(hourlyRes.rows[0].all_tokens));

    // Unknown convention sub-band never exceeds allTokens
    for (const s of r24.series) {
      for (const p of s.points) {
        expect(p.allTokensUnknownConvention).toBeLessThanOrEqual(p.allTokens);
      }
    }

    // Cost top-9 + costSeriesOmitted = 2 (11 pairs total)
    expect(r24.cost).toHaveLength(9);
    expect(r24.costSeriesOmitted).toBe(2);

    // Provider dimension keeps NULL as unstated (never folded into other), sessions unit=null
    const rProv = await service.series(statsScopeFromOwn(SCOPE_A), { range: '24h', by: 'provider', now });
    const unstated = rProv.series.find((s: any) => s.unstated);
    expect(unstated).toBeDefined();
    expect(unstated!.key).toBeNull();
    expect(unstated!.folded).toBe(false);
    expect(rProv.sessions).toEqual({
      unit: null,
      definition: 'Not split by model',
      recordedFrom: null,
      series: [],
    });

    // 7d (28 x 6h), 30d (30d), 90d (90d), 365d (53 ISO Monday UTC weeks)
    expect((await service.series(statsScopeFromOwn(SCOPE_A), { range: '7d', by: 'harness', now })).buckets).toHaveLength(28);
    expect((await service.series(statsScopeFromOwn(SCOPE_A), { range: '30d', by: 'harness', now })).buckets).toHaveLength(30);
    expect((await service.series(statsScopeFromOwn(SCOPE_A), { range: '90d', by: 'harness', now })).buckets).toHaveLength(90);
    const r365 = await service.series(statsScopeFromOwn(SCOPE_A), { range: '365d', by: 'harness', now });
    expect(r365.grain).toBe('week');
    expect(r365.buckets).toHaveLength(53);
    expect(r365.buckets[52]).toBe('2026-11-30'); // Monday of 2026-12-02

    // Retention guard fallback: with retentionDays=5, 7d falls back to daily + session-days
    const r7Fallback = await service.series(statsScopeFromOwn(SCOPE_A), { range: '7d', by: 'harness', now, retentionDays: 5 });
    expect(r7Fallback.grain).toBe('day');
    expect(r7Fallback.buckets).toHaveLength(7);
    expect(r7Fallback.sessions.unit).toBe('session-days');
  });

  test('C1 skip when backfill_status=pending, freeze + GREATEST(frozen,live), C2 forced expiry + D4b counter/gap failure isolation', async () => {
    await resetFixtures();
    const now = new Date('2026-12-02T12:00:00.000Z');
    // Insert a closed-day event (yesterday 2026-12-01) and an expired old event (2026-08-01)
    await insertEnvelope(pool, {
      observedAt: '2026-12-01T15:00:00.000Z',
      accountId: ACCT_A,
      connectorId: CONN_A,
      sourceProduct: 'claude-code',
      sessionRef: 's-yday-1',
    });
    await insertEnvelope(pool, {
      observedAt: '2026-08-01T15:00:00.000Z',
      accountId: ACCT_A,
      connectorId: CONN_A,
      sourceProduct: 'claude-code',
      sessionRef: 's-old-1',
    });

    // C1: backfill_status = pending -> step 0 skipped, recorded_from stays NULL, old event STILL deleted
    await pool.query(`UPDATE telemetry_rollup_state SET backfill_status = 'pending' WHERE id = 1`);
    const retention = new TelemetryRetentionService(pool);
    const c1Out = await retention.sweep(now);
    expect(c1Out.sessionFreeze.status).toBe('skipped_backfill_pending');
    expect(c1Out.receipts).toHaveLength(7);
    const stateAfterC1 = (await pool.query('SELECT recorded_from, frozen_through FROM telemetry_session_days_state WHERE id = 1')).rows[0];
    expect(stateAfterC1.recorded_from).toBeNull();
    expect(stateAfterC1.frozen_through).toBeNull();
    expect(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM session_events WHERE session_ref = 's-old-1'`)).rows[0].n)).toBe(0);

    // Enable backfill_status = complete -> freeze runs cleanly!
    await pool.query(`UPDATE telemetry_rollup_state SET backfill_status = 'complete' WHERE id = 1`);
    const okOut = await retention.sweep(now);
    expect(okOut.sessionFreeze.status).toBe('frozen');
    expect(okOut.sessionFreeze.frozenThrough).toBe('2026-12-01');
    expect(okOut.sessionFreeze.recordedFrom).toBe('2026-09-04'); // cutoffDay (2026-09-03) + 1

    // Jump now ahead to 2027-03-10 so frozen_through (2026-12-01) is OLDER than cutoffDay (2026-12-10)
    // D4 recoverable failure holds expiry at 2026-12-02T00:00:00Z!
    await insertEnvelope(pool, {
      observedAt: '2026-12-05T12:00:00.000Z',
      accountId: ACCT_A,
      connectorId: CONN_A,
      sourceProduct: 'claude-code',
      sessionRef: 's-held-1',
    });
    const alarms: string[] = [];
    const failingRet = new TelemetryRetentionService(pool, {
      emitAlarm: (l: string) => alarms.push(l),
      freezeHook: { beforeFreeze: async () => { throw new Error('injected freeze timeout'); } },
    });
    const jumpNow = new Date('2027-03-10T12:00:00.000Z');
    const heldOut = await failingRet.sweep(jumpNow);
    expect(heldOut.sessionFreeze.status).toBe('failed_clamped');
    expect(heldOut.sessionFreeze.clampedCutoff).toBe(true);
    expect(heldOut.effectiveEventCutoff.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    // s-held-1 (2026-12-05) survived clamp; s-yday-1 (2026-12-01, already frozen) was deleted!
    expect(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM session_events WHERE session_ref = 's-held-1'`)).rows[0].n)).toBe(1);
    expect(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM session_events WHERE session_ref = 's-yday-1'`)).rows[0].n)).toBe(0);

    // C2 D4b: even if counter update FAILS, retention wins (normal cutoff runs!) and alarm names unrecorded range
    const d4bAlarms: string[] = [];
    const counterFailRet = new TelemetryRetentionService(pool, {
      emitAlarm: (l: string) => d4bAlarms.push(l),
      freezeHook: {
        beforeFreeze: async () => { throw new Error('freeze boom'); },
        beforeCounterUpdate: async () => { throw new Error('counter boom'); },
      },
    });
    const d4bOut = await counterFailRet.sweep(jumpNow);
    expect(d4bOut.effectiveEventCutoff.toISOString()).toBe(d4bOut.cutoff.toISOString());
    expect(d4bAlarms[0]).toContain('2026-12-02..2026-12-10');
    expect(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM session_events WHERE session_ref = 's-held-1'`)).rows[0].n)).toBe(0);
    expect(d4bOut.receipts).toHaveLength(7);

    // Forced expiry gap row visibility: mark 2026-12-05 forced_expiry -> series returns null for 2026-12-05
    await pool.query(`INSERT INTO telemetry_session_day_gaps (usage_day, reason) VALUES ('2026-12-05', 'forced_expiry') ON CONFLICT DO NOTHING`);
    const s30 = await service.series(statsScopeFromOwn(SCOPE_A), {
      range: '30d',
      by: 'harness',
      now: new Date('2026-12-10T12:00:00.000Z'),
      retentionDays: 1, // force session-days mode
    });
    const line = s30.sessions.series.find((x: any) => x.key === 'claude-code');
    expect(line).toBeDefined();
    const gapPoint = line!.points.find((p: any) => p.bucket === '2026-12-05');
    const recPoint = line!.points.find((p: any) => p.bucket === '2026-12-01');
    expect(gapPoint!.value).toBeNull();
    expect(recPoint!.value).toBe(1);
  });

  test('HTTP GET /telemetry/stats/series enforces Account narrowing, scopeMap POST=root, 400, 403, and 503', async () => {
    await resetFixtures();
    const nowIso = new Date().toISOString();
    await insertEnvelope(pool, {
      observedAt: nowIso,
      accountId: ACCT_A,
      connectorId: CONN_A,
      sourceProduct: 'claude-code',
      sessionRef: 'http-a',
      input: 10,
      output: 5,
    });
    await insertEnvelope(pool, {
      observedAt: nowIso,
      accountId: ACCT_B,
      connectorId: CONN_B,
      sourceProduct: 'codex',
      sessionRef: 'http-b',
      input: 20,
      output: 10,
    });

    // scopeMap verification
    expect(requiredScopeFor('GET', '/telemetry/stats/series')).toBe('services:read');
    expect(requiredScopeFor('POST', '/telemetry/stats/series')).toBe('root');

    let currentActor: any = null;
    const app = express();
    app.use('/telemetry', (req: AuthRequest, _res, next) => {
      req.authorizationActor = currentActor;
      next();
    }, telemetryRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;

    try {
      const reqJson = async (actor: any, qs: string) => {
        currentActor = actor;
        const resp = await fetch(`http://127.0.0.1:${port}/telemetry/stats/series${qs}`);
        return { status: resp.status, body: await resp.json() as any };
      };

      // Unauthenticated actor (null scope) -> 403
      const noAuth = await reqJson({ authenticated: false, principalId: null, role: null, scopes: [] }, '?range=24h&by=connector');
      expect(noAuth.status).toBe(403);
      expect(noAuth.body.code).toBe('TELEMETRY_READ_SCOPE_REQUIRED');

      // Bad params -> 400
      const actorA = {
        authenticated: true,
        principalId: ACCT_A,
        role: 'user',
        scopes: ['services:read'],
      };
      const badRange = await reqJson(actorA, '?range=bad&by=connector');
      expect(badRange.status).toBe(400);
      expect(badRange.body.code).toBe('INVALID_SERIES_PARAMETER');

      // Account A caller sees ONLY CONN_A (never CONN_B key or label)
      const okA = await reqJson(actorA, '?range=24h&by=connector');
      expect(okA.status).toBe(200);
      expect(okA.body.scope).toBe(`account:${ACCT_A}`);
      expect(okA.body.series.map((s: any) => s.key)).toEqual([CONN_A]);
      expect(JSON.stringify(okA.body)).not.toContain(CONN_B);
      expect(JSON.stringify(okA.body)).not.toContain('E1202 Connector B');

      // Rollups not ready (pending + env override on) -> 503
      await pool.query(`UPDATE telemetry_rollup_state SET mode = 'off', backfill_status = 'pending' WHERE id = 1`);
      process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
      resetTelemetryRollupModeCache();
      const notReady = await reqJson(actorA, '?range=24h&by=harness');
      expect(notReady.status).toBe(503);
      expect(notReady.body.code).toBe('TELEMETRY_ROLLUPS_NOT_READY');
      expect(notReady.body.backfillStatus).toBe('pending');
      delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;

      // Verify SCOPE_B sees only ACCT_B and SCOPE_ROOT merges ACCT_A + ACCT_B
      await pool.query(`UPDATE telemetry_rollup_state SET mode = 'on', backfill_status = 'complete' WHERE id = 1`);
      resetTelemetryRollupModeCache();
      const sb = await service.series(statsScopeFromOwn(SCOPE_B), { range: '24h', by: 'connector' });
      expect(sb.series.map((s: any) => s.key)).toEqual([CONN_B]);
      const sr = await service.series(statsScopeFromOwn(SCOPE_ROOT), { range: '24h', by: 'connector' });
      expect(sr.series.map((s: any) => s.key).sort()).toEqual([CONN_A, CONN_B].sort());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
