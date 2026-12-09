/**
 * `otlp.codex` (telemetry second wave, slice S-C1): the RECORDED part of the
 * Codex translation, asserted against the S-B0 recordings already in the tree
 * (`fixtures/telemetry-recordings/codex-x1-exec.json`, `codex-x2-exec-resume.json`:
 * Codex 0.167.0-alpha.3.2 `exec`, then `exec resume` of the same thread in a
 * new process).
 *
 * Every measurement an expectation names is READ FROM THE CAPTURE; every
 * translated envelope is run through the production validator and the
 * production Tier-0 policy engine, so what is asserted is what would be
 * STORED. The receiver cases drive the PRODUCTION receiver and envelope
 * store; only the pool is a double, and it models the one property dedupe
 * rests on — the UNIQUE `idempotency_key`.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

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
import { decodeOtlpJson, type OtlpItem } from '../utils/otlp/otlpDecode';
import {
  OTLP_ATTRIBUTE_PROFILE, OTLP_PRODUCT_ALIASES, OTLP_REJECTION_CODES, OTLP_TRANSLATIONS,
  otlpProductOf, translateOtlpItem, type OtlpTranslationResult,
} from '../services/otlp/otlpTranslation';
import { TelemetryOtlpReceiver } from '../services/otlp/TelemetryOtlpReceiver';
import { telemetryEnvelopeStore } from '../services/TelemetryEnvelopeStore';
import { applyTelemetryPolicy, type TelemetryTier0Record } from '../services/TelemetryPolicyEngine';
import type { TelemetryDescriptorPolicy } from '../services/TelemetryDescriptorPolicy';
import { validateTelemetryEnvelope } from '../utils/telemetryEnvelopeValidator';
import { isTelemetryPseudonym } from '../utils/telemetryPepper';

beforeAll(() => {
  process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ t: Buffer.alloc(32, 5).toString('base64') });
  process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 't';
});
afterAll(() => {
  delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
  delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
});
beforeEach(() => { keys.clear(); inserts.length = 0; });

const ROOT = path.join(__dirname, 'fixtures', 'telemetry-recordings');
const EXEC_JSON_ROOT = path.join(__dirname, '..', '..', '..', 'cli', 'harness_recordings');
const OBSERVED = new Date('2026-11-14T12:00:00.000Z');

type JsonAttr = { key: string; value: Record<string, unknown> };
type JsonRecord = { timeUnixNano?: string; observedTimeUnixNano?: string; attributes?: JsonAttr[]; [k: string]: unknown };
type JsonBody = { resourceLogs: Array<{ resource: unknown; scopeLogs: Array<{ scope: unknown; logRecords: JsonRecord[] }> }> };

interface Recording {
  producerVersion: string;
  bodies: JsonBody[];
  items: OtlpItem[];
}

function loadRecording(name: string): Recording {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'));
  const bodies: JsonBody[] = [];
  const items: OtlpItem[] = [];
  for (const request of raw.requests) {
    expect(crypto.createHash('sha256').update(request.bodyText).digest('hex')).toBe(request.sha256);
    const body = JSON.parse(request.bodyText) as JsonBody;
    bodies.push(body);
    items.push(...decodeOtlpJson('logs', body).items);
  }
  return { producerVersion: raw.producerVersion, bodies, items };
}

const x1 = loadRecording('codex-x1-exec.json');
const x2 = loadRecording('codex-x2-exec-resume.json');
const RUNS = [x1, x2];

const attr = (item: OtlpItem, key: string) => item.attributes.get(key)?.value;
const stringAt = (item: OtlpItem, key: string): string | null => {
  const value = attr(item, key);
  return value?.kind === 'string' ? value.value : null;
};
const numberAt = (item: OtlpItem, key: string): number => {
  const value = attr(item, key);
  if (value?.kind === 'int' && value.value !== null) return Number(value.value);
  if (value?.kind === 'string') return Number(value.value);
  if (value?.kind === 'double') return value.value;
  throw new Error(`capture has no number at ${key}`);
};
const eventOf = (item: OtlpItem) => stringAt(item, 'event.name');
const isCompleted = (item: OtlpItem) => eventOf(item) === 'codex.sse_event' && stringAt(item, 'event.kind') === 'response.completed';

type Stored =
  | { ok: true; record: TelemetryTier0Record; translated: Extract<OtlpTranslationResult, { ok: true }> }
  | { ok: false; refused: string; translation: string | null };

/** Translate, validate and redact exactly as the receiver does; return the stored record or the refusal. */
function store(item: OtlpItem): Stored {
  const product = otlpProductOf(item);
  if (!product) throw new Error('every capture names its service');
  const translated = translateOtlpItem(item, product);
  if (!translated.ok) return { ok: false, refused: translated.code, translation: translated.translation };
  const valid = validateTelemetryEnvelope(translated.envelope, { identity: 'content_hash' });
  if (!valid.ok) throw new Error(`a translation produced an invalid envelope: ${valid.field} ${valid.message}`);
  const policy = applyTelemetryPolicy(0, translated.envelope, { observedAt: OBSERVED, attributeAllowlist: OTLP_ATTRIBUTE_PROFILE });
  return { ok: true, record: policy.record, translated };
}
function stored(item: OtlpItem): TelemetryTier0Record {
  const out = store(item);
  if (!out.ok) throw new Error(`expected a stored record, got ${out.refused}`);
  return out.record;
}

