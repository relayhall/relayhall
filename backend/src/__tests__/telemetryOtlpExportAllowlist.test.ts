import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  applyTelemetryPolicy,
  type TelemetryTier0Record,
} from '../services/TelemetryPolicyEngine';
import {
  TELEMETRY_VALIDATOR_FIELD_SETS,
  validateTelemetryEnvelope,
} from '../utils/telemetryEnvelopeValidator';
import {
  resetTelemetryPepperCache,
  TELEMETRY_PSEUDONYM_DOMAINS,
  TELEMETRY_PSEUDONYM_PREFIX,
  telemetryPseudonym,
} from '../utils/telemetryPepper';
import { OTLP_ATTRIBUTE_PROFILE } from '../services/otlp/otlpTranslation';
import {
  EXPORTED_CERTIFIED_ATTRIBUTE_KEYS,
  EXPORTED_LOG_ATTRIBUTE_KEYS,
  EXPORTED_LOG_RECORD_TOP_LEVEL_KEYS,
  EXPORTED_RESOURCE_ATTRIBUTE_KEYS,
  EXPORTED_SCOPE_FIELD_KEYS,
  EXPORTED_WIRE_COORDINATE_COUNT,
  TELEMETRY_EXPORT_SCOPE_NAME,
  TELEMETRY_EXPORT_SCOPE_VERSION,
  buildOtlpLogsBody,
  isExportSafeModelId,
  type TelemetryExportItem,
} from '../utils/telemetryOtlpExport';
import { TelemetryOtlpExporter } from '../services/TelemetryOtlpExporter';
import type { TelemetryExportConfig } from '../utils/telemetryExportConfig';

const ACCOUNT = '00000000-0000-4000-8000-00000000acc7';
const CONNECTOR = '00000000-0000-4000-8000-0000000c0nn3';
const AGENT = '00000000-0000-4000-8000-00000000a63n';
const EVENT_ROW_ID = '11111111-1111-4111-8111-111111111111';
const OBSERVED_AT = new Date('2026-11-18T12:00:00.000Z');
const PEPPER_A = Buffer.alloc(32, 3).toString('base64');

const marker = (field: string): string => `MARKER${field.replace(/[^A-Za-z]/g, '')}`;

function activeExportConfig(overrides: Partial<TelemetryExportConfig> = {}): TelemetryExportConfig {
  return {
    active: true,
    enabled: true,
    url: new URL('https://collector.example.test/otlp/v1/logs'),
    destinationDigest: 'a1b2c3d4e5f6',
    headers: {},
    allowPrivateAddress: false,
    queueMax: 1000,
    batchSize: 100,
    intervalMs: 5000,
    timeoutMs: 5000,
    maxAgeMs: 300_000,
    maxAttempts: 3,
    ...overrides,
  };
}

interface HostileSurfaceCase {
  field: string;
  value: unknown;
  disposition: 'refused' | 'dropped' | 'pseudonym' | 'retained';
}

const HOSTILE_SURFACE_CASES: readonly HostileSurfaceCase[] = [
  { field: 'identity.user_id', value: `${marker('identityuser')}@example.com`, disposition: 'pseudonym' },
  { field: 'identity.tenant_id', value: marker('identitytenant'), disposition: 'dropped' },
  { field: 'identity.project_id', value: marker('identityproject'), disposition: 'dropped' },
  { field: 'identity.workspace_id', value: marker('identityworkspace'), disposition: 'dropped' },
  { field: 'source.instance_id', value: marker('sourceinstance'), disposition: 'pseudonym' },
  { field: 'source.adapter_version', value: marker('sourceadapterversion'), disposition: 'refused' },
  { field: 'source.mechanism', value: marker('sourcemechanism'), disposition: 'refused' },
  { field: 'source.support_level', value: marker('sourcesupport'), disposition: 'refused' },
  { field: 'source.last_verified', value: marker('sourceverified'), disposition: 'refused' },
  { field: 'source.raw_ref', value: marker('sourcerawref'), disposition: 'refused' },
  { field: 'correlation.trace_id', value: marker('correlationtrace'), disposition: 'refused' },
  { field: 'correlation.span_id', value: marker('correlationspan'), disposition: 'refused' },
  { field: 'correlation.parent_span_id', value: marker('correlationparent'), disposition: 'refused' },
  { field: 'correlation.conversation_id', value: marker('correlationconversation'), disposition: 'pseudonym' },
  { field: 'correlation.session_id', value: marker('correlationsession'), disposition: 'pseudonym' },
  { field: 'correlation.attempt_id', value: marker('correlationattempt'), disposition: 'pseudonym' },
  { field: 'correlation.request_id', value: marker('correlationrequest'), disposition: 'pseudonym' },
  { field: 'correlation.tool_call_id', value: marker('correlationtoolcall'), disposition: 'pseudonym' },
  { field: 'correlation.task_ids', value: [marker('correlationtaskids')], disposition: 'refused' },
  // Pseudonymized at Tier 0 but never on the outbound allowlist, so absent from the export.
  { field: 'correlation.parent_session_id', value: marker('correlationparentsession'), disposition: 'dropped' },
  { field: 'model.provider', value: `${marker('modelprovider')}@example.com`, disposition: 'refused' },
  { field: 'model.requested', value: 'claude-opus-5', disposition: 'retained' },
  { field: 'model.resolved', value: 'claude-opus-5-20260501', disposition: 'retained' },
  { field: 'model.operation', value: marker('modeloperation'), disposition: 'refused' },
  { field: 'model.reasoning_effort', value: marker('modelreasoningeffort'), disposition: 'refused' },
  { field: 'outcome.status', value: marker('outcomestatus'), disposition: 'refused' },
  { field: 'outcome.error_type', value: marker('outcomeerrortype'), disposition: 'retained' },
  { field: 'outcome.finish_reasons', value: [marker('outcomefinish')], disposition: 'refused' },
  { field: 'source.product', value: 'claude-code', disposition: 'retained' },
  { field: 'source.adapter', value: 'otlp', disposition: 'retained' },
  { field: 'usage.cost.amount', value: '0.01', disposition: 'retained' },
  { field: 'outcome.error_fingerprint', value: 'a'.repeat(64), disposition: 'refused' },
  { field: 'outcome.error_frames', value: ['at f (a.ts:1:1)'], disposition: 'refused' },
  { field: 'event_id', value: 'evt-0001', disposition: 'retained' },
  { field: 'stream_generation', value: 'gen-1', disposition: 'retained' },
  { field: 'phase', value: marker('phase'), disposition: 'refused' },
  { field: 'attributes', value: { 'gen_ai.prompt': marker('attributes') }, disposition: 'dropped' },
  { field: 'usage.cost.currency', value: marker('usagecostcurrency'), disposition: 'refused' },
  { field: 'usage.cost.basis', value: 'reconciled', disposition: 'refused' },
];

