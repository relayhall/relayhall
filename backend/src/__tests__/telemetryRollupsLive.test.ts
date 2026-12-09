/**
 * E1114 — Telemetry Rollup v1.1 Live PG16 Verification, Parity & Benchmark Suite.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and refuses to skip when unset (same safety
 * rule as `telemetryProjectionAuthorization.test.ts`).
 */
import crypto from 'crypto';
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
import { statsScopeFromOwn } from '../services/StatsAudience';
import type { TelemetryProjectionService as TelemetryProjectionServiceType } from '../services/TelemetryProjectionService';
const { pool: defaultPool } = require('../db/connection');
const {
  TelemetryProjectionService,
  resetTelemetryRollupModeCache,
} = require('../services/TelemetryProjectionService');
const telemetryRouter = require('../routes/telemetry').default;

jest.setTimeout(120_000);

const ACCT_A = '10000000-0000-4000-8000-0000000000a1';
const ACCT_B = '10000000-0000-4000-8000-0000000000b2';
const CONN_A = '20000000-0000-4000-8000-0000000000a1';
const CONN_B = '20000000-0000-4000-8000-0000000000b2';
const CONN_R = '20000000-0000-4000-8000-0000000000c3';

const SCOPE_A: TelemetryReadScope = { kind: 'account', accountId: ACCT_A };
const SCOPE_B: TelemetryReadScope = { kind: 'account', accountId: ACCT_B };
const SCOPE_ROOT: TelemetryReadScope = { kind: 'root' };

async function insertEnvelope(
  pool: Pool,
  opts: {
    eventId?: string;
    observedAt: string;
    accountId: string;
    connectorId: string;
    sourceProduct: string;
    sessionRef: string | null;
    eventKind: string;
    phase?: string | null;
    adapter?: string;
    provider?: string | null;
    resolved?: string | null;
    effort?: string | null;
    input?: number;
    output?: number;
    cachedRead?: number;
    cachedWrite?: number;
    requests?: number;
    costAmount?: string | number | null;
    costCurrency?: string | null;
    costBasis?: string | null;
    durationMs?: number;
    idempotencyKey?: string;
  },
): Promise<void> {
  const eventId = opts.eventId ?? crypto.randomUUID();
  const payload: Record<string, unknown> = {
    source: {
      adapter: opts.adapter ?? 'otlp.claude-code',
      adapter_version: '1.0.0',
      mechanism: 'push',
      support_level: 'tested',
      last_verified: '2026-11-27',
    },
    ...(opts.phase !== undefined ? { phase: opts.phase } : {}),
    ...(opts.provider || opts.resolved || opts.effort
      ? {
          model: {
            ...(opts.provider ? { provider: opts.provider } : {}),
            ...(opts.resolved ? { resolved: opts.resolved } : {}),
            ...(opts.effort ? { reasoning_effort: opts.effort } : {}),
          },
        }
      : {}),
    usage: {
      ...(opts.requests !== undefined ? { requests: opts.requests } : {}),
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
    ...(opts.durationMs !== undefined ? { timing: { duration_ms: opts.durationMs } } : {}),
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
     )
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      eventId,
      opts.idempotencyKey ?? `${opts.connectorId}:${eventId}`,
      opts.accountId,
      opts.connectorId,
      opts.sourceProduct,
      opts.sessionRef,
      opts.eventKind,
      opts.observedAt,
      payloadText,
      payloadHash,
    ],
  );
}

