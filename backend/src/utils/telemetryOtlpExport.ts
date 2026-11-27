/**
 * telemetryOtlpExport — Pure, allowlist-only OTLP/HTTP JSON mapper (RH-TW1d,
 * card `097c9b79`, owner rulings `E742` & `E943` Q1-Q5 Option A).
 *
 * Zero I/O, zero object spreading of untrusted or nested blocks, zero
 * `LogRecord.body`, zero `telemetry_raw_blobs`, and closed 3-key `rh.cert.*`
 * certified attributes.
 *
 * Exports exactly the 73 enumerated Tier-0 coordinates (§3.2 Tables A-E):
 *   - 6 Resource.attributes
 *   - 2 InstrumentationScope constants
 *   - 6 LogRecord top-level fields (body strictly omitted)
 *   - 59 LogRecord.attributes (47 core + 9 policy/redaction + 3 rh.cert.*)
 */
import {
  TELEMETRY_ENVELOPE_ACCEPTED_MAJORS,
  TELEMETRY_ENVELOPE_KINDS,
  TELEMETRY_ENVELOPE_PHASES,
  TELEMETRY_INGESTIBLE_COST_BASES,
  TELEMETRY_MODEL_OPERATIONS,
  TELEMETRY_OUTCOME_STATUSES,
  TELEMETRY_REASONING_EFFORTS,
  TELEMETRY_SOURCE_MECHANISMS,
  TELEMETRY_SUPPORT_LEVELS,
} from '../types/TelemetryEnvelope';
import {
  TELEMETRY_TIER0_POLICY_VERSION,
  type TelemetryTier0Record,
} from '../services/TelemetryPolicyEngine';
import {
  CORRELATION_ID_RE,
  EXCEPTION_TYPE_RE,
  PRODUCT_RE,
  TELEMETRY_FINISH_REASONS,
  VERSION_RE,
  parseTelemetrySchemaVersion,
} from './telemetryEnvelopeValidator';
import { isTelemetryPseudonym } from './telemetryPepper';

export const TELEMETRY_EXPORT_SCOPE_NAME = 'relayhall.telemetry.export';
export const TELEMETRY_EXPORT_SCOPE_VERSION = '1.1';

/** Export-side model path-shape guard (Q5 Option A). */
export const EXPORT_MODEL_ID_RE =
  /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,79}(\/[A-Za-z0-9][A-Za-z0-9._:+-]{0,59})?$/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//;

const TRACE_ID_32_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_16_RE = /^[0-9a-f]{16}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DECIMAL_STRING_RE = /^\d{1,20}(\.\d{1,12})?$/;
const SOURCE_SEQUENCE_DIGITS_RE = /^\d{1,38}$/;
const CERTIFIED_NAME_RE = /^[A-Za-z0-9_.:\-]{1,64}$/;
const RFC3339_FRAC_RE = /\.(\d{1,9})(?:Z|[+-]\d{2}:\d{2})$/;

const KIND_SET = new Set<string>(TELEMETRY_ENVELOPE_KINDS);
const PHASE_SET = new Set<string>(TELEMETRY_ENVELOPE_PHASES);
const MECHANISM_SET = new Set<string>(TELEMETRY_SOURCE_MECHANISMS);
const SUPPORT_SET = new Set<string>(TELEMETRY_SUPPORT_LEVELS);
const MODEL_OP_SET = new Set<string>(TELEMETRY_MODEL_OPERATIONS);
const REASONING_EFFORT_SET = new Set<string>(TELEMETRY_REASONING_EFFORTS);
const COST_BASIS_SET = new Set<string>(TELEMETRY_INGESTIBLE_COST_BASES);
const OUTCOME_STATUS_SET = new Set<string>(TELEMETRY_OUTCOME_STATUSES);
const FINISH_REASON_SET = new Set<string>(TELEMETRY_FINISH_REASONS);

const REDACTION_RULE_TO_ATTRIBUTE: ReadonlyArray<readonly [string, string]> = [
  ['attributes_denied_by_default', 'rh.telemetry.redactions.attributes_denied_by_default'],
  ['identifiers_pseudonymized', 'rh.telemetry.redactions.identifiers_pseudonymized'],
  ['structural_labels_tier1_unavailable', 'rh.telemetry.redactions.structural_labels_tier1_unavailable'],
  ['content_references_tier0', 'rh.telemetry.redactions.content_references_tier0'],
  ['fields_failed_tier0_shape', 'rh.telemetry.redactions.fields_failed_tier0_shape'],
] as const;