/** The recorded JSON of one record, located by its event (and SSE kind), with its resource and scope. */
function recordedJson(run: Recording, pick: (rec: JsonRecord) => boolean, nth = 0): { body: JsonBody } {
  let seen = 0;
  for (const body of run.bodies) {
    for (const rl of body.resourceLogs) {
      for (const sl of rl.scopeLogs) {
        for (const rec of sl.logRecords) {
          if (!pick(rec)) continue;
          if (seen++ === nth) {
            return { body: JSON.parse(JSON.stringify({ resourceLogs: [{ resource: rl.resource, scopeLogs: [{ scope: sl.scope, logRecords: [rec] }] }] })) };
          }
        }
      }
    }
  }
  throw new Error('no such recorded record');
}
const jsonAttr = (rec: JsonRecord, key: string) => rec.attributes?.find((a) => a.key === key)?.value;
const isJsonCompleted = (rec: JsonRecord) => (jsonAttr(rec, 'event.name') as any)?.stringValue === 'codex.sse_event'
  && (jsonAttr(rec, 'event.kind') as any)?.stringValue === 'response.completed';
const isJsonPrewarm = (rec: JsonRecord) => isJsonCompleted(rec) && jsonAttr(rec, 'ttft_ms') === undefined;
const isJsonReal = (rec: JsonRecord) => isJsonCompleted(rec) && jsonAttr(rec, 'ttft_ms') !== undefined;

/** One recorded record, edited, decoded back into an item. */
function edited(run: Recording, pick: (rec: JsonRecord) => boolean, edit: (rec: JsonRecord) => void): OtlpItem {
  const { body } = recordedJson(run, pick);
  edit(body.resourceLogs[0].scopeLogs[0].logRecords[0]);
  const items = decodeOtlpJson('logs', body).items;
  expect(items).toHaveLength(1);
  return items[0];
}
function setAttr(rec: JsonRecord, key: string, value: Record<string, unknown>): void {
  const attributes = rec.attributes ?? (rec.attributes = []);
  const found = attributes.find((a) => a.key === key);
  if (found) found.value = value; else attributes.push({ key, value });
}
function dropAttr(rec: JsonRecord, key: string): void {
  rec.attributes = (rec.attributes ?? []).filter((a) => a.key !== key);
}

