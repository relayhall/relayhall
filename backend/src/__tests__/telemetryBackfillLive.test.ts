/**
 * Q3b (1fa0fd4b Claude Code & 4b5f4bcb Codex historical telemetry backfill) —
 * Live PostgreSQL 16 proof through POST /telemetry/events/batch?mode=backfill,
 * TelemetryEnvelopeStore's existing observedAt override, 210/217 rollup triggers,
 * and TelemetryProjectionService.
 */
import crypto from 'crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { Pool } from 'pg';
import { NDJSON_BODY_TYPES } from '../utils/ndjsonBodyTypes';
import type { TelemetryReadScope } from '../services/TelemetryReadScope';
import { statsScopeFromOwn } from '../services/StatsAudience';
import type { TelemetryProjectionService as TelemetryProjectionServiceType } from '../services/TelemetryProjectionService';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is not set. Run against a disposable migrated PG16 database.');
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
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ bf: Buffer.alloc(32, 7).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'bf';

/* eslint-disable @typescript-eslint/no-var-requires */
const { pool: defaultPool } = require('../db/connection');
const { TelemetryProjectionService, resetTelemetryRollupModeCache } = require('../services/TelemetryProjectionService');
const telemetryRouter = require('../routes/telemetry').default;
const principalsRouter = require('../routes/principals').default;
const servicesRouter = require('../routes/services').default;

jest.setTimeout(60_000);

const ACCT = '11111111-0000-4000-8000-00000000bf01';
const CONN = '22222222-0000-4000-8000-00000000bf01';
const INTERMEDIATE = '22222222-0000-4000-8000-00000000bf02';
const SLUG = 'q3b-conn-backfill-live';
const SCOPE: TelemetryReadScope = { kind: 'account', accountId: ACCT };