export const EXPORTED_CERTIFIED_ATTRIBUTE_KEYS = [
  'tool.name',
  'agent.name',
  'advisory.identity.user_id',
] as const;

export const EXPORTED_RESOURCE_ATTRIBUTE_KEYS = [
  'service.name',
  'rh.telemetry.source.product',
  'rh.telemetry.connector_id',
  'rh.telemetry.account_id',
  'rh.telemetry.agent_id',
  'rh.telemetry.policy_tier',
] as const;

export const EXPORTED_SCOPE_FIELD_KEYS = [
  'scope.name',
  'scope.version',
] as const;

export const EXPORTED_LOG_RECORD_TOP_LEVEL_KEYS = [
  'timeUnixNano',
  'observedTimeUnixNano',
  'severityNumber',
  'severityText',
  'traceId',
  'spanId',
] as const;

export const EXPORTED_LOG_ATTRIBUTE_KEYS = [
  'rh.telemetry.event_id',
  'rh.telemetry.source_event_id',
  'rh.telemetry.schema_version',
  'rh.telemetry.kind',
  'rh.telemetry.phase',
  'rh.telemetry.stream_generation',
  'rh.telemetry.source_sequence',
  'rh.telemetry.session_ref',
  'rh.telemetry.export.attempt',
  'rh.telemetry.source.adapter',
  'rh.telemetry.source.adapter_version',
  'rh.telemetry.source.mechanism',
  'rh.telemetry.source.support_level',
  'rh.telemetry.source.last_verified',
  'rh.telemetry.source.instance_ref',
  'rh.telemetry.correlation.parent_span_id',
  'rh.telemetry.correlation.conversation_id',
  'rh.telemetry.correlation.session_id',
  'rh.telemetry.correlation.attempt_id',
  'rh.telemetry.correlation.request_id',
  'rh.telemetry.correlation.tool_call_id',
  'gen_ai.system',
  'gen_ai.request.model',
  'gen_ai.response.model',
  'gen_ai.operation.name',
  'rh.telemetry.model.reasoning_effort',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'rh.telemetry.usage.cached_read_tokens',
  'rh.telemetry.usage.cached_write_tokens',
  'rh.telemetry.usage.reasoning_tokens',
  'rh.telemetry.usage.tool_tokens',
  'rh.telemetry.usage.requests',
  'rh.telemetry.cost.amount',
  'rh.telemetry.cost.currency',
  'rh.telemetry.cost.basis',
  'rh.telemetry.timing.duration_ms',
  'rh.telemetry.timing.queue_ms',
  'rh.telemetry.timing.time_to_first_token_ms',
  'rh.telemetry.timing.inter_token_ms',
  'rh.telemetry.context.max_tokens',
  'rh.telemetry.context.used_tokens',
  'rh.telemetry.context.utilization',
  'rh.telemetry.context.compaction_count',
  'rh.telemetry.outcome.status',
  'rh.telemetry.outcome.error_type',
  'rh.telemetry.outcome.finish_reasons',
  'rh.telemetry.content.policy_tier',
  'rh.telemetry.policy.tier',
  'rh.telemetry.policy.version',
  'rh.telemetry.policy.pepper_id',
  'rh.telemetry.redactions.attributes_denied_by_default',
  'rh.telemetry.redactions.identifiers_pseudonymized',
  'rh.telemetry.redactions.structural_labels_tier1_unavailable',
  'rh.telemetry.redactions.content_references_tier0',
  'rh.telemetry.redactions.fields_failed_tier0_shape',
  'rh.cert.tool.name',
  'rh.cert.agent.name',
  'rh.cert.advisory.identity.user_id',
] as const;

export const EXPORTED_WIRE_COORDINATE_COUNT =
  EXPORTED_RESOURCE_ATTRIBUTE_KEYS.length +
  EXPORTED_SCOPE_FIELD_KEYS.length +
  EXPORTED_LOG_RECORD_TOP_LEVEL_KEYS.length +
  EXPORTED_LOG_ATTRIBUTE_KEYS.length;

export type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: Array<{ stringValue: string }> } };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpLogRecord {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: 9 | 13 | 17;
  severityText: 'INFO' | 'WARN' | 'ERROR';
  traceId?: string;
  spanId?: string;
  attributes: OtlpKeyValue[];
}