describe('otlp.codex on the recorded build', () => {
  it('is pinned to the recorded Codex build, and is a declared translation', () => {
    for (const run of RUNS) expect(run.producerVersion).toBe('0.167.0-alpha.3.2');
    expect(OTLP_TRANSLATIONS).toContain('otlp.codex');
    expect(OTLP_REJECTION_CODES).toContain('OTLP_CODEX_PREWARM');
  });

  it('reads the product as codex where it is first read, and stores codex, never codex_exec', () => {
    expect(OTLP_PRODUCT_ALIASES.get('codex_exec')).toBe('codex');
    expect([...OTLP_PRODUCT_ALIASES.values()].filter((product) => product === 'codex')).toEqual(['codex']);
    for (const run of RUNS) {
      for (const item of run.items) {
        expect(stringOf(item.resource.attributes.get('service.name')?.value)).toBe('codex_exec');
        expect(otlpProductOf(item)).toBe('codex');
        const out = store(item);
        if (out.ok) {
          expect(out.record.source).toMatchObject({ product: 'codex', adapter: 'otlp.codex', mechanism: 'push' });
          expect(JSON.stringify(out.record)).not.toContain('codex_exec');
        } else {
          expect(out.translation).toBe('otlp.codex');
        }
      }
    }
  });

  it('translates 3 of the 20 records of a new exec run; the rest are refused by name and counted', () => {
    expect(x1.items).toHaveLength(20);
    const outcomes = x1.items.map(store);
    const translated = outcomes.filter((o): o is Extract<Stored, { ok: true }> => o.ok).map((o) => o.record.kind);
    expect(translated).toEqual(['session', 'turn', 'model_call']);
    const refused: Record<string, number> = {};
    for (const o of outcomes) if (!o.ok) refused[o.refused] = (refused[o.refused] ?? 0) + 1;
    expect(refused).toEqual({ OTLP_EVENT_NOT_TRANSLATED: 16, OTLP_CODEX_PREWARM: 1 });
  });

  it('never counts codex.api_request (a /models lookup) as a model call', () => {
    const lookups = RUNS.flatMap((run) => run.items).filter((item) => eventOf(item) === 'codex.api_request');
    expect(lookups).toHaveLength(4);
    for (const item of lookups) {
      expect(stringAt(item, 'endpoint')).toBe('/models');
      expect(store(item)).toEqual({ ok: false, refused: 'OTLP_EVENT_NOT_TRANSLATED', translation: 'otlp.codex' });
    }
  });

  it('refuses the websocket, start-up, time-to-first-token and nameless records by name', () => {
    for (const item of RUNS.flatMap((run) => run.items)) {
      const name = eventOf(item);
      if (name === 'codex.conversation_starts' || name === 'codex.user_prompt' || isCompleted(item)) continue;
      expect(store(item)).toEqual({ ok: false, refused: 'OTLP_EVENT_NOT_TRANSLATED', translation: 'otlp.codex' });
    }
  });

  it('maps conversation_starts to a started session with provider, model and the stated effort', () => {
    for (const run of RUNS) {
      const start = run.items.find((item) => eventOf(item) === 'codex.conversation_starts') as OtlpItem;
      const record = stored(start);
      expect(record.kind).toBe('session');
      expect(record.phase).toBe('started');
      expect(record.model).toEqual({
        provider: 'openai',
        resolved: stringAt(start, 'model'),
        reasoning_effort: stringAt(start, 'reasoning_effort'),
      });
      expect(isTelemetryPseudonym(record.correlation.session_id)).toBe(true);
    }
  });

  it('keeps one thread on one session across processes (a resume restates conversation_starts)', () => {
    const sessions = RUNS.flatMap((run) => run.items).map(store)
      .filter((o): o is Extract<Stored, { ok: true }> => o.ok)
      .map((o) => o.record.correlation.session_id);
    expect(sessions.length).toBe(6);
    expect(new Set(sessions).size).toBe(1);
    const starts = RUNS.map((run) => stored(run.items.find((item) => eventOf(item) === 'codex.conversation_starts') as OtlpItem));
    expect(starts.map((r) => r.kind)).toEqual(['session', 'session']);
    expect(starts[0].correlation.session_id).toBe(starts[1].correlation.session_id);
  });

  it('maps user_prompt to a started turn and never the prompt', () => {
    for (const run of RUNS) {
      const prompt = run.items.find((item) => eventOf(item) === 'codex.user_prompt') as OtlpItem;
      expect(stringAt(prompt, 'prompt')).toBe('[REDACTED]');
      const record = stored(prompt);
      expect(record.kind).toBe('turn');
      expect(record.phase).toBe('started');
      expect(JSON.stringify(record)).not.toContain('[REDACTED]');
    }
  });

  it('maps each counted response.completed to one model call with the EXACT tokens it sent', () => {
    for (const run of RUNS) {
      const real = run.items.filter(isCompleted).filter((item) => attr(item, 'ttft_ms'));
      expect(real).toHaveLength(1);
      const [item] = real;
      const record = stored(item);
      expect(record.kind).toBe('model_call');
      expect(record.phase).toBe('completed');
      expect(record.model).toEqual({
        provider: 'openai', resolved: stringAt(item, 'model'), reasoning_effort: stringAt(item, 'model_reasoning_effort'),
      });
      expect(record.usage).toEqual({
        input_tokens: numberAt(item, 'input_token_count'),
        output_tokens: numberAt(item, 'output_token_count'),
        cached_read_tokens: numberAt(item, 'cached_token_count'),
        cached_write_tokens: numberAt(item, 'cache_write_token_count'),
        reasoning_tokens: numberAt(item, 'reasoning_token_count'),
        requests: 1,
      });
      // tool_token_count is that response's input plus output: never stored.
      expect(numberAt(item, 'tool_token_count')).toBe(numberAt(item, 'input_token_count') + numberAt(item, 'output_token_count'));
      expect(record.usage.tool_tokens).toBeUndefined();
      // No per-call duration is stated; time-to-first-token is not a duration.
      expect(record.timing?.duration_ms).toBeUndefined();
      expect(record.outcome).toEqual({ status: 'ok' });
    }
  });

  it('sums the counted responses to exactly what Codex itself reports for the thread', () => {
    const exec = JSON.parse(fs.readFileSync(path.join(EXEC_JSON_ROOT, 'codex-exec-x2-resume.json'), 'utf8'));
    const turns = exec.events.filter((e: any) => e.type === 'turn.completed');
    const thread = turns[turns.length - 1].usage;
    const records = RUNS.flatMap((run) => run.items).map(store)
      .filter((o): o is Extract<Stored, { ok: true }> => o.ok && o.record.kind === 'model_call')
      .map((o) => o.record);
    expect(records).toHaveLength(2);
    const sum = (key: string) => records.reduce((total, r) => total + (r.usage as any)[key], 0);
    expect(sum('input_tokens')).toBe(thread.input_tokens);
    expect(sum('output_tokens')).toBe(thread.output_tokens);
    expect(sum('requests')).toBe(2);
  });
});