describe('Q3b historical backfill live PG16 rollups & idempotent dedup', () => {
  let pool: Pool;
  let projection: TelemetryProjectionServiceType;
  let server: http.Server | undefined;
  let base = '';
  const savedRollupEnv = process.env.RELAYHALL_TELEMETRY_ROLLUPS;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL, max: 6 });
    projection = new TelemetryProjectionService(pool);
    await cleanup();
    await seed();

    const app = express();
    app.use(express.json());
    // Synthetic authentication supplies a nested authority response without
    // bypassing the database's parentless-Account constraint for new Connectors.
    // The real identity and receiver routes read the same chain head.
    app.use((req, _res, next) => {
      const actor = req as unknown as Record<string, unknown>;
      const scopes = ['telemetry:write', 'telemetry:read', 'services:read', 'principals:read'];
      actor.principal = {
        id: CONN, handle: 'bf-conn', kind: 'service', status: 'active',
        parentPrincipalId: INTERMEDIATE, role: null,
      };
      actor.userId = 'bf-conn';
      actor.authMethod = 'principal_api_key';
      actor.scopes = scopes;
      actor.credentialAuthority = {
        source: 'credential', accountPrincipalId: ACCT, accountRole: null,
        narrowedScopes: [], storedScopes: scopes, ownerControl: false,
        oauthMainTransition: false, mintCeiling: scopes,
      };
      actor.delegationLinks = [
        { principalId: CONN, kind: 'service', role: null, parentPrincipalId: INTERMEDIATE, boundTaskId: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
        { principalId: INTERMEDIATE, kind: 'service', role: null, parentPrincipalId: ACCT, boundTaskId: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
        { principalId: ACCT, kind: 'human', role: null, parentPrincipalId: null, boundTaskId: null, legacyIdentity: false, ownExpression: null },
      ];
      next();
    });
    app.use('/principals', principalsRouter);
    app.use('/services', servicesRouter);
    app.use('/telemetry', telemetryRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server!.address() as AddressInfo;
        base = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (savedRollupEnv === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedRollupEnv;
    resetTelemetryRollupModeCache();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await cleanup();
    await pool.end();
    await defaultPool.end().catch(() => {});
  });

  async function cleanup() {
    await pool.query('DELETE FROM telemetry_rate_limits WHERE principal_id = $1', [CONN]);
    await pool.query('DELETE FROM telemetry_raw_blobs WHERE connector_id = $1', [CONN]);
    await pool.query('DELETE FROM telemetry_model_session_hourly WHERE connector_id = $1', [CONN]);
    await pool.query('DELETE FROM telemetry_session_account_hourly_buckets WHERE connector_id = $1', [CONN]);
    await pool.query('DELETE FROM telemetry_usage_rollups_hourly WHERE connector_id = $1', [CONN]);
    await pool.query('DELETE FROM telemetry_usage_rollups_daily WHERE connector_id = $1', [CONN]);
    await pool.query('DELETE FROM session_events WHERE connector_id = $1', [CONN]);
    await pool.query(
      'DELETE FROM service_descriptor_versions WHERE service_id IN (SELECT id FROM services WHERE principal_id = $1 OR slug = $2)',
      [CONN, SLUG],
    );
    await pool.query('DELETE FROM services WHERE principal_id = $1 OR slug = $2', [CONN, SLUG]);
    await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [[CONN, INTERMEDIATE, ACCT]]);
  }

  async function seed() {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, parent_principal_id) VALUES
        ($1, 'human', 'q3b-acct', 'Q3b Account', NULL),
        ($2, 'service', 'q3b-intermediate', 'Q3b Intermediate', $1),
        ($3, 'service', 'q3b-conn', 'Q3b Connector', $1)`,
      [ACCT, INTERMEDIATE, CONN],
    );
    const service = await pool.query(
      `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
       VALUES ($1, 'q3b-conn', 'Q3b backfill live connector', 'connector', 'published', $2, 1)
       RETURNING id`,
      [SLUG, CONN],
    );
    const descriptor = { options: [], telemetry: { tier: 'full', products: ['claude-code', 'codex'] } };
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
       VALUES ($1, 1, $2::jsonb, $3, NULL)`,
      [
        String(service.rows[0].id),
        JSON.stringify(descriptor),
        crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex'),
      ],
    );
  }

  test('historical Claude Code and Codex batches attribute to original UTC days/hours and deduplicate repeats', async () => {
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    resetTelemetryRollupModeCache();

    // Pick historical timestamps 14 and 15 days ago so they are inside default 90d window
    // and strictly distinct from today's UTC date.
    const now = new Date();
    const day1 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 15, 10, 15, 0));
    const day2 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 14, 14, 30, 0));
    const todayIsoDate = now.toISOString().slice(0, 10);
    const day1Date = day1.toISOString().slice(0, 10);
    const day2Date = day2.toISOString().slice(0, 10);

    const records = [
      {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'cc-hist:s-cc-1:start',
        occurred_at: day1.toISOString(),
        source: { product: 'claude-code', adapter: 'claude-code-transcript', adapter_version: '1.0.0', mechanism: 'pull' },
        kind: 'session',
        phase: 'started',
        correlation: { session_id: 's-cc-1' },
      },
      {
        schema_version: 'rh.ai.telemetry/1.1',
        event_id: 'cc-hist:s-cc-1:msg:m1',
        occurred_at: new Date(day1.getTime() + 15_000).toISOString(),
        source: { product: 'claude-code', adapter: 'claude-code-transcript', adapter_version: '1.0.0', mechanism: 'pull' },
        kind: 'model_call',
        phase: 'completed',
        correlation: { session_id: 's-cc-1' },
        model: { provider: 'anthropic', resolved: 'claude-sonnet-4-6', reasoning_effort: 'high', operation: 'chat' },
        usage: { requests: 1, input_tokens: 300, output_tokens: 100, cached_read_tokens: 50, cached_write_tokens: 25 },
        outcome: { status: 'ok' },
      },
      {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'cc-hist:s-cc-1:end',
        occurred_at: new Date(day1.getTime() + 30_000).toISOString(),
        source: { product: 'claude-code', adapter: 'claude-code-transcript', adapter_version: '1.0.0', mechanism: 'pull' },
        kind: 'session',
        phase: 'completed',
        correlation: { session_id: 's-cc-1' },
      },
      {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'codex-hist:s-cx-1:start',
        occurred_at: day2.toISOString(),
        source: { product: 'codex', adapter: 'codex-transcript', adapter_version: '1.0.0', mechanism: 'pull' },
        kind: 'session',
        phase: 'started',
        correlation: { session_id: 's-cx-1' },
      },
      {
        schema_version: 'rh.ai.telemetry/1.1',
        event_id: 'codex-hist:s-cx-1:step:1',
        occurred_at: new Date(day2.getTime() + 20_000).toISOString(),
        source: { product: 'codex', adapter: 'codex-transcript', adapter_version: '1.0.0', mechanism: 'pull' },
        kind: 'model_call',
        phase: 'completed',
        correlation: { session_id: 's-cx-1' },
        model: { provider: 'openai', resolved: 'gpt-5.3-codex', reasoning_effort: 'medium', operation: 'chat' },
        usage: { requests: 1, input_tokens: 1000, output_tokens: 200, cached_read_tokens: 400, reasoning_tokens: 50 },
        outcome: { status: 'ok' },
      },
      {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'codex-hist:s-cx-1:end',
        occurred_at: new Date(day2.getTime() + 45_000).toISOString(),
        source: { product: 'codex', adapter: 'codex-transcript', adapter_version: '1.0.0', mechanism: 'pull' },
        kind: 'session',
        phase: 'completed',
        correlation: { session_id: 's-cx-1' },
      },
    ];
    const ndjson = records.map((r) => JSON.stringify(r)).join('\n');

    const res1 = await fetch(`${base}/telemetry/events/batch?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: ndjson,
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({ received: 6, accepted: 6, duplicates: 0, refused: 0 });

    const daily = await pool.query(
      `SELECT to_char(usage_day, 'YYYY-MM-DD') AS day, source_product,
              SUM(events)::int AS events, SUM(input_tokens)::int AS input_tokens,
              SUM(output_tokens)::int AS output_tokens, SUM(all_tokens)::int AS all_tokens
         FROM telemetry_usage_rollups_daily
        WHERE connector_id = $1
        GROUP BY day, source_product
        ORDER BY day ASC, source_product ASC`,
      [CONN],
    );
    expect(daily.rows).toEqual([
      { day: day1Date, source_product: 'claude-code', events: 3, input_tokens: 300, output_tokens: 100, all_tokens: 475 },
      { day: day2Date, source_product: 'codex', events: 3, input_tokens: 1000, output_tokens: 200, all_tokens: 1200 },
    ]);
    expect(daily.rows.some((r) => r.day === todayIsoDate)).toBe(false);

    // Clear batch rate-limiter row so immediate replay hits DB dedup
    await pool.query('DELETE FROM telemetry_rate_limits WHERE principal_id = $1', [CONN]);

    const res2 = await fetch(`${base}/telemetry/events/batch?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: ndjson,
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({ received: 6, accepted: 0, duplicates: 6, refused: 0 });

    const dailyAfterReplay = await pool.query(
      `SELECT to_char(usage_day, 'YYYY-MM-DD') AS day, source_product,
              SUM(events)::int AS events, SUM(input_tokens)::int AS input_tokens,
              SUM(output_tokens)::int AS output_tokens, SUM(all_tokens)::int AS all_tokens
         FROM telemetry_usage_rollups_daily
        WHERE connector_id = $1
        GROUP BY day, source_product
        ORDER BY day ASC, source_product ASC`,
      [CONN],
    );
    expect(dailyAfterReplay.rows).toEqual(daily.rows);

    const stats = await projection.stats(statsScopeFromOwn(SCOPE), SCOPE, { windowDays: 30, now });
    expect(stats.totals).toMatchObject({
      events: 6,
      sessions: 2,
      requests: 2,
      inputTokens: 1300,
      outputTokens: 300,
      allTokens: 1675,
    });
  });

  test('stock CLI ships measured fork histories once and the projections agree', async () => {
    await cleanup();
    await seed();
    const now = new Date();
    const started = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const measured = new Date(new Date(started).getTime() + 31_000).toISOString();
    const whoami = await fetch(`${base}/principals/me`);
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toMatchObject({
      principal: { id: CONN, parentPrincipalId: INTERMEDIATE },
      authority: { accountPrincipalId: ACCT },
    });
    const cliDir = path.join(__dirname, '../../../cli');
    const fixture = [
      'import json, sys, tempfile',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'from relayhall_telemetry_backfill import BackfillDestination, run_backfill',
      'base, started, measured = sys.argv[2:]',
      'parent, child = "11111111-0000-4000-8000-00000000aa01", "11111111-0000-4000-8000-00000000aa02"',
      'def metadata(sid, **extra):',
      '    return dict(type="session_meta", timestamp=started, payload=dict(id=sid, timestamp=started, **extra))',
      'def records(sid, input_count, output_count, cached_count, reasoning_count):',
      '    heads = [metadata(sid, forked_from_id=parent), metadata(parent)] if sid == child else [metadata(sid)]',
      '    usage = dict(input_tokens=input_count, output_tokens=output_count, cached_input_tokens=cached_count,',
      '                 reasoning_output_tokens=reasoning_count, cache_write_input_tokens=0)',
      '    context = dict(type="turn_context", timestamp=started, payload=dict(model="gpt-fixture", effort="medium"))',
      '    measured_row = dict(type="event_msg", timestamp=measured, payload=dict(type="token_count",',
      '        info=dict(total_token_usage=usage, last_token_usage=usage)))',
      '    return heads + [context, measured_row, measured_row]',
      'with tempfile.TemporaryDirectory() as folder:',
      '    root = Path(folder)',
      '    for sid, values in [(parent, (70, 12, 20, 3)), (child, (90, 18, 40, 4))]:',
      '        (root / f"rollout-{sid}.jsonl").write_text("".join(json.dumps(r) + "\\n" for r in records(sid, *values)))',
      '    opts = dict(product="codex", custom_path=root, watermark_path=root / "state.json", since=measured, until=measured)',
      '    target = BackfillDestination(base, "synthetic-fixture-token")',
      '    preview = run_backfill(dry_run=True, **opts)',
      '    write = run_backfill(destination=target, **opts)',
      '    replay = run_backfill(destination=target, reset_watermarks=True, **opts)',
      '    print(json.dumps([preview, write, replay]))',
    ].join('\n');
    const { stdout } = await promisify(execFile)(
      'python3', ['-I', '-B', '-c', fixture, cliDir, base, started, measured], { timeout: 15_000 },
    );
    const [preview, write, replay] = JSON.parse(stdout);
    expect(preview).toMatchObject({ eventsPrepared: 2, eventsAttempted: 0, accepted: 0 });
    expect(write).toMatchObject({ eventsPrepared: 2, eventsAttempted: 2, accepted: 2, batchesSent: 1 });
    expect(replay).toMatchObject({ eventsPrepared: 2, eventsAttempted: 0, accepted: 0, alreadyVerified: 2 });
    const stats = await projection.stats(statsScopeFromOwn(SCOPE), SCOPE, { windowDays: 7, now });
    expect(stats.totals).toMatchObject({
      events: 2, sessions: 2, requests: 2, inputTokens: 160, outputTokens: 30,
      cachedReadTokens: 60, reasoningTokens: 7, totalTokens: 190, allTokens: 190,
    });
    const sessions = await projection.sessions(SCOPE, {
      connectorId: CONN, sourceProduct: 'codex', includeShort: true, windowDays: 7, now,
    });
    expect(sessions.sessions).toHaveLength(2);
    expect(sessions.sessions.map(s => [s.inputTokens, s.outputTokens]).sort()).toEqual([[70, 12], [90, 18]]);
    const stored = await pool.query(
      'SELECT event_kind, observed_at FROM session_events WHERE connector_id = $1 ORDER BY observed_at',
      [CONN],
    );
    expect(stored.rows).toEqual(Array(2).fill({ event_kind: 'model_call', observed_at: new Date(measured) }));
  });

});
