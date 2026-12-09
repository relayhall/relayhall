/**
 * Q3b (1fa0fd4b & 4b5f4bcb) — Historical backfill ingest mode on
 * POST /telemetry/events and POST /telemetry/events/batch.
 *
 * Verifies:
 *  - Default ingest (no mode) preserves receiver clock (observedAt omitted -> NOW()),
 *    even when a caller supplies observed_at or occurred_at.
 *  - mode=backfill requires a valid non-future occurred_at >= 2020-01-01 and passes
 *    that historical timestamp into TelemetryEnvelopeStore's existing observedAt override.
 *  - Unknown mode values fail closed with 400 INVALID_INGEST_MODE.
 *  - Repeat backfill imports share the same deterministic idempotency_key and count once.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import { NDJSON_BODY_TYPES } from '../utils/ndjsonBodyTypes';

const db = {
  connectors: new Set<string>(),
  descriptor: { tier: 'full', products: ['claude-code', 'codex'] } as { tier: string; products?: string[] },
  inserted: [] as Array<{ key: string; observedAt: string; occurredAt: string | null }>,
  seenKeys: new Set<string>(),
};

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(async (text: string, params?: unknown[]) => {
      if (text.includes('AS is_connector')) {
        return { rows: [{ is_connector: db.connectors.has(String((params ?? [])[0])) }] };
      }
      if (text.includes('service_descriptor_versions')) {
        return { rows: [{ descriptor: { options: [], telemetry: db.descriptor }, version: 3 }] };
      }
      if (/INSERT INTO telemetry_rate_limits/.test(text)) {
        return { rows: [{ last_accepted_at: (params ?? [])[2] }], rowCount: 1 };
      }
      if (/UPDATE telemetry_rate_limits|DELETE FROM telemetry_rate_limits/.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO session_events/.test(text)) {
        const list = params ?? [];
        const key = String(list.find((p) => typeof p === 'string' && p.startsWith('rh.telemetry/1|')) ?? '');
        if (db.seenKeys.has(key)) {
          return { rows: [{ event_id: null, raw_ref: null }], rowCount: 1 };
        }
        db.seenKeys.add(key);
        const occurredAt = typeof list[15] === 'string' ? list[15] : null;
        const observedAt = list[27] instanceof Date ? list[27].toISOString() : String(list[27] ?? '');
        db.inserted.push({ key, observedAt, occurredAt });
        return { rows: [{ event_id: `evt-${db.inserted.length}`, raw_ref: `rhraw/1:b-${db.inserted.length}` }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  },
}));

jest.mock('../services/AuditService', () => ({
  auditService: { record: jest.fn(async () => ({ id: 'audit-1' })) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const telemetryRouter = require('../routes/telemetry').default;

const ACCOUNT = '00000000-0000-4000-8000-00000000acc7';
const CONNECTOR = '00000000-0000-4000-8000-0000000c0nn3';

const links = [
  { principalId: CONNECTOR, kind: 'service', role: null, parentPrincipalId: ACCOUNT, boundTaskId: null, legacyIdentity: false, ownExpression: null },
  { principalId: ACCOUNT, kind: 'human', role: null, parentPrincipalId: null, boundTaskId: null, legacyIdentity: false, ownExpression: null },
];

let server: ReturnType<typeof express.application.listen>;
let base: string;

beforeAll((done) => {
  process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ t: Buffer.alloc(32, 9).toString('base64') });
  process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 't';
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as Record<string, unknown>).principal = { id: CONNECTOR, handle: 'outpost', kind: 'service' };
    (req as unknown as Record<string, unknown>).delegationLinks = links;
    next();
  });
  app.use('/telemetry', telemetryRouter);
  server = app.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
    done();
  });
});

afterAll((done) => { server.close(() => done()); });

beforeEach(() => {
  db.connectors = new Set([CONNECTOR]);
  db.inserted = [];
  db.seenKeys = new Set();
});

describe('Q3b historical backfill ingest mode', () => {
  it('live batch ingest (without mode=backfill) keeps receiver clock NOW() even when occurred_at is historical', async () => {
    const historical = '2025-11-15T10:30:00.000Z';
    const before = Date.now();
    const res = await fetch(`${base}/telemetry/events/batch`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: JSON.stringify({
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'live-evt-1',
        occurred_at: historical,
        observed_at: '2024-01-01T00:00:00.000Z',
        kind: 'model_call',
        source: { product: 'claude-code', adapter: 'claude-code-transcript' },
      }),
    });
    expect(res.status).toBe(200);
    expect(db.inserted).toHaveLength(1);
    expect(Date.parse(db.inserted[0].observedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(db.inserted[0].occurredAt).toBe(historical);
  });

  it('mode=backfill attributes observed_at to occurred_at and deduplicates repeats', async () => {
    const historical = '2026-09-14T18:45:00.000Z';
    const payload = [
      JSON.stringify({
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'cc-hist:sess-1:msg:m1',
        occurred_at: historical,
        observed_at: '2024-01-01T00:00:00.000Z', // still ignored in favor of occurred_at
        kind: 'model_call',
        source: { product: 'claude-code', adapter: 'claude-code-transcript' },
      }),
      JSON.stringify({
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'codex-hist:sess-2:step:1',
        occurred_at: '2026-09-15T04:12:00.000Z',
        kind: 'model_call',
        source: { product: 'codex', adapter: 'codex-transcript' },
      }),
    ].join('\n');

    const first = await fetch(`${base}/telemetry/events/batch?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: payload,
    });
    expect(first.status).toBe(200);
    const body1 = await first.json() as Record<string, unknown>;
    expect(body1).toMatchObject({ received: 2, accepted: 2, duplicates: 0, refused: 0 });
    expect(db.inserted.map((r) => r.observedAt)).toEqual([
      '2026-09-14T18:45:00.000Z',
      '2026-09-15T04:12:00.000Z',
    ]);

    const second = await fetch(`${base}/telemetry/events/batch?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: payload,
    });
    expect(second.status).toBe(200);
    const body2 = await second.json() as Record<string, unknown>;
    expect(body2).toMatchObject({ received: 2, accepted: 0, duplicates: 2, refused: 0 });
    expect(db.inserted).toHaveLength(2);
  });

  it('mode=backfill refuses missing, future, and pre-2020 timestamps, and rejects invalid mode values', async () => {
    const badMode = await fetch(`${base}/telemetry/events/batch?mode=unknown`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: '{}',
    });
    expect(badMode.status).toBe(400);
    expect((await badMode.json() as Record<string, unknown>).code).toBe('INVALID_INGEST_MODE');

    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const lines = [
      JSON.stringify({ schema_version: 'rh.ai.telemetry/1.0', event_id: 'no-ts', kind: 'model_call', source: { product: 'claude-code', adapter: 'claude-code-transcript' } }),
      JSON.stringify({ schema_version: 'rh.ai.telemetry/1.0', event_id: 'future-ts', occurred_at: futureIso, kind: 'model_call', source: { product: 'codex', adapter: 'codex-transcript' } }),
      JSON.stringify({ schema_version: 'rh.ai.telemetry/1.0', event_id: 'old-ts', occurred_at: '2019-12-31T23:59:59Z', kind: 'model_call', source: { product: 'codex', adapter: 'codex-transcript' } }),
    ].join('\n');
    const res = await fetch(`${base}/telemetry/events/batch?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': NDJSON_BODY_TYPES[0] },
      body: lines,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { refused: number; accepted: number; results: Array<{ code: string }> };
    expect(body.accepted).toBe(0);
    expect(body.refused).toBe(3);
    expect(body.results.map((r) => r.code)).toEqual([
      'BACKFILL_OCCURRED_AT_REQUIRED',
      'BACKFILL_FUTURE_TIMESTAMP',
      'BACKFILL_TIMESTAMP_OUT_OF_RANGE',
    ]);
    expect(db.inserted).toHaveLength(0);
  });

  it('POST /telemetry/events?mode=backfill supports single-record backfill and refuses missing occurred_at', async () => {
    const bad = await fetch(`${base}/telemetry/events?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'single-bad',
        kind: 'model_call',
        source: { product: 'codex', adapter: 'codex-transcript' },
      }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json() as Record<string, unknown>).code).toBe('BACKFILL_OCCURRED_AT_REQUIRED');

    const ok = await fetch(`${base}/telemetry/events?mode=backfill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'single-ok',
        occurred_at: '2026-08-10T11:22:33.000Z',
        kind: 'model_call',
        source: { product: 'codex', adapter: 'codex-transcript' },
      }),
    });
    expect(ok.status).toBe(200);
    expect(db.inserted[0].observedAt).toBe('2026-08-10T11:22:33.000Z');
  });
});