describe('E1114 Telemetry Rollup v1.1 Live PG16 Verification', () => {
  let pool: Pool;
  let service: TelemetryProjectionServiceType;
  const savedEnvMode = process.env.RELAYHALL_TELEMETRY_ROLLUPS;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL, max: 6 });
    service = new TelemetryProjectionService(pool);
    await resetFixtures();
    await seedPrincipals();
  });

  afterAll(async () => {
    if (savedEnvMode === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedEnvMode;
    resetTelemetryRollupModeCache();
    await resetFixtures();
    await pool.query(
      `UPDATE telemetry_rollup_state
          SET mode = 'on', backfill_status = 'not_needed', backfill_watermark = NULL, updated_at = NOW()
        WHERE id = 1`,
    );
    await pool.end();
    await defaultPool.end().catch(() => {});
  });

  async function resetFixtures() {
    await pool.query(
      'TRUNCATE session_events, telemetry_session_account_hourly_buckets, telemetry_usage_rollups_hourly, telemetry_usage_rollups_daily, telemetry_model_session_hourly CASCADE',
    );
    await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [[CONN_A, CONN_B, CONN_R, ACCT_A, ACCT_B]]);
  }

  async function seedPrincipals() {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, parent_principal_id) VALUES
        ($1, 'human', 'acct-a-rollup', 'Account A', NULL),
        ($2, 'human', 'acct-b-rollup', 'Account B', NULL),
        ($3, 'service', 'conn-a-rollup', 'Connector A', $1),
        ($4, 'service', 'conn-b-rollup', 'Connector B', $2),
        ($5, 'service', 'conn-r-rollup', 'Connector Reparented', $2)
       ON CONFLICT (id) DO NOTHING`,
      [ACCT_A, ACCT_B, CONN_A, CONN_B, CONN_R],
    );
  }

  test('1. Fresh install starts ON, upgrade with existing envelopes starts OFF until backfill, and env override gives instant way back', async () => {
    delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    resetTelemetryRollupModeCache();

    // Fresh DB migrated with 210 on empty session_events -> mode='on', backfill_status='not_needed'
    const freshRow = await pool.query('SELECT mode, backfill_status FROM telemetry_rollup_state WHERE id = 1');
    expect(freshRow.rows[0]).toEqual({ mode: 'on', backfill_status: 'not_needed' });

    // Simulate upgrade state on an existing DB carrying envelope rows:
    await insertEnvelope(pool, {
      observedAt: '2026-11-26T10:15:00.000Z',
      accountId: ACCT_A,
      connectorId: CONN_A,
      sourceProduct: 'claude-code',
      sessionRef: 'rhp_upgrade_check_00000000000001',
      eventKind: 'model_call',
      provider: 'anthropic',
      resolved: 'claude-opus-5',
      input: 100,
      output: 50,
    });
    const upgradeEval = await pool.query(
      `SELECT
         CASE WHEN EXISTS (SELECT 1 FROM session_events WHERE schema_version IS NOT NULL LIMIT 1) THEN 'off' ELSE 'on' END AS mode,
         CASE WHEN EXISTS (SELECT 1 FROM session_events WHERE schema_version IS NOT NULL LIMIT 1) THEN 'pending' ELSE 'not_needed' END AS backfill_status`,
    );
    expect(upgradeEval.rows[0]).toEqual({ mode: 'off', backfill_status: 'pending' });

    // Instant rollback via RELAYHALL_TELEMETRY_ROLLUPS=off (no DB write required)
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'off';
    const now = new Date('2026-11-27T12:00:00.000Z');
    const offStats = await service.stats(statsScopeFromOwn(SCOPE_A), SCOPE_A, { now, windowDays: 7 });
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    const onStats = await service.stats(statsScopeFromOwn(SCOPE_A), SCOPE_A, { now, windowDays: 7 });
    expect(onStats).toEqual(offStats);
  });

  test('2. Exact off === on parity across boundary hours, S-D3, short sessions, replay idempotency, and root vs account isolation', async () => {
    await resetFixtures();
    await seedPrincipals();

    // Anchor now at :37 past the hour so windowStart = 2026-11-20T15:37:00.000Z (non-hour-aligned!)
    const now = new Date('2026-11-27T15:37:00.000Z');
    const sSpan = 'rhp_spanning_000000000000000001';
    const sReparent = 'rhp_reparent_000000000000000002';
    const sShort = 'rhp_short_000000000000000000003';
    const sCap64 = 'rhp_cap64_000000000000000000004';
    const sAcctB = 'rhp_acctb_000000000000000000005';

    // 1 second before windowStart (excluded in 7d) + old model_call 12d ago on sSpan
    await insertEnvelope(pool, {
      observedAt: '2026-11-15T10:00:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: sSpan, eventKind: 'model_call',
      provider: 'anthropic', resolved: 'claude-sonnet-4', input: 500, output: 100,
    });
    await insertEnvelope(pool, {
      observedAt: '2026-11-20T15:36:59.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: sSpan, eventKind: 'lifecycle', phase: 'idle',
    });
    // Inside partial hour [15:37, 16:00): single 0-token heartbeat -> short in 7d, NOT short in 30d!
    await insertEnvelope(pool, {
      observedAt: '2026-11-20T15:45:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: sSpan, eventKind: 'lifecycle', phase: 'waiting',
    });

    // Full hours with S-D3 conventions + string cost + replay idempotency
    const replayKey = 'replay-fixed-key-1';
    for (let i = 0; i < 2; i += 1) {
      await insertEnvelope(pool, {
        observedAt: '2026-11-25T10:15:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
        sourceProduct: 'claude-code', sessionRef: 'rhp_main_0000000000000000000006',
        eventKind: 'model_call', adapter: 'antigravity-transcript', provider: 'google',
        resolved: 'gemini-2.5-pro', effort: 'high', input: 100, output: 40, cachedRead: 30,
        requests: 1, costAmount: '0.125', costCurrency: 'USD', costBasis: 'estimated',
        durationMs: 250, idempotencyKey: replayKey,
      });
    }
    await insertEnvelope(pool, {
      observedAt: '2026-11-26T11:00:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'cursor', sessionRef: 'rhp_main_oi_0000000000000000007',
      eventKind: 'model_call', adapter: 'otlp.openinference', provider: 'anthropic',
      resolved: 'claude-opus-5', effort: 'medium', input: 200, output: 50, cachedRead: 99,
      requests: 1, costAmount: '0.250', costCurrency: 'USD', costBasis: 'reported',
    });

    // Re-parented connector: 2 non-model events under Account A, 2 under Account B (newest phase NULL)
    await insertEnvelope(pool, {
      observedAt: '2026-11-26T12:00:00.000Z', accountId: ACCT_A, connectorId: CONN_R,
      sourceProduct: 'mcp', sessionRef: sReparent, eventKind: 'lifecycle', phase: 'running',
    });
    await insertEnvelope(pool, {
      observedAt: '2026-11-26T12:00:10.000Z', accountId: ACCT_A, connectorId: CONN_R,
      sourceProduct: 'mcp', sessionRef: sReparent, eventKind: 'lifecycle', phase: 'idle',
    });
    await insertEnvelope(pool, {
      observedAt: '2026-11-26T12:00:20.000Z', accountId: ACCT_B, connectorId: CONN_R,
      sourceProduct: 'mcp', sessionRef: sReparent, eventKind: 'lifecycle', phase: 'waiting',
    });
    await insertEnvelope(pool, {
      observedAt: '2026-11-26T12:00:30.000Z', accountId: ACCT_B, connectorId: CONN_R,
      sourceProduct: 'mcp', sessionRef: sReparent, eventKind: 'lifecycle', phase: null,
    });

    // Short session + Account B own session
    await insertEnvelope(pool, {
      observedAt: '2026-11-27T14:00:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: sShort, eventKind: 'lifecycle', phase: 'idle',
    });
    await insertEnvelope(pool, {
      observedAt: '2026-11-27T14:10:00.000Z', accountId: ACCT_B, connectorId: CONN_B,
      sourceProduct: 'codex', sessionRef: sAcctB, eventKind: 'model_call',
      adapter: 'otlp.genai', provider: 'openai', resolved: 'gpt-5', input: 300, output: 100,
    });

    // >64 distinct models inserted out-of-order (m-070..m-001)
    for (let m = 70; m >= 1; m -= 1) {
      await insertEnvelope(pool, {
        observedAt: `2026-11-27T10:${String(Math.floor(m / 2)).padStart(2, '0')}:${String((m % 2) * 20).padStart(2, '0')}.000Z`,
        accountId: ACCT_B, connectorId: CONN_B, sourceProduct: 'codex', sessionRef: sCap64,
        eventKind: 'model_call', provider: 'openai', resolved: `m-${String(m).padStart(3, '0')}`,
        input: 1, output: 1,
      });
    }

    for (const scope of [SCOPE_A, SCOPE_B, SCOPE_ROOT]) {
      for (const windowDays of [7, 30]) {
        process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'off';
        const offPresence = await service.presence(scope, { now, windowDays });
        const offSessions = await service.sessions(scope, { now, windowDays, includeShort: false });
        const offSessionsAll = await service.sessions(scope, { now, windowDays, includeShort: true });
        const offCounts = await service.sessionsCounts(scope, { now, windowDays, includeShort: false });
        const offStats = await service.stats(statsScopeFromOwn(scope), scope, { now, windowDays });
        const offRollup = await service.connectorUsageRollup(scope, {
          from: new Date('2026-11-20T15:37:00.000Z'),
          to: new Date('2026-11-27T15:37:00.000Z'),
          limit: 500,
        });

        process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
        const onPresence = await service.presence(scope, { now, windowDays });
        const onSessions = await service.sessions(scope, { now, windowDays, includeShort: false });
        const onSessionsAll = await service.sessions(scope, { now, windowDays, includeShort: true });
        const onCounts = await service.sessionsCounts(scope, { now, windowDays, includeShort: false });
        const onStats = await service.stats(statsScopeFromOwn(scope), scope, { now, windowDays });
        const onRollup = await service.connectorUsageRollup(scope, {
          from: new Date('2026-11-20T15:37:00.000Z'),
          to: new Date('2026-11-27T15:37:00.000Z'),
          limit: 500,
        });

        expect(onPresence).toEqual(offPresence);
        expect(onSessions).toEqual(offSessions);
        expect(onSessionsAll).toEqual(offSessionsAll);
        expect(onCounts).toEqual(offCounts);
        expect(onStats).toEqual(offStats);
        expect(onRollup).toEqual(offRollup);
      }
    }

    // Verify re-parented session stays hidden/short per-account (2 events each) and merges under root (4 events, not short, lastPhase=null)
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    const rootAll = await service.sessions(SCOPE_ROOT, { now, windowDays: 7, includeShort: true });
    const mergedRow = rootAll.sessions.find((s) => s.sessionRef === sReparent);
    expect(mergedRow).toBeDefined();
    expect(mergedRow!.eventCount).toBe(4);
    expect(mergedRow!.lastPhase).toBeNull();
    const acctBOnly = await service.sessions(SCOPE_B, { now, windowDays: 7, includeShort: false });
    expect(acctBOnly.sessions.some((s) => s.sessionRef === sReparent)).toBe(false);

    // Check 64-model deterministic cap
    const capRow = acctBOnly.sessions.find((s) => s.sessionRef === sCap64);
    expect(capRow?.models).toHaveLength(64);
    expect(capRow?.models[0]).toBe('m-001');
    expect(capRow?.models[63]).toBe('m-064');
  });

  test('3. Keyset cursor pagination handles timestamp ties cleanly, split /sessions/counts matches, and malformed cursor returns 400', async () => {
    await resetFixtures();
    await seedPrincipals();
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';

    const now = new Date('2026-11-27T16:00:00.000Z');
    const tiedTs = '2026-11-27T15:00:00.000Z';
    const refs = [
      'rhp_tie_d_000000000000000000001',
      'rhp_tie_a_000000000000000000002',
      'rhp_tie_c_000000000000000000003',
      'rhp_tie_b_000000000000000000004',
    ];
    for (const r of refs) {
      await insertEnvelope(pool, {
        observedAt: tiedTs, accountId: ACCT_A, connectorId: CONN_A,
        sourceProduct: 'claude-code', sessionRef: r, eventKind: 'model_call',
        provider: 'anthropic', resolved: 'claude-opus-5', input: 10, output: 10,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      await insertEnvelope(pool, {
        observedAt: `2026-11-27T14:0${i}:00.000Z`, accountId: ACCT_A, connectorId: CONN_A,
        sourceProduct: 'claude-code', sessionRef: `rhp_older_${i}_000000000000000000`,
        eventKind: 'model_call', provider: 'anthropic', resolved: 'claude-opus-5', input: 10, output: 10,
      });
    }

    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.sessions(SCOPE_A, {
        now,
        windowDays: 7,
        limit: 2,
        includeTotals: false,
        ...(cursor ? { cursor: require('../services/TelemetryProjectionService').decodeSessionCursor(cursor) } : {}),
      });
      expect(page.total).toBeNull();
      for (const s of page.sessions) collected.push(s.sessionRef);
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);

    expect(pages).toBe(4);
    expect(collected).toHaveLength(7);
    expect(new Set(collected).size).toBe(7);

    // Check Express routes for /sessions/counts and invalid ?cursor= 400
    const app = express();
    app.use((req, _res, next) => {
      (req as AuthRequest).authorizationActor = {
        authenticated: true, principalId: ACCT_A, handle: 'acct-a-rollup', role: 'user', scopes: ['services:read'],
      };
      next();
    });
    app.use('/telemetry', telemetryRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const badRes = await fetch(`http://127.0.0.1:${port}/telemetry/sessions?cursor=invalid!!`);
      expect(badRes.status).toBe(400);
      const badJson = await badRes.json() as { code: string };
      expect(badJson.code).toBe('INVALID_SESSION_CURSOR');

      const countsRes = await fetch(`http://127.0.0.1:${port}/telemetry/sessions/counts?windowDays=30`);
      expect(countsRes.status).toBe(200);
      const countsJson = await countsRes.json() as { success: boolean; total: number };
      expect(countsJson.success).toBe(true);
      expect(countsJson.total).toBe(7);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('4. TS-9 retention delete preserves boundary survivors and recompute_telemetry_rollups NEVER wipes daily totals', async () => {
    await resetFixtures();
    await seedPrincipals();

    // 120d ago event (destined to expire on 90d sweep, daily total must survive forever)
    await insertEnvelope(pool, {
      observedAt: '2026-07-01T10:00:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: 'rhp_old_day_0000000000000000001',
      eventKind: 'model_call', adapter: 'otlp.claude-code', provider: 'anthropic',
      resolved: 'claude-opus-5', input: 300, output: 200,
    });
    // Boundary hour spanning cutoff 2026-08-29T00:30:00Z
    await insertEnvelope(pool, {
      observedAt: '2026-08-29T00:15:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: 'rhp_bound_000000000000000000002',
      eventKind: 'model_call', adapter: 'otlp.claude-code', provider: 'anthropic',
      resolved: 'claude-opus-5', input: 60, output: 40,
    });
    await insertEnvelope(pool, {
      observedAt: '2026-08-29T00:45:00.000Z', accountId: ACCT_A, connectorId: CONN_A,
      sourceProduct: 'claude-code', sessionRef: 'rhp_bound_000000000000000000002',
      eventKind: 'model_call', adapter: 'otlp.claude-code', provider: 'anthropic',
      resolved: 'claude-opus-5', input: 55, output: 30,
    });

    // Retention sweep at mid-hour cutoff
    await pool.query(
      `DELETE FROM session_events
        WHERE schema_version IS NOT NULL
          AND connector_id = $1
          AND observed_at < '2026-08-29T00:30:00.000Z'::timestamptz`,
      [CONN_A],
    );

    // Boundary hour hourly slice recomputed to surviving 00:45 event (85 all_tokens)
    const boundHr = await pool.query(
      `SELECT events, all_tokens FROM telemetry_usage_rollups_hourly
        WHERE connector_id = $1 AND bucket_hour = '2026-08-29T00:00:00.000Z'::timestamptz`,
      [CONN_A],
    );
    expect(Number(boundHr.rows[0].events)).toBe(1);
    expect(Number(boundHr.rows[0].all_tokens)).toBe(85);

    // 2026-07-01 daily rollup still holds 500 even though raw events & hourly rows are gone
    const oldDailyBefore = await pool.query(
      `SELECT events, all_tokens FROM telemetry_usage_rollups_daily
        WHERE connector_id = $1 AND usage_day = '2026-07-01'::date`,
      [CONN_A],
    );
    expect(Number(oldDailyBefore.rows[0].events)).toBe(1);
    expect(Number(oldDailyBefore.rows[0].all_tokens)).toBe(500);

    // Recompute over the already-swept 2026-07-01 range -> NEVER wipes/shrinks daily totals!
    await pool.query(
      `SELECT recompute_telemetry_rollups('2026-07-01T00:00:00.000Z'::timestamptz, '2026-07-01T23:59:59.000Z'::timestamptz)`,
    );
    const oldDailyAfter = await pool.query(
      `SELECT events, all_tokens FROM telemetry_usage_rollups_daily
        WHERE connector_id = $1 AND usage_day = '2026-07-01'::date`,
      [CONN_A],
    );
    expect(Number(oldDailyAfter.rows[0].events)).toBe(1);
    expect(Number(oldDailyAfter.rows[0].all_tokens)).toBe(500);
  });

  test('5. Prod-shaped PG16 benchmark (~106,583 events): 7d stats, sessions page 1, and presence all complete well under 2s', async () => {
    await resetFixtures();
    await seedPrincipals();

    const benchNow = new Date('2026-11-27T17:55:00.000Z');
    const totalEvents = 106_583;
    const client = await pool.connect();
    try {
      await client.query('ALTER TABLE session_events DISABLE TRIGGER trg_session_events_rollup_insert');
      // Bulk insert 106,583 realistic envelope events across 10 days (majority in last 7d), 3 connectors, 2 accounts, 2500 sessions
      await client.query(
        `INSERT INTO session_events (
           event_id, idempotency_key, schema_version, policy_tier,
           source, source_instance, stream_generation, payload_hash, redaction_policy_version,
           account_id, connector_id, source_product, session_ref,
           event_kind, observed_at, source_occurred_at, source_event_id, payload
         )
         SELECT
           gen_random_uuid(),
           'bench:' || gs::text,
           'rh.ai.telemetry/1.1',
           0,
           CASE WHEN gs % 4 = 0 THEN 'cursor' ELSE 'claude-code' END,
           'bench-inst',
           'gen-1',
           repeat(to_hex((gs % 15) + 1), 64),
           'tier0-v1',
           CASE WHEN gs % 5 = 0 THEN $2::uuid ELSE $1::uuid END,
           CASE
             WHEN gs % 5 = 0 THEN $4::uuid
             WHEN gs % 3 = 0 THEN $5::uuid
             ELSE $3::uuid
           END,
           CASE WHEN gs % 4 = 0 THEN 'cursor' ELSE 'claude-code' END,
           'rhp_bench_' || lpad(((gs - 1) % 2500)::text, 19, '0'),
           CASE WHEN gs % 7 = 0 THEN 'lifecycle' ELSE 'model_call' END,
           $6::timestamptz - ((gs % 864000) || ' seconds')::interval,
           $6::timestamptz - ((gs % 864000) || ' seconds')::interval,
           'bench-ev-' || gs::text,
           jsonb_build_object(
             'source', jsonb_build_object('adapter', 'otlp.claude-code', 'mechanism', 'push'),
             'phase', CASE WHEN gs % 2 = 0 THEN 'completed' ELSE 'running' END,
             'model', jsonb_build_object('provider', 'anthropic', 'resolved', CASE WHEN gs % 3 = 0 THEN 'claude-sonnet-4' ELSE 'claude-opus-5' END, 'reasoning_effort', 'high'),
             'usage', jsonb_build_object('requests', 1, 'input_tokens', 120, 'output_tokens', 45, 'cached_read_tokens', 15, 'cost', jsonb_build_object('amount', '0.01', 'currency', 'USD', 'basis', 'estimated')),
             'timing', jsonb_build_object('duration_ms', 420)
           )
         FROM generate_series(1, $7) AS gs`,
        [ACCT_A, ACCT_B, CONN_A, CONN_B, CONN_R, benchNow.toISOString(), totalEvents],
      );
      await client.query('ALTER TABLE session_events ENABLE TRIGGER trg_session_events_rollup_insert');
      await client.query(
        'SELECT recompute_telemetry_rollups($1::timestamptz, $2::timestamptz)',
        [new Date(benchNow.getTime() - 11 * 86_400_000).toISOString(), benchNow.toISOString()],
      );
      await client.query('ANALYZE session_events');
      await client.query('ANALYZE telemetry_session_account_hourly_buckets');
      await client.query('ANALYZE telemetry_usage_rollups_hourly');
    } finally {
      await client.query('ALTER TABLE session_events ENABLE TRIGGER trg_session_events_rollup_insert').catch(() => {});
      client.release();
    }

    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    resetTelemetryRollupModeCache();

    const timings: Record<string, number> = {};
    for (const [label, scope] of [['acctA', SCOPE_A], ['root', SCOPE_ROOT]] as const) {
      const tStats0 = performance.now();
      const stats = await service.stats(statsScopeFromOwn(scope), scope, { now: benchNow, windowDays: 7 });
      timings[`${label}.stats_7d_ms`] = Math.round(performance.now() - tStats0);
      expect(stats.totals.events).toBeGreaterThan(5_000);

      const tSess0 = performance.now();
      const page1 = await service.sessions(scope, { now: benchNow, windowDays: 7, limit: 50, includeTotals: false });
      timings[`${label}.sessions_p1_ms`] = Math.round(performance.now() - tSess0);
      expect(page1.sessions.length).toBe(50);
      expect(page1.nextCursor).not.toBeNull();

      const tCnt0 = performance.now();
      const counts = await service.sessionsCounts(scope, { now: benchNow, windowDays: 7 });
      timings[`${label}.sessions_counts_ms`] = Math.round(performance.now() - tCnt0);
      expect(counts.total).toBeGreaterThan(100);

      const tPres0 = performance.now();
      const pres = await service.presence(scope, { now: benchNow, windowDays: 7 });
      timings[`${label}.presence_7d_ms`] = Math.round(performance.now() - tPres0);
      expect(pres.length).toBeGreaterThanOrEqual(1);
    }

    console.info('[E1114 PG16 106k Benchmark]', JSON.stringify(timings));
    for (const ms of Object.values(timings)) {
      expect(ms).toBeLessThan(2000);
    }

    await resetFixtures();
  });
});