export interface OtlpResourceLogs {
  resource: {
    attributes: OtlpKeyValue[];
  };
  scopeLogs: Array<{
    scope: {
      name: typeof TELEMETRY_EXPORT_SCOPE_NAME;
      version: typeof TELEMETRY_EXPORT_SCOPE_VERSION;
    };
    logRecords: OtlpLogRecord[];
  }>;
}

export interface OtlpLogsExportRequest {
  resourceLogs: OtlpResourceLogs[];
}

export interface TelemetryExportItem {
  eventId: string;
  connectorId: string;
  accountId: string;
  agentId: string | null;
  sourceProduct: string;
  policyTier: number;
  observedAt: string;
  sessionRef: string | null;
  record: TelemetryTier0Record;
  attempt?: number;
  enqueuedAtMs?: number;
}

export interface OtlpBuildResult {
  body: OtlpLogsExportRequest;
  exportedCount: number;
  droppedNonTier0: number;
  droppedExportShape: number;
}

/** Matches private `checkNumber` in telemetryEnvelopeValidator.ts for non-negative values. */
export function isTelemetryNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Export-side model path-shape tightening (`Q5 Option A`). */
export function isExportSafeModelId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 80) return false;
  if (WINDOWS_DRIVE_PREFIX_RE.test(value)) return false;
  return EXPORT_MODEL_ID_RE.test(value);
}

function kvText(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: value } };
}

function kvCount(key: string, value: number): OtlpKeyValue {
  return { key, value: { intValue: String(value) } };
}

function kvQuantity(key: string, value: number): OtlpKeyValue {
  return Number.isSafeInteger(value)
    ? { key, value: { intValue: String(value) } }
    : { key, value: { doubleValue: value } };
}

function kvTexts(key: string, values: readonly string[]): OtlpKeyValue {
  return {
    key,
    value: {
      arrayValue: {
        values: values.map((entry) => ({ stringValue: entry })),
      },
    },
  };
}

function pushRegexText(
  out: OtlpKeyValue[],
  key: string,
  value: unknown,
  re: RegExp,
): void {
  if (typeof value === 'string' && re.test(value)) {
    out.push(kvText(key, value));
  }
}

function pushEnumText(
  out: OtlpKeyValue[],
  key: string,
  value: unknown,
  allowed: ReadonlySet<string>,
): void {
  if (typeof value === 'string' && allowed.has(value)) {
    out.push(kvText(key, value));
  }
}

function pushQuantity(out: OtlpKeyValue[], key: string, value: unknown): void {
  if (isTelemetryNonNegativeNumber(value)) {
    out.push(kvQuantity(key, value));
  }
}

function isoToUnixNanoString(raw: unknown, fallbackIso?: string): string {
  const tryConvert = (iso: unknown): string | null => {
    if (typeof iso !== 'string' || iso.length === 0) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    let extraNs = 0n;
    const fracMatch = RFC3339_FRAC_RE.exec(iso);
    if (fracMatch) {
      const padded = fracMatch[1].padEnd(9, '0').slice(0, 9);
      extraNs = BigInt(padded.slice(3, 9));
    }
    const wholeMs = BigInt(Math.trunc(ms));
    const totalNs = wholeMs * 1_000_000n + extraNs;
    return totalNs >= 0n ? totalNs.toString(10) : '0';
  };
  return tryConvert(raw) ?? tryConvert(fallbackIso) ?? '0';
}

function severityFor(status: unknown): {
  severityNumber: 9 | 13 | 17;
  severityText: 'INFO' | 'WARN' | 'ERROR';
} {
  if (status === 'error' || status === 'blocked') {
    return { severityNumber: 17, severityText: 'ERROR' };
  }
  if (status === 'throttled' || status === 'cancelled') {
    return { severityNumber: 13, severityText: 'WARN' };
  }
  return { severityNumber: 9, severityText: 'INFO' };
}

function validSourceSequenceString(value: unknown): string | null {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value >= 0) return String(value);
    return null;
  }
  if (typeof value === 'string' && value.length > 0 && !/\s/.test(value)) {
    if (SOURCE_SEQUENCE_DIGITS_RE.test(value)) return value;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return value;
  }
  return null;
}