describe('the start-up warm-up (Q-B A: dropped by its recorded shape, counted)', () => {
  it('each recorded exec sends one warm-up of input 2, output 0, no effort and no ttft, refused as OTLP_CODEX_PREWARM', () => {
    for (const run of RUNS) {
      const warm = run.items.filter(isCompleted).filter((item) => !attr(item, 'ttft_ms'));
      expect(warm).toHaveLength(1);
      const [item] = warm;
      expect(numberAt(item, 'input_token_count')).toBe(2);
      expect(numberAt(item, 'output_token_count')).toBe(0);
      expect(attr(item, 'model_reasoning_effort')).toBeUndefined();
      expect(attr(item, 'ttft_ms')).toBeUndefined();
      expect(store(item)).toEqual({ ok: false, refused: 'OTLP_CODEX_PREWARM', translation: 'otlp.codex' });
    }
  });

  // Each condition alone: a warm-up that misses exactly ONE of the three is counted.
  it('condition 1: output above 0 is counted', () => {
    const item = edited(x1, isJsonPrewarm, (rec) => setAttr(rec, 'output_token_count', { stringValue: '1' }));
    const record = stored(item);
    expect(record.kind).toBe('model_call');
    expect(record.usage).toMatchObject({ input_tokens: 2, output_tokens: 1, requests: 1 });
  });

  it('condition 2: a stated model_reasoning_effort is counted', () => {
    const item = edited(x1, isJsonPrewarm, (rec) => setAttr(rec, 'model_reasoning_effort', { stringValue: 'low' }));
    const record = stored(item);
    expect(record.kind).toBe('model_call');
    expect(record.usage).toMatchObject({ input_tokens: 2, output_tokens: 0, requests: 1 });
    expect(record.model.reasoning_effort).toBe('low');
  });

  it('condition 3: a stated ttft_ms is counted', () => {
    const item = edited(x1, isJsonPrewarm, (rec) => setAttr(rec, 'ttft_ms', { intValue: '900' }));
    const record = stored(item);
    expect(record.kind).toBe('model_call');
    expect(record.usage).toMatchObject({ input_tokens: 2, output_tokens: 0, requests: 1 });
  });

  it('a warm-up whose output is absent (not 0) is counted, not guessed into the warm-up', () => {
    const item = edited(x1, isJsonPrewarm, (rec) => dropAttr(rec, 'output_token_count'));
    expect(stored(item).kind).toBe('model_call');
  });

  it('a real response stripped of effort and ttft but with output is still counted', () => {
    const item = edited(x1, isJsonReal, (rec) => { dropAttr(rec, 'ttft_ms'); dropAttr(rec, 'model_reasoning_effort'); });
    expect(stored(item).usage.output_tokens).toBe(5);
  });
});

