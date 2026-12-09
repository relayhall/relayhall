/**
 * Card 38dc2510 (V-50) — the plugin bridge's telemetryStats breakdowns from the
 * rollups, on REAL PostgreSQL.
 *
 * Production's Usage Limits page and activity orb answered 503: with rollups ON,
 * connectorUsageRollup still computed byConnectorProductModel and byAgent over
 * raw session_events for the whole 7-day window (a Parallel Seq Scan) and hit
 * the telemetry pool's statement timeout. These tests hold the repair:
 *   1. EQUALITY: rollups ON answers exactly what the raw read answers (rollups
 *      OFF), field for field and in the same order, on a fixture built to break
 *      a lazy rollup (several models in one session-hour, one model name under
 *      two providers, session-less rows, unknown efforts, partial first/last
 *      hours, an UPDATE that moves a row and a DELETE), for every scope and a
 *      Connector filter;
 *   2. AUTHORIZATION: another Account's events never appear in an Account's
 *      figures;
 *   3. PLAN + TIME: on ~150k production-shaped events including a 78,255-event
 *      one-day import burst, for ONE window whose partial edge hours miss the
 *      dense burst hours: no statement the bridge issues seq-scans
 *      session_events (EXPLAIN of every captured statement), and the bridge's
 *      two reads finish under a ceiling. The breakdowns read only the partial
 *      edge hours raw; when an edge hour is dense (a window edge inside an
 *      import burst) that raw read is a sequential scan bounded by that hour's
 *      events (measured 1.2-1.5 s on a production copy). This suite does NOT
 *      cover such a window.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and refuses to skip when unset.
 */
import crypto from 'crypto';
import { Pool } from 'pg';
import { createAccountTtlCache } from '../utils/accountTtlCache';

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

/* eslint-disable @typescript-eslint/no-var-requires */
import type { TelemetryReadScope } from '../services/TelemetryReadScope';
import { statsScopeFromOwn } from '../services/StatsAudience';
import type { TelemetryProjectionService as TelemetryProjectionServiceType } from '../services/TelemetryProjectionService';
const { pool: defaultPool } = require('../db/connection');
const {
  TelemetryProjectionService,
  resetTelemetryRollupModeCache,
} = require('../services/TelemetryProjectionService');

jest.setTimeout(600_000);

const ACCT_A = '30000000-0000-4000-8000-0000000000a1';
const ACCT_B = '30000000-0000-4000-8000-0000000000b2';
const CONN_A = '40000000-0000-4000-8000-0000000000a1';
const CONN_A2 = '40000000-0000-4000-8000-0000000000a2';
const CONN_B = '40000000-0000-4000-8000-0000000000b2';
const CONN_R = '40000000-0000-4000-8000-0000000000c3';
const AGENT_1 = '50000000-0000-4000-8000-000000000001';
const AGENT_2 = '50000000-0000-4000-8000-000000000002';
const PRINCIPALS = [AGENT_1, AGENT_2, CONN_A, CONN_A2, CONN_B, CONN_R, ACCT_A, ACCT_B];

const SCOPE_A: TelemetryReadScope = { kind: 'account', accountId: ACCT_A };
const SCOPE_B: TelemetryReadScope = { kind: 'account', accountId: ACCT_B };
const SCOPE_ROOT: TelemetryReadScope = { kind: 'root' };

/** The tables a reset must clear: session_events and every rollup derived from it. */
const DERIVED = [
  'telemetry_session_account_hourly_buckets', 'telemetry_usage_rollups_hourly',
  'telemetry_usage_rollups_daily', 'telemetry_model_session_hourly',
];

interface Envelope {
  observedAt: string; accountId: string; connectorId: string; sourceProduct: string;
  sessionRef: string | null; eventKind?: string; agentId?: string | null; adapter?: string;
  provider?: string | null; resolved?: string | null; effort?: string | null;
  input?: number; output?: number; cachedRead?: number; cachedWrite?: number; reasoning?: number;
  requests?: number; costAmount?: string | null; costCurrency?: string | null; durationMs?: number;
}