function buildResourceAttributes(item: TelemetryExportItem): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [];
  if (PRODUCT_RE.test(item.sourceProduct)) {
    attrs.push(kvText('service.name', item.sourceProduct));
    attrs.push(kvText('rh.telemetry.source.product', item.sourceProduct));
  }
  if (typeof item.connectorId === 'string' && item.connectorId.length > 0) {
    attrs.push(kvText('rh.telemetry.connector_id', item.connectorId));
  }
  if (typeof item.accountId === 'string' && item.accountId.length > 0) {
    attrs.push(kvText('rh.telemetry.account_id', item.accountId));
  }
  if (typeof item.agentId === 'string' && item.agentId.length > 0) {
    attrs.push(kvText('rh.telemetry.agent_id', item.agentId));
  }
  attrs.push(kvCount('rh.telemetry.policy_tier', 0));
  return attrs;
}

function buildLogAttributes(
  item: TelemetryExportItem,
  onShapeDrop: () => void,
): OtlpKeyValue[] {
  const record = item.record;
  const attrs: OtlpKeyValue[] = [];

  // Core envelope fields (rows 15..23)
  if (typeof item.eventId === 'string' && item.eventId.length > 0) {
    attrs.push(kvText('rh.telemetry.event_id', item.eventId));
  }
  pushRegexText(attrs, 'rh.telemetry.source_event_id', record.event_id, CORRELATION_ID_RE);

  const parsedVersion = parseTelemetrySchemaVersion(record.schema_version);
  if (parsedVersion && TELEMETRY_ENVELOPE_ACCEPTED_MAJORS.includes(parsedVersion.major)) {
    attrs.push(kvText('rh.telemetry.schema_version', record.schema_version));
  }

  pushEnumText(attrs, 'rh.telemetry.kind', record.kind, KIND_SET);
  pushEnumText(attrs, 'rh.telemetry.phase', record.phase, PHASE_SET);
  pushRegexText(attrs, 'rh.telemetry.stream_generation', record.stream_generation, CORRELATION_ID_RE);

  const seq = validSourceSequenceString(record.source_sequence);
  if (seq !== null) {
    attrs.push(kvText('rh.telemetry.source_sequence', seq));
  }

  if (typeof item.sessionRef === 'string' && isTelemetryPseudonym(item.sessionRef)) {
    attrs.push(kvText('rh.telemetry.session_ref', item.sessionRef));
  }

  const attempt =
    typeof item.attempt === 'number' && Number.isSafeInteger(item.attempt) && item.attempt >= 1
      ? item.attempt
      : 1;
  attrs.push(kvCount('rh.telemetry.export.attempt', attempt));

  // Source block (rows 24..29 — source.raw_ref deliberately omitted!)
  pushRegexText(attrs, 'rh.telemetry.source.adapter', record.source?.adapter, PRODUCT_RE);
  pushRegexText(attrs, 'rh.telemetry.source.adapter_version', record.source?.adapter_version, VERSION_RE);
  pushEnumText(attrs, 'rh.telemetry.source.mechanism', record.source?.mechanism, MECHANISM_SET);
  pushEnumText(attrs, 'rh.telemetry.source.support_level', record.source?.support_level, SUPPORT_SET);
  pushRegexText(attrs, 'rh.telemetry.source.last_verified', record.source?.last_verified, DATE_RE);
  if (
    typeof record.source?.instance_ref === 'string' &&
    isTelemetryPseudonym(record.source.instance_ref)
  ) {
    attrs.push(kvText('rh.telemetry.source.instance_ref', record.source.instance_ref));
  }

  // Correlation block (rows 30..35)
  pushRegexText(
    attrs,
    'rh.telemetry.correlation.parent_span_id',
    record.correlation?.parent_span_id,
    SPAN_ID_16_RE,
  );
  for (const [field, wireKey] of [
    ['conversation_id', 'rh.telemetry.correlation.conversation_id'],
    ['session_id', 'rh.telemetry.correlation.session_id'],
    ['attempt_id', 'rh.telemetry.correlation.attempt_id'],
    ['request_id', 'rh.telemetry.correlation.request_id'],
    ['tool_call_id', 'rh.telemetry.correlation.tool_call_id'],
  ] as const) {
    const val = record.correlation?.[field];
    if (typeof val === 'string' && isTelemetryPseudonym(val)) {
      attrs.push(kvText(wireKey, val));
    }
  }

  // Model block (rows 36..40) with export-side isExportSafeModelId check (Q5 Option A)
  for (const [field, wireKey] of [
    ['provider', 'gen_ai.system'],
    ['requested', 'gen_ai.request.model'],
    ['resolved', 'gen_ai.response.model'],
  ] as const) {
    const raw = record.model?.[field];
    if (raw !== undefined && raw !== null) {
      if (isExportSafeModelId(raw)) {
        attrs.push(kvText(wireKey, raw));
      } else {
        onShapeDrop();
      }
    }
  }
  pushEnumText(attrs, 'gen_ai.operation.name', record.model?.operation, MODEL_OP_SET);
  pushEnumText(
    attrs,
    'rh.telemetry.model.reasoning_effort',
    record.model?.reasoning_effort,
    REASONING_EFFORT_SET,
  );

  // Usage & Cost (rows 41..50)
  pushQuantity(attrs, 'gen_ai.usage.input_tokens', record.usage?.input_tokens);
  pushQuantity(attrs, 'gen_ai.usage.output_tokens', record.usage?.output_tokens);
  pushQuantity(attrs, 'rh.telemetry.usage.cached_read_tokens', record.usage?.cached_read_tokens);
  pushQuantity(attrs, 'rh.telemetry.usage.cached_write_tokens', record.usage?.cached_write_tokens);
  pushQuantity(attrs, 'rh.telemetry.usage.reasoning_tokens', record.usage?.reasoning_tokens);
  pushQuantity(attrs, 'rh.telemetry.usage.tool_tokens', record.usage?.tool_tokens);
  pushQuantity(attrs, 'rh.telemetry.usage.requests', record.usage?.requests);

  const cost =
    record.usage?.cost !== null && typeof record.usage?.cost === 'object'
      ? (record.usage.cost as Record<string, unknown>)
      : null;
  if (cost) {
    if (isTelemetryNonNegativeNumber(cost.amount)) {
      attrs.push(kvQuantity('rh.telemetry.cost.amount', cost.amount));
    } else if (typeof cost.amount === 'string' && DECIMAL_STRING_RE.test(cost.amount)) {
      attrs.push(kvText('rh.telemetry.cost.amount', cost.amount));
    }
    pushRegexText(attrs, 'rh.telemetry.cost.currency', cost.currency, CURRENCY_RE);
    pushEnumText(attrs, 'rh.telemetry.cost.basis', cost.basis, COST_BASIS_SET);
  }

  // Timing (rows 51..54)
  pushQuantity(attrs, 'rh.telemetry.timing.duration_ms', record.timing?.duration_ms);
  pushQuantity(attrs, 'rh.telemetry.timing.queue_ms', record.timing?.queue_ms);
  pushQuantity(
    attrs,
    'rh.telemetry.timing.time_to_first_token_ms',
    record.timing?.time_to_first_token_ms,
  );
  pushQuantity(attrs, 'rh.telemetry.timing.inter_token_ms', record.timing?.inter_token_ms);

  // Context (rows 55..58)
  pushQuantity(attrs, 'rh.telemetry.context.max_tokens', record.context?.max_tokens);
  pushQuantity(attrs, 'rh.telemetry.context.used_tokens', record.context?.used_tokens);
  pushQuantity(attrs, 'rh.telemetry.context.utilization', record.context?.utilization);
  pushQuantity(attrs, 'rh.telemetry.context.compaction_count', record.context?.compaction_count);

  // Outcome (rows 59..61)
  pushEnumText(attrs, 'rh.telemetry.outcome.status', record.outcome?.status, OUTCOME_STATUS_SET);
  pushRegexText(
    attrs,
    'rh.telemetry.outcome.error_type',
    record.outcome?.error_type,
    EXCEPTION_TYPE_RE,
  );
  if (Array.isArray(record.outcome?.finish_reasons)) {
    const safeReasons = record.outcome.finish_reasons
      .filter((r): r is string => typeof r === 'string' && FINISH_REASON_SET.has(r))
      .slice(0, 8);
    if (safeReasons.length > 0) {
      attrs.push(kvTexts('rh.telemetry.outcome.finish_reasons', safeReasons));
    }
  }

  // Policy & Redactions (rows 62..70)
  attrs.push(kvCount('rh.telemetry.content.policy_tier', 0));
  attrs.push(kvCount('rh.telemetry.policy.tier', 0));
  if (record.policy?.version === TELEMETRY_TIER0_POLICY_VERSION) {
    attrs.push(kvText('rh.telemetry.policy.version', TELEMETRY_TIER0_POLICY_VERSION));
  }
  if (
    typeof record.policy?.pepper_id === 'string' &&
    record.policy.pepper_id.length > 0 &&
    record.policy.pepper_id.length <= 128
  ) {
    attrs.push(kvText('rh.telemetry.policy.pepper_id', record.policy.pepper_id));
  }

  const redactionMap = new Map<string, number>();
  if (Array.isArray(record.content?.redactions)) {
    for (const entry of record.content.redactions) {
      if (
        entry &&
        typeof entry.rule === 'string' &&
        typeof entry.count === 'number' &&
        Number.isSafeInteger(entry.count) &&
        entry.count >= 0
      ) {
        redactionMap.set(entry.rule, entry.count);
      }
    }
  }
  for (const [ruleName, wireKey] of REDACTION_RULE_TO_ATTRIBUTE) {
    attrs.push(kvCount(wireKey, redactionMap.get(ruleName) ?? 0));
  }

  // Closed 3-key certified attributes (rows 71..73, Q3 Option A; NEVER iterate Object.entries!)
  const rawAttributes = record.attributes;
  if (rawAttributes && typeof rawAttributes === 'object') {
    const toolName = Object.prototype.hasOwnProperty.call(rawAttributes, 'tool.name')
      ? rawAttributes['tool.name']
      : undefined;
    if (typeof toolName === 'string' && CERTIFIED_NAME_RE.test(toolName)) {
      attrs.push(kvText('rh.cert.tool.name', toolName));
    }

    const agentName = Object.prototype.hasOwnProperty.call(rawAttributes, 'agent.name')
      ? rawAttributes['agent.name']
      : undefined;
    if (typeof agentName === 'string' && CERTIFIED_NAME_RE.test(agentName)) {
      attrs.push(kvText('rh.cert.agent.name', agentName));
    }

    const advisoryUserId = Object.prototype.hasOwnProperty.call(
      rawAttributes,
      'advisory.identity.user_id',
    )
      ? rawAttributes['advisory.identity.user_id']
      : undefined;
    if (typeof advisoryUserId === 'string' && isTelemetryPseudonym(advisoryUserId)) {
      attrs.push(kvText('rh.cert.advisory.identity.user_id', advisoryUserId));
    }
  }

  return attrs;
}