const EXTRA_UNKNOWN_FIELD_CASES: readonly { field: string; value: unknown }[] = [
  { field: 'prompt', value: 'SECRET_PROMPT_TEXT' },
  { field: 'body', value: 'SECRET_BODY_TEXT' },
  { field: 'filePath', value: '/etc/shadow' },
  { field: 'authorization', value: 'Bearer rh_live_secret_token' },
  { field: 'taskTitle', value: 'Confidential Board Task Title' },
];

function place(obj: Record<string, unknown>, field: string, value: unknown): void {
  const parts = field.split('.');
  let cursor = obj;
  for (const part of parts.slice(0, -1)) {
    cursor[part] = (cursor[part] as Record<string, unknown>) ?? {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
}

function makeBaseEnvelope(): Record<string, unknown> {
  return {
    schema_version: 'rh.ai.telemetry/1.0',
    event_id: 'evt-0001',
    kind: 'model_call',
    source: { product: 'claude-code', adapter: 'otlp' },
  };
}

function makeDirectTier0Item(overrides: Partial<TelemetryExportItem> = {}): TelemetryExportItem {
  const pseudonymA = telemetryPseudonym(TELEMETRY_PSEUDONYM_DOMAINS.sessionRef, 'sess-1');
  const pseudonymReq = telemetryPseudonym(TELEMETRY_PSEUDONYM_DOMAINS.reconciliationId, 'req-1');
  const pseudonymTool = telemetryPseudonym(TELEMETRY_PSEUDONYM_DOMAINS.toolCallId, 'tc-1');
  const pseudonymUser = telemetryPseudonym(TELEMETRY_PSEUDONYM_DOMAINS.emailAddress, 'alice@example.com');
  const pseudonymInst = telemetryPseudonym(TELEMETRY_PSEUDONYM_DOMAINS.instanceRef, 'inst-1');

  const record: TelemetryTier0Record = {
    schema_version: 'rh.ai.telemetry/1.1',
    event_id: 'evt-direct-1',
    observed_at: '2026-11-18T12:00:00.123456Z',
    occurred_at: '2026-11-18T11:59:59.987654Z',
    stream_generation: 'gen-1',
    source_sequence: '42',
    kind: 'model_call',
    phase: 'completed',
    source: {
      product: 'claude-code',
      instance_ref: pseudonymInst,
      adapter: 'otlp',
      adapter_version: '1.2.3',
      mechanism: 'push',
      support_level: 'supported',
      last_verified: '2026-11-01',
      raw_ref: 'rhraw/1:abc:def',
    },
    correlation: {
      trace_id: '0123456789abcdef0123456789abcdef',
      span_id: '0123456789abcdef',
      parent_span_id: 'fedcba9876543210',
      conversation_id: pseudonymA,
      session_id: pseudonymA,
      attempt_id: pseudonymA,
      request_id: pseudonymReq,
      tool_call_id: pseudonymTool,
    },
    model: {
      provider: 'anthropic',
      requested: 'openai/gpt-4o',
      resolved: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      operation: 'chat',
      reasoning_effort: 'medium',
    },
    usage: {
      input_tokens: 120,
      output_tokens: 45,
      cached_read_tokens: 10,
      cached_write_tokens: 5,
      reasoning_tokens: 20,
      tool_tokens: 3,
      requests: 1,
      cost: {
        amount: '0.0125',
        currency: 'USD',
        basis: 'provider',
      },
    },
    timing: {
      duration_ms: 850,
      queue_ms: 12,
      time_to_first_token_ms: 140,
      inter_token_ms: 8.5,
    },
    outcome: {
      status: 'ok',
      error_type: 'RateLimitError',
      finish_reasons: ['stop'],
    },
    context: {
      max_tokens: 200000,
      used_tokens: 4096,
      utilization: 0.02048,
      compaction_count: 1,
    },
    content: {
      policy_tier: 0,
      prompt_ref: null,
      response_ref: null,
      tool_input_ref: null,
      tool_output_ref: null,
      redactions: [
        { rule: 'attributes_denied_by_default', count: 2 },
        { rule: 'identifiers_pseudonymized', count: 1 },
        { rule: 'structural_labels_tier1_unavailable', count: 1 },
        { rule: 'content_references_tier0', count: 0 },
        { rule: 'fields_failed_tier0_shape', count: 0 },
      ],
    },
    attributes: {
      'tool.name': 'read_file',
      'agent.name': 'worker-1',
      'advisory.identity.user_id': pseudonymUser,
    },
    policy: {
      tier: 0,
      version: 'rh.telemetry.tier0/1.0',
      pepper_id: 'a',
    },
  };

  return {
    eventId: EVENT_ROW_ID,
    connectorId: CONNECTOR,
    accountId: ACCOUNT,
    agentId: AGENT,
    sourceProduct: 'claude-code',
    policyTier: 0,
    observedAt: record.observed_at,
    sessionRef: pseudonymA,
    record,
    attempt: 1,
    ...overrides,
  };
}

function attrMap(attrs: Array<{ key: string; value: Record<string, unknown> }>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const entry of attrs) {
    if ('stringValue' in entry.value) out[entry.key] = entry.value.stringValue;
    else if ('intValue' in entry.value) out[entry.key] = entry.value.intValue;
    else if ('doubleValue' in entry.value) out[entry.key] = entry.value.doubleValue;
    else out[entry.key] = entry.value;
  }
  return out;
}

describe('TW1d Outbound OTLP Export Allowlist (Q3 & Q5 Option A)', () => {
  beforeEach(() => {
    process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ a: PEPPER_A });
    process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 'a';
    resetTelemetryPepperCache();
  });

  afterAll(() => {
    delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
    delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
    resetTelemetryPepperCache();
  });

  describe('(1a) validateTelemetryEnvelope -> applyTelemetryPolicy -> buildOtlpLogsBody', () => {
    it('covers every field in telemetryTier0HostileSurface.test.ts and every extra unknown field', () => {
      const siblingPath = path.resolve(__dirname, 'telemetryTier0HostileSurface.test.ts');
      const siblingSource = fs.readFileSync(siblingPath, 'utf8');
      const covered = new Set(HOSTILE_SURFACE_CASES.map((c) => c.field));
      for (const m of siblingSource.matchAll(/\{\s*field:\s*'([^']+)'/g)) {
        expect(covered.has(m[1])).toBe(true);
      }

      for (const extra of EXTRA_UNKNOWN_FIELD_CASES) {
        const env = makeBaseEnvelope();
        env[extra.field] = extra.value;
        const validated = validateTelemetryEnvelope(env);
        expect(validated.ok).toBe(false);
      }
    });

    it('enforces refused, dropped, pseudonym, and all 8 exact retained key mappings', () => {
      const retainedExpected: Record<string, { key: string; val: unknown }> = {
        'model.requested': { key: 'gen_ai.request.model', val: 'claude-opus-5' },
        'model.resolved': { key: 'gen_ai.response.model', val: 'claude-opus-5-20260501' },
        'outcome.error_type': { key: 'rh.telemetry.outcome.error_type', val: 'MARKERoutcomeerrortype' },
        'source.product': { key: 'rh.telemetry.source.product', val: 'claude-code' },
        'source.adapter': { key: 'rh.telemetry.source.adapter', val: 'otlp' },
        'usage.cost.amount': { key: 'rh.telemetry.cost.amount', val: '0.01' },
        'event_id': { key: 'rh.telemetry.source_event_id', val: 'evt-0001' },
        'stream_generation': { key: 'rh.telemetry.stream_generation', val: 'gen-1' },
      };

      let retainedCount = 0;

      for (const tc of HOSTILE_SURFACE_CASES) {
        const env = makeBaseEnvelope();
        place(env, tc.field, tc.value);
        const validated = validateTelemetryEnvelope(env);
        if (tc.disposition === 'refused') {
          expect(validated.ok).toBe(false);
          continue;
        }
        expect(validated.ok).toBe(true);
        if (!validated.ok) continue;

        const policy = applyTelemetryPolicy(0, validated.envelope, { observedAt: OBSERVED_AT });
        const built = buildOtlpLogsBody([
          {
            eventId: EVENT_ROW_ID,
            connectorId: CONNECTOR,
            accountId: ACCOUNT,
            agentId: null,
            sourceProduct: validated.envelope.source.product,
            policyTier: 0,
            observedAt: policy.record.observed_at,
            sessionRef: policy.sessionRef,
            record: policy.record,
          },
        ]);

        expect(built.exportedCount).toBe(1);
        const json = JSON.stringify(built.body);
        const logRecord = built.body.resourceLogs[0].scopeLogs[0].logRecords[0];
        expect('body' in logRecord).toBe(false);

        if (tc.disposition === 'dropped' || tc.disposition === 'pseudonym') {
          expect(json).not.toContain('MARKER');
        }

        const lAttrs = attrMap(logRecord.attributes as Array<{ key: string; value: Record<string, unknown> }>);
        const rAttrs = attrMap(built.body.resourceLogs[0].resource.attributes as Array<{ key: string; value: Record<string, unknown> }>);

        if (tc.disposition === 'pseudonym') {
          const allVals = Object.values({ ...lAttrs, ...rAttrs }).filter((v): v is string => typeof v === 'string');
          expect(allVals.some((v) => v.startsWith(TELEMETRY_PSEUDONYM_PREFIX) && /^rhp_[A-Za-z0-9_-]{27}$/.test(v))).toBe(true);
        }

        if (tc.disposition === 'retained') {
          retainedCount += 1;
          const expected = retainedExpected[tc.field];
          expect(expected).toBeDefined();
          if (tc.field === 'source.product') {
            expect(rAttrs['service.name']).toBe(expected.val);
            expect(rAttrs['rh.telemetry.source.product']).toBe(expected.val);
          } else {
            expect(lAttrs[expected.key]).toBe(expected.val);
          }
        }
      }

      expect(retainedCount).toBe(8);
    });
  });

  describe('(1b) Direct-to-enqueue & direct-to-buildOtlpLogsBody hostile fixtures', () => {
    it('(i) blocks all three single-clause non-zero policy tier mutations independently (M-TW1D-2a/2b/2c)', () => {
      const baseItem = makeDirectTier0Item();
      const nonZeroFixtures: Array<{ label: string; make: () => TelemetryExportItem }> = [
        {
          label: 'binding policyTier !== 0',
          make: () => ({ ...makeDirectTier0Item(), policyTier: 1 }),
        },
        {
          label: 'record.policy.tier !== 0',
          make: () => {
            const itm = makeDirectTier0Item();
            itm.record.policy = { ...itm.record.policy, tier: 1 as unknown as 0 };
            return itm;
          },
        },
        {
          label: 'record.content.policy_tier !== 0',
          make: () => {
            const itm = makeDirectTier0Item();
            itm.record.content = { ...itm.record.content, policy_tier: 1 as unknown as 0 };
            return itm;
          },
        },
      ];

      expect(baseItem.policyTier).toBe(0);

      for (const f of nonZeroFixtures) {
        const directBuild = buildOtlpLogsBody([f.make()]);
        expect(directBuild.exportedCount).toBe(0);
        expect(directBuild.droppedNonTier0).toBe(1);
        expect(directBuild.body.resourceLogs).toEqual([]);

        const exporter = new TelemetryOtlpExporter({ getConfig: () => activeExportConfig() });
        exporter.enqueue(f.make());
        expect(exporter.queueSize()).toBe(0);
        expect(exporter.snapshotCounters().droppedNonTier0Total).toBe(1);
      }
    });

    it('(ii-iv) drops smuggled fields, LogRecord.body, raw_ref, error_fingerprint, uncertified attributes, and non-rhp advisory user_id (M-TW1D-3/4/5)', async () => {
      const hostile = makeDirectTier0Item();
      const mutable = hostile.record as unknown as Record<string, unknown>;
      mutable.prompt = 'SECRET_PROMPT_MARKER';
      mutable.body = 'SECRET_BODY_MARKER';
      mutable.filePath = '/etc/shadow';
      mutable.authorization = 'Bearer rh_live_secret';
      mutable.taskTitle = 'Confidential Task Title';
      hostile.record.source.raw_ref = 'rhr_blob_leak';
      (hostile.record.outcome as Record<string, unknown>).error_fingerprint = 'deadbeef';
      hostile.record.attributes = {
        'tool.name': 'read_file',
        'custom.leak': 'LEAK_VALUE',
        'advisory.identity.user_id': 'alice@example.com',
      };

      const built = buildOtlpLogsBody([hostile]);
      expect(built.exportedCount).toBe(1);
      const wireJson = JSON.stringify(built.body);
      expect(wireJson).not.toContain('SECRET_PROMPT_MARKER');
      expect(wireJson).not.toContain('SECRET_BODY_MARKER');
      expect(wireJson).not.toContain('/etc/shadow');
      expect(wireJson).not.toContain('rh_live_secret');
      expect(wireJson).not.toContain('Confidential Task Title');
      expect(wireJson).not.toContain('rhr_blob_leak');
      expect(wireJson).not.toContain('deadbeef');
      expect(wireJson).not.toContain('custom.leak');
      expect(wireJson).not.toContain('LEAK_VALUE');
      expect(wireJson).not.toContain('alice@example.com');

      const logRecord = built.body.resourceLogs[0].scopeLogs[0].logRecords[0];
      expect('body' in logRecord).toBe(false);
      const map = attrMap(logRecord.attributes as Array<{ key: string; value: Record<string, unknown> }>);
      expect(map['rh.cert.tool.name']).toBe('read_file');
      expect(map['rh.cert.advisory.identity.user_id']).toBeUndefined();

      let sentJson = '';
      const exporter = new TelemetryOtlpExporter({
        getConfig: () => activeExportConfig(),
        transport: {
          async send(req) {
            sentJson = req.bodyJson;
            return { ok: true, status: 200 };
          },
        },
      });
      exporter.enqueue(hostile);
      await exporter.flush();
      expect(sentJson).not.toContain('LEAK_VALUE');
      expect(sentJson).not.toContain('alice@example.com');
      expect(sentJson).not.toContain('SECRET_PROMPT_MARKER');
    });

    it('(v) enforces isExportSafeModelId across safe vendor/Bedrock IDs and drops 5 path-shaped attacks incl. C:/notes.txt (M-TW1D-9/15)', async () => {
      expect(isExportSafeModelId('openai/gpt-4o')).toBe(true);
      expect(isExportSafeModelId('anthropic.claude-3-5:v1')).toBe(true);
      expect(isExportSafeModelId('anthropic.claude-3-5-sonnet-20241022-v2:0')).toBe(true);
      expect(isExportSafeModelId('us.anthropic.claude-3-7-sonnet-20250219-v1:0')).toBe(true);

      const badModels = [
        '/etc/shadow',
        'home/alice/acme-secret-repo/.env',
        'C:/Users/alice/notes.txt',
        'C:/notes.txt',
        '.env',
      ];
      for (const bad of badModels) {
        expect(isExportSafeModelId(bad)).toBe(false);
      }

      const items = badModels.map((bad, idx) => {
        const item = makeDirectTier0Item({ eventId: `00000000-0000-4000-8000-00000000000${idx}` });
        item.record.model = {
          provider: 'anthropic',
          requested: bad,
          resolved: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
          operation: 'chat',
        };
        return item;
      });

      const exporter = new TelemetryOtlpExporter({
        getConfig: () => activeExportConfig(),
        transport: {
          async send(req) {
            for (const bad of badModels) {
              expect(req.bodyJson).not.toContain(bad);
            }
            expect(req.bodyJson).toContain('anthropic.claude-3-5-sonnet-20241022-v2:0');
            return { ok: true, status: 204 };
          },
        },
      });
      for (const itm of items) exporter.enqueue(itm);
      await exporter.flush();
      expect(exporter.snapshotCounters().droppedExportShapeTotal).toBe(5);
    });

    it('(vi-vii) drops 8-hex parent_span_id, emits strictly the 73-coordinate closed allowlist, and checks completeness', () => {
      expect(EXPORTED_WIRE_COORDINATE_COUNT).toBe(73);

      const full = makeDirectTier0Item();
      const shortParent = makeDirectTier0Item();
      shortParent.record.correlation.parent_span_id = 'deadbeef';

      const built = buildOtlpLogsBody([full, shortParent]);
      expect(built.exportedCount).toBe(2);
      expect(built.droppedExportShape).toBe(0);

      const rl = built.body.resourceLogs[0];
      expect(rl.scopeLogs[0].scope.name).toBe(TELEMETRY_EXPORT_SCOPE_NAME);
      expect(rl.scopeLogs[0].scope.version).toBe(TELEMETRY_EXPORT_SCOPE_VERSION);

      const resKeys = rl.resource.attributes.map((a) => a.key);
      expect(new Set(resKeys)).toEqual(new Set(EXPORTED_RESOURCE_ATTRIBUTE_KEYS));

      const lrFull = rl.scopeLogs[0].logRecords[0];
      const lrShort = rl.scopeLogs[0].logRecords[1];

      for (const k of Object.keys(lrFull)) {
        if (k !== 'attributes') {
          expect(EXPORTED_LOG_RECORD_TOP_LEVEL_KEYS).toContain(k);
        }
      }
      for (const k of EXPORTED_LOG_RECORD_TOP_LEVEL_KEYS) {
        expect(lrFull).toHaveProperty(k);
      }

      const fullLogKeys = lrFull.attributes.map((a) => a.key);
      expect(new Set(fullLogKeys)).toEqual(new Set(EXPORTED_LOG_ATTRIBUTE_KEYS));
      expect(fullLogKeys.length).toBe(EXPORTED_LOG_ATTRIBUTE_KEYS.length);

      const shortAttrMap = attrMap(lrShort.attributes as Array<{ key: string; value: Record<string, unknown> }>);
      expect(shortAttrMap['rh.telemetry.correlation.parent_span_id']).toBeUndefined();

      for (const key of OTLP_ATTRIBUTE_PROFILE.keys()) {
        expect(EXPORTED_CERTIFIED_ATTRIBUTE_KEYS).toContain(key);
      }
      expect(EXPORTED_SCOPE_FIELD_KEYS.length).toBe(2);

      type ExportFieldDisposition =
        | { status: 'exported'; wireKeys: readonly string[] }
        | { status: 'excluded'; reason: string };

      const REDACTION_WIRE_KEYS = [
        'rh.telemetry.redactions.attributes_denied_by_default',
        'rh.telemetry.redactions.identifiers_pseudonymized',
        'rh.telemetry.redactions.structural_labels_tier1_unavailable',
        'rh.telemetry.redactions.content_references_tier0',
        'rh.telemetry.redactions.fields_failed_tier0_shape',
      ] as const;

      const VALIDATOR_EXPORT_CLASSIFICATION: Readonly<Record<string, ExportFieldDisposition>> = {
        schema_version: { status: 'exported', wireKeys: ['rh.telemetry.schema_version'] },
        event_id: { status: 'exported', wireKeys: ['rh.telemetry.source_event_id'] },
        observed_at: { status: 'exported', wireKeys: ['observedTimeUnixNano'] },
        occurred_at: { status: 'exported', wireKeys: ['timeUnixNano'] },
        stream_generation: { status: 'exported', wireKeys: ['rh.telemetry.stream_generation'] },
        source_sequence: { status: 'exported', wireKeys: ['rh.telemetry.source_sequence'] },
        kind: { status: 'exported', wireKeys: ['rh.telemetry.kind'] },
        phase: { status: 'exported', wireKeys: ['rh.telemetry.phase'] },
        source: { status: 'excluded', reason: 'nested block classified via source.* leaves' },
        identity: { status: 'excluded', reason: 'nested block classified via identity.* leaves' },
        correlation: { status: 'excluded', reason: 'nested block classified via correlation.* leaves' },
        model: { status: 'excluded', reason: 'nested block classified via model.* leaves' },
        usage: { status: 'excluded', reason: 'nested block classified via usage.* leaves' },
        timing: { status: 'excluded', reason: 'nested block classified via timing.* leaves' },
        outcome: { status: 'excluded', reason: 'nested block classified via outcome.* leaves' },
        context: { status: 'excluded', reason: 'nested block classified via context.* leaves' },
        content: { status: 'excluded', reason: 'nested block classified via content.* leaves' },
        attributes: { status: 'excluded', reason: 'closed 3-key certified map EXPORTED_CERTIFIED_ATTRIBUTE_KEYS' },
        'source.product': { status: 'exported', wireKeys: ['service.name', 'rh.telemetry.source.product'] },
        'source.instance_id': { status: 'exported', wireKeys: ['rh.telemetry.source.instance_ref'] },
        'source.adapter': { status: 'exported', wireKeys: ['rh.telemetry.source.adapter'] },
        'source.adapter_version': { status: 'exported', wireKeys: ['rh.telemetry.source.adapter_version'] },
        'source.mechanism': { status: 'exported', wireKeys: ['rh.telemetry.source.mechanism'] },
        'source.support_level': { status: 'exported', wireKeys: ['rh.telemetry.source.support_level'] },
        'source.last_verified': { status: 'exported', wireKeys: ['rh.telemetry.source.last_verified'] },
        'source.raw_ref': { status: 'excluded', reason: 'refused at ingest; telemetry_raw_blobs never exported' },
        'identity.tenant_id': { status: 'excluded', reason: 'Tier-1 structural label dropped at Tier 0' },
        'identity.user_id': { status: 'exported', wireKeys: ['rh.cert.advisory.identity.user_id'] },
        'identity.project_id': { status: 'excluded', reason: 'Tier-1 structural label dropped at Tier 0' },
        'identity.workspace_id': { status: 'excluded', reason: 'Tier-1 structural label dropped at Tier 0' },
        'correlation.trace_id': { status: 'exported', wireKeys: ['traceId'] },
        'correlation.span_id': { status: 'exported', wireKeys: ['spanId'] },
        'correlation.parent_span_id': { status: 'exported', wireKeys: ['rh.telemetry.correlation.parent_span_id'] },
        'correlation.conversation_id': { status: 'exported', wireKeys: ['rh.telemetry.correlation.conversation_id'] },
        'correlation.session_id': { status: 'exported', wireKeys: ['rh.telemetry.correlation.session_id'] },
        'correlation.attempt_id': { status: 'exported', wireKeys: ['rh.telemetry.correlation.attempt_id'] },
        'correlation.request_id': { status: 'exported', wireKeys: ['rh.telemetry.correlation.request_id'] },
        'correlation.tool_call_id': { status: 'exported', wireKeys: ['rh.telemetry.correlation.tool_call_id'] },
        // 1.2 (telemetry design v3 section 4.1): neither joins the closed outbound allowlist.
        'correlation.task_ids': { status: 'excluded', reason: 'Board Task ids, admitted by the attribution gate and linked in session_task_links; never exported outbound' },
        'correlation.parent_session_id': { status: 'excluded', reason: 'A session-domain pseudonym of the parent session (1.2); not on the closed outbound allowlist' },
        'model.provider': { status: 'exported', wireKeys: ['gen_ai.system'] },
        'model.requested': { status: 'exported', wireKeys: ['gen_ai.request.model'] },
        'model.resolved': { status: 'exported', wireKeys: ['gen_ai.response.model'] },
        'model.operation': { status: 'exported', wireKeys: ['gen_ai.operation.name'] },
        'model.reasoning_effort': { status: 'exported', wireKeys: ['rh.telemetry.model.reasoning_effort'] },
        'usage.input_tokens': { status: 'exported', wireKeys: ['gen_ai.usage.input_tokens'] },
        'usage.output_tokens': { status: 'exported', wireKeys: ['gen_ai.usage.output_tokens'] },
        'usage.cached_read_tokens': { status: 'exported', wireKeys: ['rh.telemetry.usage.cached_read_tokens'] },
        'usage.cached_write_tokens': { status: 'exported', wireKeys: ['rh.telemetry.usage.cached_write_tokens'] },
        'usage.reasoning_tokens': { status: 'exported', wireKeys: ['rh.telemetry.usage.reasoning_tokens'] },
        'usage.tool_tokens': { status: 'exported', wireKeys: ['rh.telemetry.usage.tool_tokens'] },
        'usage.requests': { status: 'exported', wireKeys: ['rh.telemetry.usage.requests'] },
        'usage.cost': { status: 'excluded', reason: 'nested block classified via usage.cost.* leaves' },
        'usage.cost.amount': { status: 'exported', wireKeys: ['rh.telemetry.cost.amount'] },
        'usage.cost.currency': { status: 'exported', wireKeys: ['rh.telemetry.cost.currency'] },
        'usage.cost.basis': { status: 'exported', wireKeys: ['rh.telemetry.cost.basis'] },
        'timing.duration_ms': { status: 'exported', wireKeys: ['rh.telemetry.timing.duration_ms'] },
        'timing.queue_ms': { status: 'exported', wireKeys: ['rh.telemetry.timing.queue_ms'] },
        'timing.time_to_first_token_ms': { status: 'exported', wireKeys: ['rh.telemetry.timing.time_to_first_token_ms'] },
        'timing.inter_token_ms': { status: 'exported', wireKeys: ['rh.telemetry.timing.inter_token_ms'] },
        'outcome.status': { status: 'exported', wireKeys: ['rh.telemetry.outcome.status', 'severityNumber', 'severityText'] },
        'outcome.error_type': { status: 'exported', wireKeys: ['rh.telemetry.outcome.error_type'] },
        'outcome.finish_reasons': { status: 'exported', wireKeys: ['rh.telemetry.outcome.finish_reasons'] },
        'outcome.error_fingerprint': { status: 'excluded', reason: 'permanently withdrawn and refused (TEL-A1)' },
        'outcome.error_frames': { status: 'excluded', reason: 'withdrawn with error_fingerprint (TEL-A1)' },
        'context.max_tokens': { status: 'exported', wireKeys: ['rh.telemetry.context.max_tokens'] },
        'context.used_tokens': { status: 'exported', wireKeys: ['rh.telemetry.context.used_tokens'] },
        'context.utilization': { status: 'exported', wireKeys: ['rh.telemetry.context.utilization'] },
        'context.compaction_count': { status: 'exported', wireKeys: ['rh.telemetry.context.compaction_count'] },
        'content.policy_tier': { status: 'exported', wireKeys: ['rh.telemetry.content.policy_tier'] },
        'content.prompt_ref': { status: 'excluded', reason: 'Tier-1/2 content reference unavailable/dropped at Tier 0' },
        'content.response_ref': { status: 'excluded', reason: 'Tier-1/2 content reference unavailable/dropped at Tier 0' },
        'content.tool_input_ref': { status: 'excluded', reason: 'Tier-1/2 content reference unavailable/dropped at Tier 0' },
        'content.tool_output_ref': { status: 'excluded', reason: 'Tier-1/2 content reference unavailable/dropped at Tier 0' },
        'content.redactions': { status: 'exported', wireKeys: REDACTION_WIRE_KEYS },
      };

      const TIER0_RECORD_EXPORT_CLASSIFICATION: Readonly<Record<string, ExportFieldDisposition>> = {
        schema_version: VALIDATOR_EXPORT_CLASSIFICATION.schema_version,
        event_id: VALIDATOR_EXPORT_CLASSIFICATION.event_id,
        observed_at: VALIDATOR_EXPORT_CLASSIFICATION.observed_at,
        occurred_at: VALIDATOR_EXPORT_CLASSIFICATION.occurred_at,
        stream_generation: VALIDATOR_EXPORT_CLASSIFICATION.stream_generation,
        source_sequence: VALIDATOR_EXPORT_CLASSIFICATION.source_sequence,
        kind: VALIDATOR_EXPORT_CLASSIFICATION.kind,
        phase: VALIDATOR_EXPORT_CLASSIFICATION.phase,
        'source.product': VALIDATOR_EXPORT_CLASSIFICATION['source.product'],
        'source.instance_ref': { status: 'exported', wireKeys: ['rh.telemetry.source.instance_ref'] },
        'source.adapter': VALIDATOR_EXPORT_CLASSIFICATION['source.adapter'],
        'source.adapter_version': VALIDATOR_EXPORT_CLASSIFICATION['source.adapter_version'],
        'source.mechanism': VALIDATOR_EXPORT_CLASSIFICATION['source.mechanism'],
        'source.support_level': VALIDATOR_EXPORT_CLASSIFICATION['source.support_level'],
        'source.last_verified': VALIDATOR_EXPORT_CLASSIFICATION['source.last_verified'],
        'source.raw_ref': VALIDATOR_EXPORT_CLASSIFICATION['source.raw_ref'],
        correlation: { status: 'excluded', reason: 'Record map classified exhaustively via correlation.* above' },
        model: { status: 'excluded', reason: 'Record map classified exhaustively via model.* above' },
        usage: { status: 'excluded', reason: 'Record map classified exhaustively via usage.* above' },
        timing: { status: 'excluded', reason: 'Record map classified exhaustively via timing.* above' },
        outcome: { status: 'excluded', reason: 'Record map classified exhaustively via outcome.* above' },
        context: { status: 'excluded', reason: 'Record map classified exhaustively via context.* above' },
        'content.policy_tier': VALIDATOR_EXPORT_CLASSIFICATION['content.policy_tier'],
        'content.prompt_ref': VALIDATOR_EXPORT_CLASSIFICATION['content.prompt_ref'],
        'content.response_ref': VALIDATOR_EXPORT_CLASSIFICATION['content.response_ref'],
        'content.tool_input_ref': VALIDATOR_EXPORT_CLASSIFICATION['content.tool_input_ref'],
        'content.tool_output_ref': VALIDATOR_EXPORT_CLASSIFICATION['content.tool_output_ref'],
        'content.redactions': VALIDATOR_EXPORT_CLASSIFICATION['content.redactions'],
        attributes: { status: 'excluded', reason: 'Record map filtered by closed 3-key EXPORTED_CERTIFIED_ATTRIBUTE_KEYS' },
        'policy.tier': { status: 'exported', wireKeys: ['rh.telemetry.policy.tier'] },
        'policy.version': { status: 'exported', wireKeys: ['rh.telemetry.policy.version'] },
        'policy.pepper_id': { status: 'exported', wireKeys: ['rh.telemetry.policy.pepper_id'] },
      };

      const ALL_ALLOWED_WIRE_KEYS = new Set<string>([
        ...EXPORTED_RESOURCE_ATTRIBUTE_KEYS,
        ...EXPORTED_SCOPE_FIELD_KEYS,
        ...EXPORTED_LOG_RECORD_TOP_LEVEL_KEYS,
        ...EXPORTED_LOG_ATTRIBUTE_KEYS,
      ]);

      const flattenValidatorLeaves = (): string[] => [
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.topLevel()),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.source()).map((k) => `source.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.identity()).map((k) => `identity.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.correlation()).map((k) => `correlation.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.model()).map((k) => `model.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.usage()).map((k) => `usage.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.cost()).map((k) => `usage.cost.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.outcome()).map((k) => `outcome.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.timing()).map((k) => `timing.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.context()).map((k) => `context.${k}`),
        ...Array.from(TELEMETRY_VALIDATOR_FIELD_SETS.content()).map((k) => `content.${k}`),
      ];

      const flattenTier0InterfaceLeaves = (engineSource: string): string[] => {
        const file = ts.createSourceFile('TelemetryPolicyEngine.ts', engineSource, ts.ScriptTarget.Latest, true);
        const out: string[] = [];
        const walkMembers = (prefix: string, members: ts.NodeArray<ts.TypeElement>): void => {
          for (const member of members) {
            if (!ts.isPropertySignature(member) || !member.name) continue;
            const name = member.name.getText(file).replace(/^['"]|['"]$/g, '');
            const leafPath = prefix ? `${prefix}.${name}` : name;
            if (member.type && ts.isTypeLiteralNode(member.type)) {
              walkMembers(leafPath, member.type.members);
            } else {
              out.push(leafPath);
            }
          }
        };
        const visit = (node: ts.Node): void => {
          if (ts.isInterfaceDeclaration(node) && node.name.text === 'TelemetryTier0Record') {
            walkMembers('', node.members);
          }
          ts.forEachChild(node, visit);
        };
        visit(file);
        return out;
      };

      const validatorLeaves = flattenValidatorLeaves();
      const missingValidator = validatorLeaves.filter((f) => !(f in VALIDATOR_EXPORT_CLASSIFICATION));
      const staleValidator = Object.keys(VALIDATOR_EXPORT_CLASSIFICATION).filter((f) => !validatorLeaves.includes(f));
      expect(missingValidator).toEqual([]);
      expect(staleValidator).toEqual([]);

      const policySourcePath = path.resolve(__dirname, '../services/TelemetryPolicyEngine.ts');
      const policySource = fs.readFileSync(policySourcePath, 'utf8');
      const tier0Leaves = flattenTier0InterfaceLeaves(policySource);
      expect(tier0Leaves.length).toBeGreaterThan(20);
      const missingTier0 = tier0Leaves.filter((f) => !(f in TIER0_RECORD_EXPORT_CLASSIFICATION));
      const staleTier0 = Object.keys(TIER0_RECORD_EXPORT_CLASSIFICATION).filter((f) => !tier0Leaves.includes(f));
      expect(missingTier0).toEqual([]);
      expect(staleTier0).toEqual([]);

      for (const map of [VALIDATOR_EXPORT_CLASSIFICATION, TIER0_RECORD_EXPORT_CLASSIFICATION]) {
        for (const [leaf, entry] of Object.entries(map)) {
          if (entry.status === 'exported') {
            expect(entry.wireKeys.length).toBeGreaterThan(0);
            for (const wk of entry.wireKeys) {
              expect(ALL_ALLOWED_WIRE_KEYS.has(wk)).toBe(true);
            }
          } else {
            expect(entry.reason.length).toBeGreaterThan(10);
          }
          expect(leaf.length).toBeGreaterThan(0);
        }
      }

      // Self-red proof: adding an unclassified field to ANY validator set or TelemetryTier0Record fails immediately.
      for (const [setName, getter] of Object.entries(TELEMETRY_VALIDATOR_FIELD_SETS)) {
        const set = getter() as Set<string>;
        set.add('unclassified_prompt_blob');
        try {
          const unclassified = flattenValidatorLeaves().filter((f) => !(f in VALIDATOR_EXPORT_CLASSIFICATION));
          expect(unclassified.length).toBeGreaterThan(0);
          expect(unclassified.some((f) => f.endsWith('unclassified_prompt_blob'))).toBe(true);
        } finally {
          set.delete('unclassified_prompt_blob');
        }
        void setName;
      }

      const mutatedPolicySource = policySource.replace(
        'export interface TelemetryTier0Record {',
        'export interface TelemetryTier0Record {\n  unclassified_blob_ref?: string | null;',
      );
      const mutatedTier0Missing = flattenTier0InterfaceLeaves(mutatedPolicySource).filter(
        (f) => !(f in TIER0_RECORD_EXPORT_CLASSIFICATION),
      );
      expect(mutatedTier0Missing).toEqual(['unclassified_blob_ref']);
    });
  });
});
