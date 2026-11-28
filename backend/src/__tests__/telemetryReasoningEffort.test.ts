/**
 * `model.reasoning_effort` and the 1.1 minor, across the REAL routes (telemetry
 * second wave, slice S-D1).
 *
 * The field is an additive 1.x addition on a frozen, closed envelope. What has
 * to hold, each proven through `POST /telemetry/events` and
 * `GET /telemetry/discovery` as mounted by the production router:
 *  - discovery advertises `acceptedMinor: 1`, so a producer can tell a 1.1
 *    board from a 1.0 one before it sends the field;
 *  - a 1.0 producer (no field) is unchanged, and an absent field stays absent
 *    in the stored record (never `unknown`, never a default);
 *  - a stated value from the fixed list is stored under `model`;
 *  - a value outside the list is refused with a message naming the list, and
 *    no `session_events` row is written;
 *  - Tier 0 drops and counts an unknown value that reached it some other way.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import { applyTelemetryPolicy } from '../services/TelemetryPolicyEngine';
import type { TelemetryEnvelope } from '../types/TelemetryEnvelope';

const db = {
  statements: [] as Array<{ text: string; params: unknown[] }>,
  rateLimits: new Map<string, number>(),
};

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(async (text: string, params?: unknown[]) => {
      db.statements.push({ text, params: params ?? [] });
      if (text.includes('AS is_connector')) return { rows: [{ is_connector: true }] };
      if (text.includes('service_descriptor_versions')) {
        return { rows: [{ descriptor: { options: [], telemetry: { tier: 'full', products: ['codex'] } }, version: 3 }] };
      }
      if (/INSERT INTO telemetry_rate_limits/.test(text)) {
        const [principalId, surface, nowIso] = (params ?? []) as string[];
        db.rateLimits.set(`${principalId}|${surface}`, new Date(nowIso).getTime());
        return { rows: [{ last_accepted_at: nowIso }], rowCount: 1 };
      }
      if (/INSERT INTO session_events/.test(text)) return { rows: [{ event_id: 'evt-row-1' }], rowCount: 1 };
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
const AGENT = '00000000-0000-4000-8000-00000000a63n';
const link = (principalId: string, kind: string, parent: string | null) => ({
  principalId, kind, role: null, parentPrincipalId: parent,
  boundTaskId: null, legacyIdentity: false, ownExpression: null,
});

let server: ReturnType<typeof express.application.listen>;
let base: string;

beforeAll((done) => {
  process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ t: Buffer.alloc(32, 5).toString('base64') });
  process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 't';
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // A ring run's Agent under its Connector: the producer the ring uses.
    (req as any).principal = { id: AGENT, handle: 'run-agent' };
    (req as any).delegationLinks = [link(AGENT, 'agent', CONNECTOR), link(CONNECTOR, 'service', ACCOUNT), link(ACCOUNT, 'human', null)];
    (req as any).authMethod = 'principal_api_key';
    (req as any).credentialId = 'cred-1';
    (req as any).scopes = ['telemetry:write'];
    next();
  });
  app.use('/telemetry', telemetryRouter);
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    done();
  });
});
afterAll((done) => {
  delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
  delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
  server.close(() => done());
});
beforeEach(() => {
  db.statements.length = 0;
  db.rateLimits.clear();
});

function usageEnvelope(schema: string, model: Record<string, unknown>) {
  return {
    schema_version: schema,
    event_id: `ring:run-${Math.random().toString(36).slice(2, 10)}:usage`,
    kind: 'usage',
    phase: 'completed',
    source: { product: 'codex', adapter: 'relayhall-connector-ring', mechanism: 'push' },
    model,
    usage: { input_tokens: 10, output_tokens: 2 },
  };
}

async function post(body: unknown) {
  db.rateLimits.clear();
  const res = await fetch(`${base}/telemetry/events`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

/** The `payload` the store wrote to `session_events`, or null when nothing was inserted. */
function storedPayload(): any | null {
  const insert = db.statements.find((s) => /INSERT INTO session_events/.test(s.text));
  if (!insert) return null;
  const payload = insert.params[16];
  return typeof payload === 'string' ? JSON.parse(payload) : payload;
}