export function buildOtlpLogsBody(items: readonly TelemetryExportItem[]): OtlpBuildResult {
  const groups = new Map<string, { resourceAttrs: OtlpKeyValue[]; records: OtlpLogRecord[] }>();
  let exportedCount = 0;
  let droppedNonTier0 = 0;
  let droppedExportShape = 0;

  for (const item of items) {
    if (
      item.policyTier !== 0 ||
      item.record?.policy?.tier !== 0 ||
      item.record?.content?.policy_tier !== 0
    ) {
      droppedNonTier0 += 1;
      continue;
    }

    const groupKey = JSON.stringify([
      item.connectorId,
      item.agentId ?? null,
      item.accountId,
      item.sourceProduct,
      0,
    ]);

    let group = groups.get(groupKey);
    if (!group) {
      group = {
        resourceAttrs: buildResourceAttributes(item),
        records: [],
      };
      groups.set(groupKey, group);
    }

    const { severityNumber, severityText } = severityFor(item.record.outcome?.status);
    const logRecord: OtlpLogRecord = {
      timeUnixNano: isoToUnixNanoString(
        item.record.occurred_at ?? item.observedAt,
        item.observedAt,
      ),
      observedTimeUnixNano: isoToUnixNanoString(item.record.observed_at, item.observedAt),
      severityNumber,
      severityText,
      attributes: buildLogAttributes(item, () => {
        droppedExportShape += 1;
      }),
    };

    const traceId = item.record.correlation?.trace_id;
    if (typeof traceId === 'string' && TRACE_ID_32_RE.test(traceId)) {
      logRecord.traceId = traceId;
    }
    const spanId = item.record.correlation?.span_id;
    if (typeof spanId === 'string' && SPAN_ID_16_RE.test(spanId)) {
      logRecord.spanId = spanId;
    }

    group.records.push(logRecord);
    exportedCount += 1;
  }

  const resourceLogs: OtlpResourceLogs[] = [];
  for (const group of groups.values()) {
    resourceLogs.push({
      resource: { attributes: group.resourceAttrs },
      scopeLogs: [
        {
          scope: {
            name: TELEMETRY_EXPORT_SCOPE_NAME,
            version: TELEMETRY_EXPORT_SCOPE_VERSION,
          },
          logRecords: group.records,
        },
      ],
    });
  }

  return {
    body: { resourceLogs },
    exportedCount,
    droppedNonTier0,
    droppedExportShape,
  };
}
