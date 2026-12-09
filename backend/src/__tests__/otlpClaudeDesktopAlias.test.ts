/**
 * Card 8da753a7 (1): the Claude desktop app's bundled Claude Code names its
 * OTLP service `claude-code-desktop` (and `cowork` for its virtual-machine
 * sessions). Before the alias every such record was refused
 * OTLP_PRODUCT_NOT_DECLARED and lost. Pinned here, through the production
 * receiver and store on the recorded Claude Code exports:
 *  - both names read as `claude-code` where the product is first read, so a
 *    descriptor declaring `claude-code` accepts them exactly as it accepts the
 *    recording under its own name (same counts, same translation);
 *  - the stored `source.product` and the dedupe key say `claude-code`, never
 *    the raw alias;
 *  - declaring only the raw alias declares nothing (the alias is applied
 *    before the declared-product check);
 *  - the alias list is closed: an unknown name is still refused by name.
 */
const keys = new Set<string>();
const inserts: Array<{ key: string; payload: any }> = [];

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(async (text: string, params?: unknown[]) => {
      if (/INSERT INTO session_events/.test(text)) {
        const key = String((params ?? [])[19]);
        const payload = JSON.parse(String((params ?? [])[16]));
        inserts.push({ key, payload });
        if (keys.has(key)) return { rows: [{ event_id: null, raw_ref: null }], rowCount: 1 };
        keys.add(key);
        return { rows: [{ event_id: `evt-${keys.size}`, raw_ref: `blob-${keys.size}` }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  },
}));

// eslint-disable-next-line import/first
import { decodeOtlpJson } from '../utils/otlp/otlpDecode';
// eslint-disable-next-line import/first
import { OTLP_PRODUCT_ALIASES, otlpProductOf } from '../services/otlp/otlpTranslation';
// eslint-disable-next-line import/first
import { TelemetryOtlpReceiver } from '../services/otlp/TelemetryOtlpReceiver';
// eslint-disable-next-line import/first
import { telemetryEnvelopeStore } from '../services/TelemetryEnvelopeStore';
// eslint-disable-next-line import/first
import type { TelemetryDescriptorPolicy } from '../services/TelemetryDescriptorPolicy';
// eslint-disable-next-line import/first
import { loadOtlpFixtures } from './support/otlpFixtures';

beforeAll(() => {
  process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ t: Buffer.alloc(32, 5).toString('base64') });
  process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 't';
});
afterAll(() => {
  delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
  delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
});
beforeEach(() => { keys.clear(); inserts.length = 0; });

const OBSERVED = new Date('2026-11-30T12:00:00.000Z');
const BINDING = { accountId: 'acc-1', connectorId: '00000000-0000-4000-8000-0000000c0003', agentId: null, policyTier: 0 as const };
const descriptor = (products: string[]): TelemetryDescriptorPolicy => ({
  declared: true, descriptorTier: 'full', policyTier: 0, descriptorVersion: 1, products,
});

/** The recorded Claude Code JSON log exports, with `service.name` set to `name`. */
function claudeLogsNamed(name: string): unknown[] {
  const fixtures = loadOtlpFixtures().filter((f) => f.name.startsWith('claude-code-json/') && f.signal === 'logs');
  expect(fixtures.length).toBeGreaterThan(0);
  return fixtures.map((f) => {
    const body = JSON.parse(JSON.stringify(f.json));
    for (const resource of body.resourceLogs) {
      const attrs = resource.resource.attributes as Array<{ key: string; value: { stringValue?: string } }>;
      const named = attrs.find((a) => a.key === 'service.name');
      expect(named?.value.stringValue).toBe('claude-code');
      named!.value = { stringValue: name };
    }
    return body;
  });
}

async function ingestAs(name: string, declared: string[]) {
  const receiver = new TelemetryOtlpReceiver(telemetryEnvelopeStore, { record: jest.fn(async () => ({})) } as never);
  const totals = { records: 0, accepted: 0, rejectedBy: {} as Record<string, number>, translations: {} as Record<string, number> };
  for (const body of claudeLogsNamed(name)) {
    const outcome = await receiver.ingest(BINDING, descriptor(declared), decodeOtlpJson('logs', body as never), OBSERVED);
    totals.records += outcome.records;
    totals.accepted += outcome.accepted;
    for (const [code, n] of Object.entries(outcome.rejectedBy)) totals.rejectedBy[code] = (totals.rejectedBy[code] ?? 0) + n;
    for (const [id, n] of Object.entries(outcome.translations)) totals.translations[id] = (totals.translations[id] ?? 0) + n;
  }
  return totals;
}

describe('the Claude desktop service names alias to claude-code (card 8da753a7)', () => {
  it('the closed alias list names both desktop service names', () => {
    expect(OTLP_PRODUCT_ALIASES.get('claude-code-desktop')).toBe('claude-code');
    expect(OTLP_PRODUCT_ALIASES.get('cowork')).toBe('claude-code');
  });

  it.each(['claude-code-desktop', 'cowork'])('%s is read as claude-code where the product is first read', (name) => {
    const body = claudeLogsNamed(name)[0];
    for (const item of decodeOtlpJson('logs', body as never).items) expect(otlpProductOf(item)).toBe('claude-code');
  });

  it.each(['claude-code-desktop', 'cowork'])(
    'a descriptor declaring claude-code accepts %s exactly as it accepts claude-code, stored as claude-code',
    async (name) => {
      const own = await ingestAs('claude-code', ['claude-code']);
      expect(own.accepted).toBeGreaterThan(0);
      keys.clear(); inserts.length = 0;
      const aliased = await ingestAs(name, ['claude-code']);
      expect(aliased).toEqual(own);
      expect(aliased.rejectedBy.OTLP_PRODUCT_NOT_DECLARED).toBeUndefined();
      expect(aliased.translations['otlp.claude-code']).toBe(aliased.accepted);
      expect(inserts.length).toBeGreaterThan(0);
      for (const insert of inserts) {
        expect(insert.payload.source.product).toBe('claude-code');
        expect(insert.key).toContain('|claude-code|');
        expect(JSON.stringify(insert.payload)).not.toContain(name === 'cowork' ? '"cowork"' : 'claude-code-desktop');
      }
    },
  );

  it('declaring only the raw desktop name declares nothing: the alias is applied before the check', async () => {
    const outcome = await ingestAs('claude-code-desktop', ['claude-code-desktop']);
    expect(outcome.accepted).toBe(0);
    expect(outcome.rejectedBy).toEqual({ OTLP_PRODUCT_NOT_DECLARED: outcome.records });
  });

  it('a service name outside the closed list is still refused by name', async () => {
    const outcome = await ingestAs('claude-code-nightly', ['claude-code']);
    expect(outcome.accepted).toBe(0);
    expect(outcome.rejectedBy).toEqual({ OTLP_PRODUCT_NOT_DECLARED: outcome.records });
  });
});