describe('values that arrive as text or as numbers (Finding 5)', () => {
  const FIELDS: Array<[string, keyof TelemetryTier0Record['usage']]> = [
    ['input_token_count', 'input_tokens'],
    ['output_token_count', 'output_tokens'],
    ['cached_token_count', 'cached_read_tokens'],
    ['cache_write_token_count', 'cached_write_tokens'],
    ['reasoning_token_count', 'reasoning_tokens'],
  ];
  it.each(FIELDS)('%s is read exactly as text and as an integer', (wire, field) => {
    for (const value of [{ stringValue: '7' }, { intValue: '7' }, { intValue: 7 }]) {
      const item = edited(x1, isJsonReal, (rec) => setAttr(rec, wire, value));
      expect(stored(item).usage[field]).toBe(7);
    }
  });
  it.each(FIELDS)('%s refuses the record when its text does not read back exactly', (wire) => {
    const item = edited(x1, isJsonReal, (rec) => setAttr(rec, wire, { stringValue: '7.0' }));
    expect(store(item)).toEqual({ ok: false, refused: 'OTLP_MEASUREMENT_NOT_EXACT', translation: 'otlp.codex' });
  });
  it('the recorded response carries both types in one record', () => {
    const real = x1.items.filter(isCompleted).find((item) => attr(item, 'ttft_ms')) as OtlpItem;
    expect(attr(real, 'input_token_count')?.kind).toBe('string');
    expect(attr(real, 'cached_token_count')?.kind).toBe('int');
  });
});

describe('effort is taken from either statement (F9)', () => {
  it('two different statements in one record are both dropped', () => {
    const item = edited(x1, isJsonReal, (rec) => setAttr(rec, 'reasoning_effort', { stringValue: 'high' }));
    expect(stored(item).model.reasoning_effort).toBeUndefined();
  });
  it('two equal statements are kept once', () => {
    const item = edited(x1, isJsonReal, (rec) => setAttr(rec, 'reasoning_effort', { stringValue: 'low' }));
    expect(stored(item).model.reasoning_effort).toBe('low');
  });
  it('a value outside the closed list is never stored', () => {
    const item = edited(x1, (rec) => (jsonAttr(rec, 'event.name') as any)?.stringValue === 'codex.conversation_starts',
      (rec) => setAttr(rec, 'reasoning_effort', { stringValue: 'extreme' }));
    const record = stored(item);
    expect(record.kind).toBe('session');
    expect(record.model.reasoning_effort).toBeUndefined();
  });
});

describe('shapes no recording shows stay refused (until R-C1)', () => {
  it.each(['codex.tool_result', 'codex.tool_decision'])('%s is refused by name', (name) => {
    const item = edited(x1, isJsonReal, (rec) => setAttr(rec, 'event.name', { stringValue: name }));
    expect(store(item)).toEqual({ ok: false, refused: 'OTLP_EVENT_NOT_TRANSLATED', translation: 'otlp.codex' });
  });
  it.each(['response.failed', 'response.incomplete', 'response.created'])('an SSE %s is refused by name', (kind) => {
    const item = edited(x1, isJsonReal, (rec) => setAttr(rec, 'event.kind', { stringValue: kind }));
    expect(store(item)).toEqual({ ok: false, refused: 'OTLP_EVENT_NOT_TRANSLATED', translation: 'otlp.codex' });
  });
});

describe('event time (F7)', () => {
  it('every recorded Codex record sends timeUnixNano 0; the observed time becomes the event time', () => {
    for (const item of RUNS.flatMap((run) => run.items)) expect(item.signal === 'logs' && item.timeNs).toBe(0n);
    const real = x1.items.filter(isCompleted).find((item) => attr(item, 'ttft_ms')) as OtlpItem;
    const record = stored(real);
    const observedNs = real.signal === 'logs' ? real.observedNs : null;
    expect(observedNs).not.toBeNull();
    expect(record.occurred_at).toBe(rfc3339(observedNs as bigint));
  });

  it('prefers a real event time when one is sent', () => {
    const item = edited(x1, isJsonReal, (rec) => { rec.timeUnixNano = '1794604990000000001'; });
    expect(stored(item).occurred_at).toBe(rfc3339(1794604990000000001n));
  });
});