describe('discovery advertises the minor (version negotiation)', () => {
  // Telemetry design v3 section 4.1 (E961): 1.2 (correlation.task_ids, parent_session_id) is the highest minor now.
  it('says acceptedMinor 2 beside the accepted majors', async () => {
    const res = await fetch(`${base}/telemetry/discovery`);
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ schemaFamily: 'rh.ai.telemetry', acceptedMajors: [1], acceptedMinor: 2 });
  });
});

describe('POST /telemetry/events with model.reasoning_effort', () => {
  it('a 1.0 producer without the field is unchanged, and the absent field stays absent', async () => {
    const { status } = await post(usageEnvelope('rh.ai.telemetry/1.0', { provider: 'openai', resolved: 'gpt-model' }));
    expect(status).toBe(200);
    const payload = storedPayload();
    expect(payload.schema_version).toBe('rh.ai.telemetry/1.0');
    expect(payload.model).toEqual({ provider: 'openai', resolved: 'gpt-model' });
    expect('reasoning_effort' in payload.model).toBe(false);
  });

  it('an explicit null is stored as absent too, never as a default', async () => {
    const { status } = await post(usageEnvelope('rh.ai.telemetry/1.1', { provider: 'openai', reasoning_effort: null }));
    expect(status).toBe(200);
    expect('reasoning_effort' in storedPayload().model).toBe(false);
  });

  it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])(
    'a 1.1 producer stating "%s" has it stored under model',
    async (effort) => {
      const { status, body } = await post(usageEnvelope('rh.ai.telemetry/1.1', { provider: 'openai', reasoning_effort: effort }));
      expect(status).toBe(200);
      expect(body).toMatchObject({ accepted: true });
      const payload = storedPayload();
      expect(payload.schema_version).toBe('rh.ai.telemetry/1.1');
      expect(payload.model.reasoning_effort).toBe(effort);
    },
  );

  it('the field is accepted under the 1.0 label as well (the field, not the label, is what an older board refuses)', async () => {
    const { status } = await post(usageEnvelope('rh.ai.telemetry/1.0', { reasoning_effort: 'low' }));
    expect(status).toBe(200);
    expect(storedPayload().model.reasoning_effort).toBe('low');
  });

  it.each([
    ['a word outside the list', 'turbo'],
    ['a listed word in another case', 'High'],
    ['a sentence', 'think very hard please'],
    ['a number', 3],
    ['an empty string', ''],
  ])('refuses %s with a clear error, and stores nothing', async (_label, effort) => {
    const { status, body } = await post(usageEnvelope('rh.ai.telemetry/1.1', { provider: 'openai', reasoning_effort: effort }));
    expect(status).toBe(400);
    expect(body).toMatchObject({ success: false, code: 'INVALID_ENVELOPE', field: 'model.reasoning_effort' });
    expect(body.error).toBe('model.reasoning_effort must be one of: none, minimal, low, medium, high, xhigh, max');
    expect(storedPayload()).toBeNull();
  });
});

describe('Tier 0 keeps the effort only from the closed list', () => {
  const observedAt = new Date('2026-11-13T12:00:00.000Z');
  const record = (effort: unknown) => applyTelemetryPolicy(0, {
    schema_version: 'rh.ai.telemetry/1.1', event_id: 'evt-1', kind: 'usage',
    source: { product: 'codex', adapter: 'relayhall-connector-ring' },
    model: { provider: 'openai', reasoning_effort: effort },
  } as unknown as TelemetryEnvelope, { observedAt });

  it('keeps a listed value', () => {
    expect(record('xhigh').record.model.reasoning_effort).toBe('xhigh');
  });

  it('drops and counts a value that reached it without the validator', () => {
    const result = record('MARKERunlisted');
    expect(result.record.model.reasoning_effort).toBeUndefined();
    expect(JSON.stringify(result.record)).not.toContain('MARKERunlisted');
    expect(result.counts.fieldsDropped).toBe(1);
  });

  it('writes nothing, and counts nothing, when no effort is stated', () => {
    const result = record(undefined);
    expect('reasoning_effort' in result.record.model).toBe(false);
    expect(result.counts.fieldsDropped).toBe(0);
  });
});