async function insertEnvelope(pool: Pool, e: Envelope): Promise<string> {
  const eventId = crypto.randomUUID();
  const model: Record<string, unknown> = {};
  if (e.provider) model.provider = e.provider;
  if (e.resolved !== undefined && e.resolved !== null) model.resolved = e.resolved;
  if (e.effort) model.reasoning_effort = e.effort;
  const payload: Record<string, unknown> = {
    source: { adapter: e.adapter ?? 'otlp.claude-code', mechanism: 'push' },
    ...(Object.keys(model).length ? { model } : {}),
    usage: {
      ...(e.requests !== undefined ? { requests: e.requests } : {}),
      ...(e.input !== undefined ? { input_tokens: e.input } : {}),
      ...(e.output !== undefined ? { output_tokens: e.output } : {}),
      ...(e.cachedRead !== undefined ? { cached_read_tokens: e.cachedRead } : {}),
      ...(e.cachedWrite !== undefined ? { cached_write_tokens: e.cachedWrite } : {}),
      ...(e.reasoning !== undefined ? { reasoning_tokens: e.reasoning } : {}),
      ...(e.costAmount ? { cost: { amount: e.costAmount, ...(e.costCurrency ? { currency: e.costCurrency } : {}) } } : {}),
    },
    ...(e.durationMs !== undefined ? { timing: { duration_ms: e.durationMs } } : {}),
  };
  const text = JSON.stringify(payload);
  await pool.query(
    `INSERT INTO session_events (
       event_id, idempotency_key, schema_version, policy_tier, source, source_instance, stream_generation,
       payload_hash, redaction_policy_version, account_id, connector_id, agent_id, source_product, session_ref,
       event_kind, observed_at, source_occurred_at, source_event_id, payload
     ) VALUES ($1::uuid, $1::text, 'rh.ai.telemetry/1.1', 0, $5, 'inst-1', 'gen-1', $10, 'tier0-v1',
       $2, $3, $4, $5, $6, $7, $8::timestamptz, $8::timestamptz, $1::text, $9::jsonb)`,
    [eventId, e.accountId, e.connectorId, e.agentId ?? null, e.sourceProduct, e.sessionRef,
      e.eventKind ?? 'model_call', e.observedAt, text,
      crypto.createHash('sha256').update(text).digest('hex')],
  );
  return eventId;
}