describe('through the production receiver and store', () => {
  const receiver = new TelemetryOtlpReceiver(telemetryEnvelopeStore, { record: jest.fn(async () => ({})) } as never);
  const BINDING = { accountId: 'acc-1', connectorId: '00000000-0000-4000-8000-0000000c0002', agentId: null, policyTier: 0 as const };
  const descriptor = (products: string[]): TelemetryDescriptorPolicy => ({
    declared: true, descriptorTier: 'full', policyTier: 0, descriptorVersion: 1, products,
  });

  it('a descriptor declaring codex accepts the run; the stored product and dedupe key say codex', async () => {
    const outcome = await receiver.ingest(BINDING, descriptor(['codex']), decodeOtlpJson('logs', mergeBodies(x1.bodies)), OBSERVED);
    expect(outcome.records).toBe(20);
    expect(outcome.accepted).toBe(3);
    expect(outcome.rejectedBy).toEqual({ OTLP_EVENT_NOT_TRANSLATED: 16, OTLP_CODEX_PREWARM: 1 });
    expect(outcome.translations).toEqual({ 'otlp.codex': 3 });
    expect(inserts).toHaveLength(3);
    for (const insert of inserts) {
      expect(insert.payload.source.product).toBe('codex');
      expect(insert.key).toContain('|codex|');
      expect(insert.key).not.toContain('codex_exec');
    }
  });

  it('declaring only the raw name codex_exec declares nothing: the alias is applied before the check', async () => {
    const outcome = await receiver.ingest(BINDING, descriptor(['codex_exec']), decodeOtlpJson('logs', mergeBodies(x1.bodies)), OBSERVED);
    expect(outcome.accepted).toBe(0);
    expect(outcome.rejectedBy).toEqual({ OTLP_PRODUCT_NOT_DECLARED: 20 });
  });

  it('two records alike in every field but their observed time are BOTH kept (F7)', async () => {
    const { body } = recordedJson(x1, isJsonReal);
    const rec = body.resourceLogs[0].scopeLogs[0].logRecords[0];
    const twin = JSON.parse(JSON.stringify(rec));
    twin.observedTimeUnixNano = (BigInt(rec.observedTimeUnixNano as string) + 1_000_000n).toString();
    body.resourceLogs[0].scopeLogs[0].logRecords.push(twin);
    expect(rec.timeUnixNano).toBe('0');
    const outcome = await receiver.ingest(BINDING, descriptor(['codex']), decodeOtlpJson('logs', body), OBSERVED);
    expect(outcome).toMatchObject({ records: 2, accepted: 2, duplicates: 0, rejected: 0 });
  });

  it('control: the same record sent twice is stored once and counted as a duplicate', async () => {
    const { body } = recordedJson(x1, isJsonReal);
    const rec = body.resourceLogs[0].scopeLogs[0].logRecords[0];
    body.resourceLogs[0].scopeLogs[0].logRecords.push(JSON.parse(JSON.stringify(rec)));
    const outcome = await receiver.ingest(BINDING, descriptor(['codex']), decodeOtlpJson('logs', body), OBSERVED);
    expect(outcome).toMatchObject({ records: 2, accepted: 1, duplicates: 1 });
  });

  it('never stores the email, account id, conversation id, host name or prompt marker it was sent (F13)', async () => {
    for (const run of RUNS) await receiver.ingest(BINDING, descriptor(['codex']), decodeOtlpJson('logs', mergeBodies(run.bodies)), OBSERVED);
    expect(inserts.length).toBe(6);
    const storedText = JSON.stringify(inserts.map((i) => i.payload));
    const sent = new Set<string>();
    for (const item of RUNS.flatMap((run) => run.items)) {
      for (const key of ['user.email', 'user.account_id', 'conversation.id', 'prompt', 'auth.header_name']) {
        const value = stringAt(item, key);
        if (value) sent.add(value);
      }
      const host = stringOf(item.resource.attributes.get('host.name')?.value);
      if (host) sent.add(host);
    }
    expect(sent.size).toBeGreaterThanOrEqual(5);
    for (const value of sent) expect(storedText).not.toContain(value);
    expect(storedText).not.toMatch(/@example\.invalid/);
  });
});

function stringOf(value: unknown): string | null {
  const v = value as { kind?: string; value?: unknown } | undefined;
  return v && v.kind === 'string' && typeof v.value === 'string' ? v.value : null;
}
function rfc3339(ns: bigint): string {
  const date = new Date(Number(ns / 1_000_000n));
  return `${date.toISOString().slice(0, 19)}.${(ns % 1_000_000_000n).toString().padStart(9, '0')}Z`;
}
function mergeBodies(bodies: JsonBody[]): JsonBody {
  return { resourceLogs: bodies.flatMap((b) => b.resourceLogs) };
}