/** A pool that records every statement it is handed, and otherwise IS the pool. */
function recordingPool(pool: Pool): { pool: Pool; statements: Array<{ text: string; params: unknown[] }> } {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const wrapper = {
    query: (text: string, params?: unknown[]) => {
      statements.push({ text, params: params ?? [] });
      return pool.query(text, params);
    },
    connect: pool.connect.bind(pool),
  };
  return { pool: wrapper as unknown as Pool, statements };
}

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; Plans?: PlanNode[] }
function seqScannedRelations(node: PlanNode, out: string[] = []): string[] {
  if (node['Node Type'] === 'Seq Scan' && node['Relation Name']) out.push(node['Relation Name']);
  for (const child of node.Plans ?? []) seqScannedRelations(child, out);
  return out;
}
async function seqScansOf(pool: Pool, text: string, params: unknown[]): Promise<string[]> {
  const res = await pool.query(`EXPLAIN (FORMAT JSON) ${text}`, params);
  const plan = (res.rows[0]['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0].Plan;
  return seqScannedRelations(plan);
}

/** EXPLAIN ANALYZE one statement: its execution time and every scan node it ran. */
async function analyzed(pool: Pool, text: string, params: unknown[]): Promise<{ ms: number; scans: string[] }> {
  const res = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
  const top = (res.rows[0]['QUERY PLAN'] as Array<{ Plan: PlanNode; 'Execution Time': number }>)[0];
  const scans: string[] = [];
  const walk = (node: PlanNode & { 'Index Name'?: string }): void => {
    if (/Scan/.test(node['Node Type']) && (node['Relation Name'] || node['Index Name'])) {
      scans.push(`${node['Node Type']} ${node['Relation Name'] ?? ''}${node['Index Name'] ? ` using ${node['Index Name']}` : ''}`.trim());
    }
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(top.Plan);
  return { ms: Math.round(top['Execution Time']), scans: [...new Set(scans)] };
}

describe('V-50: telemetry breakdowns from the rollups (live PostgreSQL)', () => {
  let pool: Pool;
  let service: TelemetryProjectionServiceType;
  const savedMode = process.env.RELAYHALL_TELEMETRY_ROLLUPS;

  async function reset(): Promise<void> {
    await pool.query(`TRUNCATE session_events, ${DERIVED.join(', ')} CASCADE`);
    await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [PRINCIPALS]);
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, parent_principal_id) VALUES
        ($1, 'human', 'v50-acct-a', 'Account A', NULL),
        ($2, 'human', 'v50-acct-b', 'Account B', NULL),
        ($3, 'service', 'v50-conn-a', 'Connector A', $1),
        ($4, 'service', 'v50-conn-a2', 'Connector A2', $1),
        ($5, 'service', 'v50-conn-b', 'Connector B', $2),
        ($6, 'service', 'v50-conn-r', 'Connector Reparented', $2),
        ($7, 'service', 'v50-agent-1', 'Agent-shaped 1', $1),
        ($8, 'service', 'v50-agent-2', 'Agent-shaped 2', $1)`,
      [ACCT_A, ACCT_B, CONN_A, CONN_A2, CONN_B, CONN_R, AGENT_1, AGENT_2],
    );
  }

  async function both(scope: TelemetryReadScope, options: { from: Date; to: Date; connectorId?: string | null; limit: number }) {
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'off';
    const raw = await service.connectorUsageRollup(scope, options);
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    const rolled = await service.connectorUsageRollup(scope, options);
    return { raw, rolled };
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL, max: 4 });
    service = new TelemetryProjectionService(pool);
    resetTelemetryRollupModeCache();
    await reset();
  });

  afterAll(async () => {
    if (savedMode === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedMode;
    resetTelemetryRollupModeCache();
    await reset().catch(() => {});
    await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [PRINCIPALS]).catch(() => {});
    await pool.end();
    await defaultPool.end().catch(() => {});
  });

  test('1. EQUALITY: rollups ON answers exactly what the raw read answers, for every scope, a Connector filter and the trigger paths', async () => {
    await reset();
    // `to` is NOT hour-aligned, so both partial hours are read raw.
    const to = new Date('2026-11-30T19:41:00.000Z');
    const from = new Date(to.getTime() - 7 * 86_400_000); // 2026-11-23T19:41
    const base = { accountId: ACCT_A, connectorId: CONN_A, sourceProduct: 'claude-code' };
    const s1 = 'rhp_v50_s1_0000000000000000001';
    const s2 = 'rhp_v50_s2_0000000000000000002';
    const s3 = 'rhp_v50_s3_0000000000000000003';

    // Outside the window on both sides: must never count.
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-23T19:40:59.000Z', sessionRef: s1, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'max', input: 999, output: 1 });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-30T19:41:00.000Z', sessionRef: s1, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'max', input: 999, output: 1 });
    // The partial FIRST hour [19:41, 20:00): a stated effort and an Agent only here.
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-23T19:50:00.000Z', sessionRef: s1, agentId: AGENT_2, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'low', input: 10, output: 5, cachedRead: 7, durationMs: 30 });
    // Whole hours: two models in ONE session-hour with different efforts.
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-25T10:05:00.000Z', sessionRef: s1, agentId: AGENT_1, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'high', input: 100, output: 40, cachedRead: 30, cachedWrite: 3, requests: 1, costAmount: '0.125', costCurrency: 'USD', durationMs: 250 });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-25T10:20:00.000Z', sessionRef: s1, agentId: AGENT_1, provider: 'anthropic', resolved: 'claude-sonnet-5', effort: 'medium', input: 50, output: 20, durationMs: 100 });
    // One model name under two providers (split rows), and an unknown effort (never shown).
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-25T10:30:00.000Z', sessionRef: s2, provider: 'openai', resolved: 'shared-model', effort: 'turbo', input: 9, output: 9, adapter: 'otlp.genai' });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-25T10:31:00.000Z', sessionRef: s2, provider: 'google', resolved: 'shared-model', effort: 'xhigh', input: 8, output: 8, adapter: 'antigravity-transcript', cachedRead: 2 });
    // Rows with no model (lifecycle), an empty model name, and session-less rows (one with an Agent).
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-26T08:00:00.000Z', sessionRef: s1, eventKind: 'lifecycle' });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-26T08:01:00.000Z', sessionRef: s2, eventKind: 'lifecycle', durationMs: 5 });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-26T08:02:00.000Z', sessionRef: s2, provider: 'anthropic', resolved: '', input: 1, output: 1 });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-26T09:00:00.000Z', sessionRef: null, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'none', input: 3, output: 3 });
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-26T09:05:00.000Z', sessionRef: null, agentId: AGENT_1, provider: 'anthropic', resolved: 'claude-opus-5', input: 4, output: 4, durationMs: 40 });
    // An unknown provider: counted in the unknown-convention figure.
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-26T09:10:00.000Z', sessionRef: s2, provider: 'acme', resolved: 'acme-1', input: 6, output: 6, reasoning: 2 });
    // A second Connector and product of the same Account.
    await insertEnvelope(pool, { accountId: ACCT_A, connectorId: CONN_A2, sourceProduct: 'codex', observedAt: '2026-11-27T12:00:00.000Z', sessionRef: s3, provider: 'openai', resolved: 'gpt-5', effort: 'high', input: 70, output: 30, adapter: 'otlp.genai' });
    // The partial LAST hour [19:00, 19:41): a session seen only here.
    await insertEnvelope(pool, { ...base, observedAt: '2026-11-30T19:10:00.000Z', sessionRef: s3, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'minimal', input: 11, output: 11 });
    // A re-parented Connector: rows under BOTH Accounts.
    await insertEnvelope(pool, { accountId: ACCT_A, connectorId: CONN_R, sourceProduct: 'mcp', observedAt: '2026-11-28T12:00:00.000Z', sessionRef: s1, provider: 'anthropic', resolved: 'claude-opus-5', input: 5, output: 5 });
    await insertEnvelope(pool, { accountId: ACCT_B, connectorId: CONN_R, sourceProduct: 'mcp', observedAt: '2026-11-28T12:30:00.000Z', sessionRef: s1, provider: 'anthropic', resolved: 'claude-opus-5', effort: 'max', input: 500, output: 500 });
    // Account B's own figures, with a model only it uses.
    await insertEnvelope(pool, { accountId: ACCT_B, connectorId: CONN_B, sourceProduct: 'codex', observedAt: '2026-11-29T12:00:00.000Z', sessionRef: 'rhp_v50_b_000000000000000000001', agentId: null, provider: 'openai', resolved: 'b-only-model', effort: 'high', input: 1000, output: 1000 });

    // The UPDATE and DELETE trigger paths: move one row to another hour, delete another.
    const moved = await insertEnvelope(pool, { ...base, observedAt: '2026-11-27T03:00:00.000Z', sessionRef: s2, agentId: AGENT_2, provider: 'anthropic', resolved: 'claude-sonnet-5', effort: 'low', input: 13, output: 13 });
    await pool.query(`UPDATE session_events SET observed_at = '2026-11-27T05:59:00.000Z' WHERE event_id = $1`, [moved]);
    const gone = await insertEnvelope(pool, { ...base, observedAt: '2026-11-27T06:00:00.000Z', sessionRef: s3, agentId: AGENT_1, provider: 'anthropic', resolved: 'claude-haiku-5', effort: 'max', input: 77, output: 77 });
    await pool.query('DELETE FROM session_events WHERE event_id = $1', [gone]);

    resetTelemetryRollupModeCache();
    for (const scope of [SCOPE_A, SCOPE_B, SCOPE_ROOT]) {
      for (const connectorId of [null, CONN_A, CONN_R]) {
        const { raw, rolled } = await both(scope, { from, to, connectorId, limit: 500 });
        expect(rolled).toEqual(raw);
      }
    }
    // A window inside one hour falls back to the raw read, and still agrees.
    const narrow = await both(SCOPE_A, { from: new Date('2026-11-25T10:01:00Z'), to: new Date('2026-11-25T10:50:00Z'), limit: 50 });
    expect(narrow.rolled).toEqual(narrow.raw);

    // Non-vacuity: the fixture exercised what it claims to.
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    const a = await service.connectorUsageRollup(SCOPE_A, { from, to, limit: 500 }) as {
      byConnectorProductModel: Array<Record<string, unknown>>; byAgent: Array<Record<string, unknown>>;
    };
    const opus = a.byConnectorProductModel.find((r) => r.connectorId === CONN_A && r.model === 'claude-opus-5');
    expect(opus).toMatchObject({ sessions: 2, efforts: ['none', 'minimal', 'low', 'high'] });
    expect(a.byConnectorProductModel.filter((r) => r.model === 'shared-model')).toHaveLength(2);
    expect(a.byConnectorProductModel.find((r) => r.provider === 'openai' && r.model === 'shared-model')).toMatchObject({ efforts: [] });
    expect(a.byConnectorProductModel.find((r) => r.model === 'claude-haiku-5')).toBeUndefined();
    expect(a.byAgent.map((r) => r.agentId).sort()).toEqual([AGENT_1, AGENT_2].sort());
    expect(a.byAgent.find((r) => r.agentId === AGENT_2)).toMatchObject({ sessions: 2 });

    // AUTHORIZATION: Account B's events never reach Account A's figures.
    const aModels = a.byConnectorProductModel.map((r) => r.model);
    expect(aModels).not.toContain('b-only-model');
    expect(a.byConnectorProductModel.every((r) => [CONN_A, CONN_A2, CONN_R].includes(String(r.connectorId)))).toBe(true);
    const reparented = a.byConnectorProductModel.find((r) => r.connectorId === CONN_R);
    expect(reparented).toMatchObject({ allTokens: 10, sessions: 1, efforts: [] });
    const b = await service.connectorUsageRollup(SCOPE_B, { from, to, limit: 500 }) as { byConnectorProductModel: Array<Record<string, unknown>> };
    expect(b.byConnectorProductModel.map((r) => r.model)).toContain('b-only-model');
    expect(b.byConnectorProductModel.every((r) => [CONN_B, CONN_R].includes(String(r.connectorId)))).toBe(true);

    // The bridge's 60 s per-Account cache (the same module pluginHost uses),
    // WARM for Account A: Account B is computed for B and never handed A's
    // figures, and A's second read is the stored answer. A key that dropped
    // the Account (the negative control) makes B receive A's object and fails.
    const cache = createAccountTtlCache<Record<string, unknown>>({ ttlMs: 60_000, maxEntries: 10 });
    const figuresOf = (accountId: string) => () =>
      service.connectorUsageRollup({ kind: 'account', accountId }, { from, to, limit: 500 });
    const warmA = await cache.get(ACCT_A, figuresOf(ACCT_A));
    expect(warmA).toEqual(a);
    const servedB = await cache.get(ACCT_B, figuresOf(ACCT_B));
    expect(servedB).toEqual(b);
    expect(servedB).not.toEqual(warmA);
    expect((servedB as typeof b).byConnectorProductModel.map((r) => r.model)).toContain('b-only-model');
    expect(await cache.get(ACCT_A, figuresOf(ACCT_A))).toBe(warmA);
  });

  test('2. PLAN + TIME: ~150k production-shaped events with a 78,255-event one-day burst; no bridge statement seq-scans session_events', async () => {
    await reset();
    const now = new Date('2026-11-30T19:41:00.000Z');
    const steady = 72_000;
    const burst = 78_255;
    const client = await pool.connect();
    try {
      await client.query('ALTER TABLE session_events DISABLE TRIGGER trg_session_events_rollup_insert');
      await client.query('ALTER TABLE session_events DISABLE TRIGGER trg_session_events_model_session_insert');
      const insert = `INSERT INTO session_events (
           event_id, idempotency_key, schema_version, policy_tier, source, source_instance, stream_generation,
           payload_hash, redaction_policy_version, account_id, connector_id, agent_id, source_product, session_ref,
           event_kind, observed_at, source_occurred_at, source_event_id, payload)`;
      // Steady OTLP-shaped traffic over 10 days: two Accounts, four Connectors,
      // 1,500 sessions, three models, efforts, some Agent and session-less rows.
      await client.query(
        `${insert}
         SELECT gen_random_uuid(), 'v50-steady:' || gs, 'rh.ai.telemetry/1.1', 0, 'claude-code', 'inst', 'gen-1',
                md5(gs::text) || md5((gs + 1)::text), 'tier0-v1',
                CASE WHEN gs % 5 = 0 THEN $2::uuid ELSE $1::uuid END,
                CASE WHEN gs % 5 = 0 THEN $4::uuid WHEN gs % 3 = 0 THEN $5::uuid ELSE $3::uuid END,
                CASE WHEN gs % 5 <> 0 AND gs % 11 = 0 THEN $6::uuid ELSE NULL END,
                CASE WHEN gs % 4 = 0 THEN 'codex' ELSE 'claude-code' END,
                CASE WHEN gs % 97 = 0 THEN NULL ELSE 'rhp_v50_steady_' || lpad(((gs - 1) % 1500)::text, 16, '0') END,
                CASE WHEN gs % 7 = 0 THEN 'lifecycle' ELSE 'model_call' END,
                $7::timestamptz - ((gs % 864000) || ' seconds')::interval,
                $7::timestamptz - ((gs % 864000) || ' seconds')::interval,
                'v50-steady-' || gs,
                jsonb_build_object(
                  'source', jsonb_build_object('adapter', 'otlp.claude-code', 'mechanism', 'push', 'adapter_version', '1.4.2'),
                  'phase', CASE WHEN gs % 2 = 0 THEN 'completed' ELSE 'running' END,
                  'model', jsonb_build_object('provider', 'anthropic',
                     'resolved', CASE WHEN gs % 3 = 0 THEN 'claude-sonnet-5' WHEN gs % 3 = 1 THEN 'claude-opus-5' ELSE 'claude-haiku-5' END,
                     'reasoning_effort', CASE gs % 4 WHEN 0 THEN 'high' WHEN 1 THEN 'medium' WHEN 2 THEN 'low' ELSE 'xhigh' END),
                  'usage', jsonb_build_object('requests', 1, 'input_tokens', 120 + gs % 50, 'output_tokens', 45, 'cached_read_tokens', 1500,
                     'cached_write_tokens', 30, 'cost', jsonb_build_object('amount', '0.01', 'currency', 'USD', 'basis', 'estimated')),
                  'timing', jsonb_build_object('duration_ms', 420 + gs % 100),
                  'attributes', jsonb_build_object('note', repeat(md5(gs::text), 24)))
           FROM generate_series(1, $8) gs`,
        [ACCT_A, ACCT_B, CONN_A, CONN_B, CONN_A2, AGENT_1, now.toISOString(), steady],
      );
      // The 27 Nov transcript import: 78,255 events for one Account and
      // Connector inside one day, few sessions.
      await client.query(
        `${insert}
         SELECT gen_random_uuid(), 'v50-burst:' || gs, 'rh.ai.telemetry/1.1', 0, 'antigravity', 'inst', 'gen-1',
                md5(gs::text) || md5((gs + 7)::text), 'tier0-v1',
                $1::uuid, $2::uuid, NULL, 'antigravity',
                'rhp_v50_burst_' || lpad((gs % 40)::text, 17, '0'),
                CASE WHEN gs % 9 = 0 THEN 'tool_call' ELSE 'model_call' END,
                '2026-11-27T08:00:00Z'::timestamptz + ((gs % 50000) || ' seconds')::interval,
                '2026-11-27T08:00:00Z'::timestamptz + ((gs % 50000) || ' seconds')::interval,
                'v50-burst-' || gs,
                jsonb_build_object(
                  'source', jsonb_build_object('adapter', 'antigravity-transcript', 'mechanism', 'import'),
                  'model', jsonb_build_object('provider', 'google', 'resolved', CASE WHEN gs % 5 = 0 THEN 'gemini-3-flash' ELSE 'gemini-3-pro' END,
                     'reasoning_effort', CASE WHEN gs % 2 = 0 THEN 'high' ELSE 'low' END),
                  'usage', jsonb_build_object('input_tokens', 900, 'output_tokens', 300, 'cached_read_tokens', 4000),
                  'attributes', jsonb_build_object('note', repeat(md5(gs::text), 24)))
           FROM generate_series(1, $3) gs`,
        [ACCT_A, CONN_A, burst],
      );
      await client.query('ALTER TABLE session_events ENABLE TRIGGER trg_session_events_rollup_insert');
      await client.query('ALTER TABLE session_events ENABLE TRIGGER trg_session_events_model_session_insert');
      const range = [new Date(now.getTime() - 11 * 86_400_000).toISOString(), now.toISOString()];
      await client.query('SELECT recompute_telemetry_rollups($1::timestamptz, $2::timestamptz)', range);
      await client.query('SELECT recompute_telemetry_model_sessions($1::timestamptz, $2::timestamptz)', range);
      for (const table of ['session_events', ...DERIVED]) await client.query(`ANALYZE ${table}`);
    } finally {
      await client.query('ALTER TABLE session_events ENABLE TRIGGER trg_session_events_rollup_insert').catch(() => {});
      await client.query('ALTER TABLE session_events ENABLE TRIGGER trg_session_events_model_session_insert').catch(() => {});
      client.release();
    }
    const total = Number((await pool.query('SELECT COUNT(*) AS n FROM session_events')).rows[0].n);
    expect(total).toBe(steady + burst);

    // The bridge's two reads (pluginHost telemetryStatsForPlugin), rollups ON.
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    resetTelemetryRollupModeCache();
    const recorded = recordingPool(pool);
    const bridgeService: TelemetryProjectionServiceType = new TelemetryProjectionService(recorded.pool);
    // The window's edges (23 Nov 19:41-20:00 and 30 Nov 19:00-19:41) miss the
    // burst hours on 27 Nov, so the no-seq-scan assertion below holds for a
    // window whose edges miss a dense hour, not for every window.
    const from = new Date(now.getTime() - 7 * 86_400_000);
    const t0 = performance.now();
    const stats = await bridgeService.stats(statsScopeFromOwn(SCOPE_A), SCOPE_A, { windowDays: 7, now });
    const rollup = await bridgeService.connectorUsageRollup(SCOPE_A, { from, to: now, limit: 1_000 }) as {
      byConnectorProductModel: Array<Record<string, unknown>>; byAgent: Array<Record<string, unknown>>;
    };
    const bridgeMs = Math.round(performance.now() - t0);
    expect(stats.totals.events).toBeGreaterThan(burst);
    const pro = rollup.byConnectorProductModel.find((r) => r.model === 'gemini-3-pro');
    // 40 burst sessions; the 8 whose number is a multiple of 5 only ever saw gemini-3-flash.
    expect(pro).toMatchObject({ sessions: 32, efforts: ['low', 'high'] });
    expect(rollup.byAgent.length).toBeGreaterThan(0);

    // Every statement the bridge issued, planned with its own parameters.
    const reads = recorded.statements.filter((s) => /session_events|telemetry_/.test(s.text) && !/telemetry_rollup_state/.test(s.text));
    expect(reads.length).toBeGreaterThanOrEqual(5);
    const plans: Record<string, string[]> = {};
    for (const [i, s] of reads.entries()) plans[`${i}:${s.text.replace(/\s+/g, ' ').slice(0, 50)}`] = await seqScansOf(pool, s.text, s.params);
    const seqOnEvents = Object.entries(plans).filter(([, rels]) => rels.includes('session_events'));
    expect(seqOnEvents).toEqual([]);
    // The walker can see a seq scan when there is one (negative control).
    expect(await seqScansOf(pool, 'SELECT COUNT(*) FROM session_events WHERE payload IS NOT NULL', [])).toContain('session_events');

    // The raw breakdown it replaces, for the record (not asserted: it is the slow path).
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'off';
    const legacyRecorded = recordingPool(pool);
    const legacyService: TelemetryProjectionServiceType = new TelemetryProjectionService(legacyRecorded.pool);
    const t1 = performance.now();
    const legacy = await legacyService.connectorUsageRollup(SCOPE_A, { from, to: now, limit: 1_000 });
    const legacyMs = Math.round(performance.now() - t1);
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';

    // The plans at production size, before (raw) and after (rollups), with
    // their measured execution times: the evidence the Verifier reads.
    const label = ['hours', 'byModel', 'byAgent', 'cost'];
    const rollupReads = recorded.statements.slice(-4);
    for (const [name, statements] of [['before', legacyRecorded.statements], ['after', rollupReads]] as const) {
      for (const [i, st] of statements.entries()) {
        console.info(`[V-50 plan ${name}] ${label[i] ?? i}`, JSON.stringify(await analyzed(pool, st.text, st.params)));
      }
    }
    // Same answer at scale, not only on the small fixture.
    expect(rollup).toEqual(legacy);
    console.info('[V-50 150k]', JSON.stringify({ events: total, bridgeMs, legacyRollupMs: legacyMs, statements: reads.length }));
    expect(bridgeMs).toBeLessThan(3_000);

    // Card 38dc2510 / Q3b condition (b03bec6d): burst-edge test with a time
    // ceiling `to` landing INSIDE a dense burst hour on 27 Nov ([12:00, 12:30)).
    const edgeFrom = new Date('2026-11-26T00:00:00Z');
    const edgeTo = new Date('2026-11-27T12:30:00Z');
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    resetTelemetryRollupModeCache();
    const edgeRecorded = recordingPool(pool);
    const edgeBridgeService: TelemetryProjectionServiceType = new TelemetryProjectionService(edgeRecorded.pool);
    const tEdge = performance.now();
    const edgeRollup = await edgeBridgeService.connectorUsageRollup(SCOPE_A, { from: edgeFrom, to: edgeTo, limit: 1_000 }) as {
      hours: Array<{ events: number }>;
      byConnectorProductModel: Array<Record<string, unknown>>;
    };
    const edgeBridgeMs = Math.round(performance.now() - tEdge);
    const edgeEventsTotal = edgeRollup.hours.reduce((sum, h) => sum + Number(h.events), 0);
    expect(edgeEventsTotal).toBeGreaterThan(0);
    expect(edgeEventsTotal).toBeLessThan(burst);
    const edgeReads = edgeRecorded.statements.filter((s) => /session_events|telemetry_/.test(s.text) && !/telemetry_rollup_state/.test(s.text));
    for (const st of edgeReads) {
      expect(await seqScansOf(pool, st.text, st.params)).not.toContain('session_events');
    }
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'off';
    const edgeLegacyService: TelemetryProjectionServiceType = new TelemetryProjectionService(pool);
    const edgeLegacy = await edgeLegacyService.connectorUsageRollup(SCOPE_A, { from: edgeFrom, to: edgeTo, limit: 1_000 });
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    expect(edgeRollup).toEqual(edgeLegacy);
    expect(edgeBridgeMs).toBeLessThan(3_000);

    await reset();
  });
});
