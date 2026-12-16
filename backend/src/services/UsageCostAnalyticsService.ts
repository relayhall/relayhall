/**
 * UsageCostAnalyticsService — event-time attribution snapshotter + model usage,
 * inference time, and historical cost analytics engine (card de79d9cd).
 *
 * Enforces:
 *   - Event-time attribution preservation (`account_id`, `connector_id`,
 *     `session_ref`, `task_ids`, `project_id`, `group_id`)
 *   - Overlapping token classification without double counting (`cached_read_tokens`
 *     in `input_tokens` vs additive cache buckets)
 *   - Concurrent inference time (interval-merged `wallClockDurationMs` vs sum
 *     `inferenceDurationMs`)
 *   - Explicit separation of missing metrics (`null`) vs `0`, actual provider
 *     charges vs estimated charges, and currencies (optional explicit dated FX)
 *   - Strict viewer scope & Project read visibility (`filterAuthorizedResources`)
 *   - Zero prompt / private content in analytics outputs
 */
import { Pool } from 'pg';
import { pool as defaultPool } from '../db/connection';
import type { StatsReadScope } from './StatsAudience';
import { isFullUuid } from '../middleware/validate';
import type { TelemetryTier0Record } from './TelemetryPolicyEngine';
import type { TelemetryPrincipalBinding } from '../types/TelemetryEnvelope';
import {
  addDecimalStrings,
  evaluateAttributionPrice,
  formatScaledDecimal,
  modelPricingService,
  ModelPricingError,
  parseDecimalToScaled,
  selectMatchingPriceVersion,
  type FxConversionMode,
  type ModelFxRateRecord,
  type PricingStatus,
  type UsageAttributionForPricing,
} from './ModelPricingService';

export type UsageCostGrain = 'hour' | 'day' | 'week' | 'month';
export type UsageAttributionStatus = 'attributed' | 'partial' | 'unattributed' | 'external_connector';

export interface TelemetryUsageAttributionRecorder {
  recordEnvelope(input: {
    eventId: string;
    idempotencyKey: string;
    binding: TelemetryPrincipalBinding;
    record: TelemetryTier0Record;
    sessionRef?: string | null;
    observedAt: Date;
  }): Promise<void>;
}

export interface CurrencyAmountSummary {
  currency: string;
  amount: string;
  baseAmount?: string;
  discountAmount?: string;
  calls: number;
}

export interface UsageCoverageSummary {
  totalCalls: number;
  pricedCalls: number;
  unpricedCalls: number;
  missingRateCalls: number;
  missingUsageCalls: number;
  usagePresentCalls: number;
  missingUsageMetricCalls: number;
  durationPresentCalls: number;
  zeroDurationCalls: number;
  missingDurationCalls: number;
  attributedCalls: number;
  partialAttributionCalls: number;
  unattributedCalls: number;
  externalConnectorCalls: number;
  multiTaskCalls: number;
  sharedGroupMembershipCalls: number;
}

export interface TokenSummary {
  inputTokens: number | null;
  standardInputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  totalTokens: number | null;
}

export interface DurationSummary {
  inferenceDurationMs: number | null;
  wallClockDurationMs: number | null;
  concurrencyFactor: number | null;
  presentCalls: number;
  zeroDurationCalls: number;
  missingDurationCalls: number;
}

export interface ModelUsageBreakdownRow {
  provider: string;
  api: string;
  model: string;
  modelVersion: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: TokenSummary;
  duration: DurationSummary;
  estimatedCharges: CurrencyAmountSummary[];
  actualCharges: CurrencyAmountSummary[];
}

export interface GroupRollupRow {
  groupId: string | null;
  groupName: string;
  attributionKind: 'home_group' | 'single_membership' | 'unattributed';
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: TokenSummary;
  duration: DurationSummary;
  estimatedCharges: CurrencyAmountSummary[];
  actualCharges: CurrencyAmountSummary[];
}

export interface ProjectRollupRow {
  projectId: string | null;
  projectName: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: TokenSummary;
  duration: DurationSummary;
  estimatedCharges: CurrencyAmountSummary[];
  actualCharges: CurrencyAmountSummary[];
}

export interface TimeBucketUsageRow {
  bucket: string;
  timezone: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: TokenSummary;
  duration: DurationSummary;
  estimatedCharges: CurrencyAmountSummary[];
  actualCharges: CurrencyAmountSummary[];
}

export interface UsageDrillDownRow {
  eventId: string;
  occurredAt: string;
  observedAt: string;
  accountId: string | null;
  accountHandle: string | null;
  connectorId: string | null;
  sourceProduct: string;
  sessionRef: string | null;
  primaryTaskId: string | null;
  taskIds: string[];
  projectId: string | null;
  projectName: string | null;
  groupId: string | null;
  groupName: string | null;
  attributionStatus: UsageAttributionStatus;
  attributionNotes: string | null;
  provider: string | null;
  api: string | null;
  model: string | null;
  modelVersion: string;
  calls: number;
  inputTokens: number | null;
  standardInputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  totalTokens: number | null;
  durationMs: number | null;
  pricingStatus: PricingStatus;
  priceVersionId: string | null;
  currency: string | null;
  baseAmount: string | null;
  discountAmount: string | null;
  estimatedAmount: string | null;
  actualAmount: string | null;
  actualCurrency: string | null;
  actualBasis: string | null;
}

export interface ConvertedCurrencySummary {
  targetCurrency: string;
  amount: string;
  convertedCalls: number;
  unconvertedCurrencies: string[];
  unconvertedCalls: number;
}

export interface UsageCostAnalyticsResult {
  audience: 'estate' | 'own';
  from: string;
  to: string;
  grain: UsageCostGrain;
  billingTimezone: string;
  fxConversionMode: FxConversionMode;
  targetCurrency: string;
  definitions: {
    tokenOverlapRule: string;
    concurrencyDurationRule: string;
    unpricedVsZeroRule: string;
    movedTaskAndGroupRule: string;
  };
  totals: {
    calls: number;
    tokens: TokenSummary;
    duration: DurationSummary;
    coverage: UsageCoverageSummary;
    estimatedCharges: CurrencyAmountSummary[];
    actualCharges: CurrencyAmountSummary[];
    convertedEstimate: ConvertedCurrencySummary | null;
  };
  reconciliation: {
    scopeCalls: number;
    groupRollupCallsSum: number;
    projectRollupCallsSum: number;
    callsDeltaGroup: number;
    callsDeltaProject: number;
    estimatedByCurrency: CurrencyAmountSummary[];
    groupEstimatedDeltaByCurrency: Record<string, string>;
    projectEstimatedDeltaByCurrency: Record<string, string>;
    reconciled: boolean;
  };
  modelBreakdown: ModelUsageBreakdownRow[];
  groupRollups: GroupRollupRow[];
  projectRollups: ProjectRollupRow[];
  timeBuckets: TimeBucketUsageRow[];
  drillDown: {
    page: number;
    pageSize: number;
    totalRows: number;
    totalPages: number;
    rows: UsageDrillDownRow[];
  };
}

export interface UsageCostQueryOptions {
  from?: string | null;
  to?: string | null;
  range?: '24h' | '7d' | '30d' | '90d' | '365d' | 'all' | null;
  grain?: UsageCostGrain | null;
  timezone?: string | null;
  provider?: string | null;
  api?: string | null;
  model?: string | null;
  projectId?: string | null;
  groupId?: string | null;
  accountIds?: readonly string[] | null;
  connectorId?: string | null;
  currencyConversion?: FxConversionMode | null;
  targetCurrency?: string | null;
  page?: number;
  pageSize?: number;
  readableProjectIds?: (candidateIds: string[]) => Promise<Set<string>>;
}

interface InternalRow {
  eventId: string;
  occurredAt: Date;
  observedAt: Date;
  accountId: string | null;
  accountHandle: string | null;
  connectorId: string | null;
  sourceProduct: string;
  sessionRef: string | null;
  primaryTaskId: string | null;
  taskIds: string[];
  projectId: string | null;
  projectName: string | null;
  groupId: string | null;
  groupName: string | null;
  sharedGroupIds: string[];
  attributionStatus: UsageAttributionStatus;
  attributionNotes: string | null;
  provider: string | null;
  api: string | null;
  modelResolved: string | null;
  modelVersion: string;
  calls: number;
  inputTokens: number | null;
  standardInputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  totalTokens: number | null;
  durationMs: number | null;
  usagePresent: boolean;
  durationPresent: boolean;
  providerActualAmount: string | null;
  providerActualCurrency: string | null;
  providerActualBasis: string | null;
  pricingStatus: PricingStatus;
  priceVersionId: string | null;
  currency: string | null;
  baseAmount: string | null;
  discountAmount: string | null;
  estimatedAmount: string | null;
  bucketKey: string;
}

const CACHE_ADDITIVE_ADAPTERS = new Set(['otlp.openinference', 'claudecode']);
const CACHE_IN_INPUT_ADAPTERS = new Set(['otlp.genai', 'rh.ai.telemetry']);

function optionalNonNegInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.trunc(raw);
}

function inferCacheIncludedInInput(provider: string | null, adapter: string | null): boolean | null {
  const p = (provider ?? '').trim().toLowerCase();
  const a = (adapter ?? '').trim().toLowerCase();
  if (p === 'anthropic' || CACHE_ADDITIVE_ADAPTERS.has(a)) return false;
  if (p === 'openai' || p === 'google' || CACHE_IN_INPUT_ADAPTERS.has(a)) return true;
  return null;
}

/**
 * Interval-merge concurrent inference durations `[occurredAt - durationMs, occurredAt]`
 * so parallel LLM calls do not double-count wall-clock duration.
 */
export function mergeDurationIntervalsMs(rows: ReadonlyArray<{ occurredAt: Date; durationMs: number | null }>): number | null {
  const intervals: Array<[number, number]> = [];
  for (const r of rows) {
    if (r.durationMs === null) continue;
    const end = r.occurredAt.getTime();
    const start = end - Math.max(0, r.durationMs);
    intervals.push([start, end]);
  }
  if (intervals.length === 0) return null;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let merged = 0;
  let curStart = intervals[0][0];
  let curEnd = intervals[0][1];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      merged += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  merged += curEnd - curStart;
  return merged;
}

function sumNullable(values: Array<number | null>): number | null {
  let seen = false;
  let acc = 0;
  for (const v of values) {
    if (v !== null) {
      seen = true;
      acc += v;
    }
  }
  return seen ? acc : null;
}

function summarizeTokens(rows: readonly InternalRow[]): TokenSummary {
  return {
    inputTokens: sumNullable(rows.map((r) => r.inputTokens)),
    standardInputTokens: sumNullable(rows.map((r) => r.standardInputTokens)),
    outputTokens: sumNullable(rows.map((r) => r.outputTokens)),
    cachedReadTokens: sumNullable(rows.map((r) => r.cachedReadTokens)),
    cachedWriteTokens: sumNullable(rows.map((r) => r.cachedWriteTokens)),
    reasoningTokens: sumNullable(rows.map((r) => r.reasoningTokens)),
    toolTokens: sumNullable(rows.map((r) => r.toolTokens)),
    totalTokens: sumNullable(rows.map((r) => r.totalTokens)),
  };
}

function summarizeDuration(rows: readonly InternalRow[]): DurationSummary {
  let presentCalls = 0;
  let zeroDurationCalls = 0;
  let missingDurationCalls = 0;
  let sumMs = 0;

  for (const r of rows) {
    if (!r.durationPresent || r.durationMs === null) {
      missingDurationCalls += r.calls;
    } else {
      presentCalls += r.calls;
      if (r.durationMs === 0) zeroDurationCalls += r.calls;
      sumMs += r.durationMs;
    }
  }
  const inferenceDurationMs = presentCalls > 0 ? sumMs : null;
  const wallClockDurationMs = mergeDurationIntervalsMs(rows);
  const concurrencyFactor =
    inferenceDurationMs !== null && wallClockDurationMs !== null && wallClockDurationMs > 0
      ? Number((inferenceDurationMs / wallClockDurationMs).toFixed(2))
      : null;

  return {
    inferenceDurationMs,
    wallClockDurationMs,
    concurrencyFactor,
    presentCalls,
    zeroDurationCalls,
    missingDurationCalls,
  };
}

function summarizeEstimatedCharges(rows: readonly InternalRow[]): CurrencyAmountSummary[] {
  const map = new Map<string, { amount: bigint; base: bigint; discount: bigint; calls: number }>();
  for (const r of rows) {
    if (r.pricingStatus !== 'priced' || !r.currency || r.estimatedAmount === null) continue;
    const entry = map.get(r.currency) ?? { amount: 0n, base: 0n, discount: 0n, calls: 0 };
    entry.amount += parseDecimalToScaled(r.estimatedAmount);
    entry.base += parseDecimalToScaled(r.baseAmount ?? r.estimatedAmount);
    entry.discount += parseDecimalToScaled(r.discountAmount ?? '0');
    entry.calls += r.calls;
    map.set(r.currency, entry);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, v]) => ({
      currency,
      amount: formatScaledDecimal(v.amount, 8),
      baseAmount: formatScaledDecimal(v.base, 8),
      discountAmount: formatScaledDecimal(v.discount, 8),
      calls: v.calls,
    }));
}

function summarizeActualCharges(rows: readonly InternalRow[]): CurrencyAmountSummary[] {
  const map = new Map<string, { amount: bigint; calls: number }>();
  for (const r of rows) {
    if (r.providerActualAmount === null || !r.providerActualCurrency) continue;
    if (r.providerActualBasis !== 'provider' && r.providerActualBasis !== 'reconciled') continue;
    const entry = map.get(r.providerActualCurrency) ?? { amount: 0n, calls: 0 };
    entry.amount += parseDecimalToScaled(r.providerActualAmount);
    entry.calls += r.calls;
    map.set(r.providerActualCurrency, entry);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, v]) => ({
      currency,
      amount: formatScaledDecimal(v.amount, 8),
      calls: v.calls,
    }));
}

export class UsageCostAnalyticsService implements TelemetryUsageAttributionRecorder {
  constructor(private readonly pool: Pool = defaultPool) {}

  async recordEnvelope(input: {
    eventId: string;
    idempotencyKey: string;
    binding: TelemetryPrincipalBinding;
    record: TelemetryTier0Record;
    sessionRef?: string | null;
    observedAt: Date;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.upsertAttributionAndInitialEstimate(client, input);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async upsertAttributionAndInitialEstimate(
    queryable: { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> },
    input: {
      eventId: string;
      idempotencyKey: string;
      binding: TelemetryPrincipalBinding;
      record: TelemetryTier0Record;
      sessionRef?: string | null;
      observedAt: Date;
    },
  ): Promise<boolean> {
    const { eventId, idempotencyKey, binding, record, sessionRef = null, observedAt } = input;
    const occurredAt = record.occurred_at ? new Date(record.occurred_at) : observedAt;
    const effectiveOccurredAt = Number.isNaN(occurredAt.getTime()) ? observedAt : occurredAt;

    // 1. Resolve Task IDs at event time (admitted correlation, else latest session_task_links)
    let taskIds = Array.isArray(record.correlation?.task_ids)
      ? record.correlation.task_ids.filter((id) => isFullUuid(id))
      : [];
    if (taskIds.length === 0 && record.correlation?.session_id && binding.accountId) {
      const linkRes = await queryable.query(
        `SELECT DISTINCT stl.task_id::text AS task_id
           FROM session_task_links stl
          WHERE stl.account_id = $1::uuid
            AND stl.connector_id = $2::uuid
            AND stl.source_product = $3
          ORDER BY stl.task_id::text ASC
          LIMIT 16`,
        [binding.accountId, binding.connectorId, record.source.product],
      );
      taskIds = linkRes.rows.map((r) => String(r.task_id));
    }

    const primaryTaskId = taskIds[0] ?? null;
    let projectId: string | null = null;
    let attributionNotes: string | null = null;

    if (taskIds.length > 0) {
      const taskRes = await queryable.query(
        `SELECT id::text AS id, project_id::text AS project_id
           FROM tasks
          WHERE id = ANY($1::uuid[])`,
        [taskIds],
      );
      const byId = new Map<string, string | null>();
      const distinctProjects = new Set<string>();
      for (const tr of taskRes.rows) {
        const pid = tr.project_id ? String(tr.project_id) : null;
        byId.set(String(tr.id).toLowerCase(), pid);
        if (pid) distinctProjects.add(pid);
      }
      projectId = (primaryTaskId ? byId.get(primaryTaskId.toLowerCase()) : null) ?? null;
      if (distinctProjects.size > 1) {
        attributionNotes = 'multi_task_primary_project_assigned';
      } else if (taskIds.length > 1) {
        attributionNotes = 'multi_task_single_project';
      }
    }

    // 2. Resolve Group ID at event time (home_group first, else sole group membership)
    let groupId: string | null = null;
    let sharedGroupIds: string[] = [];
    if (binding.accountId) {
      const homeRes = await queryable.query(
        `SELECT group_id::text AS group_id
           FROM account_home_groups
          WHERE account_principal_id = $1::uuid
          LIMIT 1`,
        [binding.accountId],
      );
      const memberRes = await queryable.query(
        `SELECT group_id::text AS group_id
           FROM group_members
          WHERE account_principal_id = $1::uuid
          ORDER BY group_id ASC`,
        [binding.accountId],
      );
      sharedGroupIds = memberRes.rows.map((r) => String(r.group_id));
      if (homeRes.rows.length > 0) {
        groupId = String(homeRes.rows[0].group_id);
      } else if (sharedGroupIds.length === 1) {
        groupId = sharedGroupIds[0];
      } else if (sharedGroupIds.length > 1) {
        attributionNotes = [attributionNotes, 'multiple_groups_without_home_group'].filter(Boolean).join(';');
      }
    }

    const isExternal = record.source?.mechanism === 'pull' || record.source?.mechanism === 'scrape';
    let attributionStatus: UsageAttributionStatus = 'unattributed';
    if (binding.accountId && projectId && groupId) {
      attributionStatus = 'attributed';
    } else if (isExternal && !projectId) {
      attributionStatus = 'external_connector';
    } else if (binding.accountId && (projectId || groupId || sessionRef)) {
      attributionStatus = 'partial';
    }

    // 3. Extract nullable usage & duration metrics without double-counting overlapping cache reads
    const usage = record.usage;
    const inputTokens = optionalNonNegInt(usage?.input_tokens);
    const outputTokens = optionalNonNegInt(usage?.output_tokens);
    const cachedReadTokens = optionalNonNegInt(usage?.cached_read_tokens);
    const cachedWriteTokens = optionalNonNegInt(usage?.cached_write_tokens);
    const reasoningTokens = optionalNonNegInt(usage?.reasoning_tokens);
    const toolTokens = optionalNonNegInt(usage?.tool_tokens);
    const requests = optionalNonNegInt(usage?.requests);
    const calls = requests !== null && requests > 0 ? requests : 1;

    const usagePresent =
      inputTokens !== null
      || outputTokens !== null
      || cachedReadTokens !== null
      || cachedWriteTokens !== null
      || reasoningTokens !== null
      || toolTokens !== null;

    const provider = record.model?.provider ?? null;
    const api = record.model?.operation ?? null;
    const modelRequested = record.model?.requested ?? null;
    const modelResolved = record.model?.resolved ?? record.model?.requested ?? null;
    const modelVersion = '';

    const cacheIncluded = inferCacheIncludedInInput(provider, record.source.adapter);
    const standardInputTokens =
      inputTokens === null
        ? null
        : cacheIncluded === true && cachedReadTokens !== null
          ? Math.max(0, inputTokens - cachedReadTokens)
          : inputTokens;

    let totalTokens: number | null = null;
    if (usagePresent) {
      totalTokens =
        (standardInputTokens ?? 0)
        + (cachedReadTokens ?? 0)
        + (cachedWriteTokens ?? 0)
        + (outputTokens ?? 0)
        + (reasoningTokens ?? 0)
        + (toolTokens ?? 0);
    }

    const rawDuration = record.timing?.duration_ms;
    const durationPresent = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0;
    const durationMs = durationPresent ? Math.round(rawDuration as number) : null;

    let providerActualAmount: string | null = null;
    let providerActualCurrency: string | null = null;
    let providerActualBasis: string | null = null;
    const costObj = usage?.cost && typeof usage.cost === 'object' ? (usage.cost as Record<string, unknown>) : null;
    if (costObj && costObj.amount !== undefined && costObj.amount !== null) {
      try {
        providerActualAmount = formatScaledDecimal(parseDecimalToScaled(String(costObj.amount)), 8);
        providerActualCurrency = costObj.currency ? String(costObj.currency).toUpperCase() : null;
        providerActualBasis = costObj.basis ? String(costObj.basis) : 'estimated';
      } catch {
        providerActualAmount = null;
      }
    }

    const insertRes = await queryable.query(
      `INSERT INTO telemetry_usage_attributions (
         event_id, idempotency_key, occurred_at, observed_at,
         account_id, connector_id, agent_id, source_product, source_adapter, session_ref,
         primary_task_id, task_ids, project_id, group_id, shared_group_ids,
         attribution_status, attribution_notes,
         provider, api, model_requested, model_resolved, model_version,
         calls, input_tokens, standard_input_tokens, output_tokens,
         cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens, total_tokens,
         cache_included_in_input, duration_ms, usage_present, duration_present,
         provider_actual_amount, provider_actual_currency, provider_actual_basis
       ) VALUES (
         $1::uuid, $2, $3::timestamptz, $4::timestamptz,
         $5::uuid, $6::uuid, $7::uuid, $8, $9, $10,
         $11::uuid, $12::jsonb, $13::uuid, $14::uuid, $15::jsonb,
         $16, $17,
         $18, $19, $20, $21, $22,
         $23, $24, $25, $26,
         $27, $28, $29, $30, $31,
         $32, $33, $34, $35,
         $36::numeric, $37, $38
       )
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING event_id`,
      [
        eventId,
        idempotencyKey,
        effectiveOccurredAt.toISOString(),
        observedAt.toISOString(),
        binding.accountId ?? null,
        binding.connectorId ?? null,
        binding.agentId ?? null,
        record.source.product,
        record.source.adapter,
        sessionRef,
        primaryTaskId,
        JSON.stringify(taskIds),
        projectId,
        groupId,
        JSON.stringify(sharedGroupIds),
        attributionStatus,
        attributionNotes,
        provider,
        api,
        modelRequested,
        modelResolved,
        modelVersion,
        calls,
        inputTokens,
        standardInputTokens,
        outputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        reasoningTokens,
        toolTokens,
        totalTokens,
        cacheIncluded,
        durationMs,
        usagePresent,
        durationPresent,
        providerActualAmount,
        providerActualCurrency,
        providerActualBasis,
      ],
    );

    if (insertRes.rows.length === 0) return false;

    const settings = await modelPricingService.getBillingSettings(queryable);
    const candidates = await modelPricingService.loadActiveCandidates(queryable);
    const attrForPricing: UsageAttributionForPricing = {
      eventId,
      occurredAt: effectiveOccurredAt,
      groupId,
      provider,
      api,
      modelResolved,
      modelVersion,
      calls,
      inputTokens,
      outputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      reasoningTokens,
      toolTokens,
      durationMs,
      usagePresent,
      durationPresent,
    };
    const matched = selectMatchingPriceVersion(candidates, attrForPricing);
    const estimate = evaluateAttributionPrice(attrForPricing, matched, settings.billingTimezone);

    await queryable.query(
      `INSERT INTO telemetry_event_price_estimates (
         event_id, price_version_id, price_entry_id, recalculation_run_id,
         estimation_version, is_current, pricing_status, currency,
         base_amount, discount_amount, estimated_amount, applied_inputs
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, NULL,
         1, TRUE, $4, $5,
         $6::numeric, $7::numeric, $8::numeric, $9::jsonb
       )
       ON CONFLICT (event_id) WHERE is_current = TRUE DO NOTHING`,
      [
        eventId,
        estimate.priceVersionId,
        estimate.priceEntryId,
        estimate.pricingStatus,
        estimate.currency,
        estimate.baseAmount,
        estimate.discountAmount,
        estimate.estimatedAmount,
        JSON.stringify(estimate.appliedInputs),
      ],
    );

    return true;
  }

  /**
   * Idempotent backfill of existing `session_events` rows that pre-date migration 245
   * or were written directly. Preserves historical timestamps and existing rows.
   */
  async backfillMissingAttributions(limit = 500): Promise<number> {
    const res = await this.pool.query(
      `SELECT e.event_id::text AS event_id, e.idempotency_key, e.observed_at,
              e.source_occurred_at, e.account_id::text AS account_id,
              e.connector_id::text AS connector_id, e.agent_id::text AS agent_id,
              e.source_product, e.source, e.session_ref, e.policy_tier, e.payload
         FROM session_events e
         LEFT JOIN telemetry_usage_attributions a ON a.event_id = e.event_id
        WHERE a.event_id IS NULL
          AND e.event_kind IN ('model_call', 'usage', 'turn', 'agent_step', 'session', 'tool_call')
        ORDER BY e.observed_at ASC, e.event_id ASC
        LIMIT $1`,
      [Math.min(5000, Math.max(1, limit))],
    );
    let inserted = 0;
    for (const row of res.rows) {
      const payload = (row.payload as TelemetryTier0Record) ?? ({} as TelemetryTier0Record);
      if (!row.account_id || !row.connector_id) continue;
      const didInsert = await this.upsertAttributionAndInitialEstimate(this.pool, {
        eventId: String(row.event_id),
        idempotencyKey: String(row.idempotency_key),
        binding: {
          accountId: String(row.account_id),
          connectorId: String(row.connector_id),
          agentId: row.agent_id ? String(row.agent_id) : null,
          policyTier: 0,
        },
        record: {
          ...payload,
          occurred_at: row.source_occurred_at ? new Date(String(row.source_occurred_at)).toISOString() : payload.occurred_at,
          source: {
            ...(payload.source ?? { product: String(row.source_product), adapter: String(row.source) }),
            product: String(row.source_product),
            adapter: String(row.source),
          },
        },
        sessionRef: row.session_ref ? String(row.session_ref) : null,
        observedAt: new Date(String(row.observed_at)),
      });
      if (didInsert) inserted += 1;
    }
    return inserted;
  }

  async getUsageCostAnalytics(
    scope: StatsReadScope,
    options: UsageCostQueryOptions = {},
  ): Promise<UsageCostAnalyticsResult> {
    const settings = await modelPricingService.getBillingSettings(this.pool);
    const grain: UsageCostGrain = options.grain ?? 'day';
    const billingTimezone = options.timezone?.trim() || settings.billingTimezone || 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: billingTimezone });
    } catch {
      throw new ModelPricingError(400, 'INVALID_TIMEZONE', `Unknown timezone: ${billingTimezone}`);
    }

    const now = new Date();
    let toDate = options.to ? new Date(options.to) : now;
    if (Number.isNaN(toDate.getTime())) {
      throw new ModelPricingError(400, 'INVALID_TIMESTAMP', 'Invalid to timestamp');
    }
    let fromDate: Date;
    if (options.from) {
      fromDate = new Date(options.from);
      if (Number.isNaN(fromDate.getTime())) {
        throw new ModelPricingError(400, 'INVALID_TIMESTAMP', 'Invalid from timestamp');
      }
    } else {
      const rangeDays: Record<string, number> = {
        '24h': 1,
        '7d': 7,
        '30d': 30,
        '90d': 90,
        '365d': 365,
        all: 3650,
      };
      const days = rangeDays[options.range ?? '30d'] ?? 30;
      fromDate = new Date(toDate.getTime() - days * 86_400_000);
    }

    const where: string[] = [
      'a.occurred_at >= $1::timestamptz',
      'a.occurred_at < $2::timestamptz',
    ];
    const params: unknown[] = [fromDate.toISOString(), toDate.toISOString()];

    if (scope.kind === 'account') {
      params.push(scope.accountId.toLowerCase());
      where.push(`a.account_id = $${params.length}::uuid`);
    } else if (options.accountIds && options.accountIds.length > 0) {
      params.push(options.accountIds.map((id) => id.toLowerCase()));
      where.push(`a.account_id = ANY($${params.length}::uuid[])`);
    }

    if (options.groupId) {
      params.push(options.groupId.toLowerCase());
      where.push(`a.group_id = $${params.length}::uuid`);
    }
    if (options.projectId) {
      params.push(options.projectId.toLowerCase());
      where.push(`a.project_id = $${params.length}::uuid`);
    }
    if (options.connectorId) {
      params.push(options.connectorId.toLowerCase());
      where.push(`a.connector_id = $${params.length}::uuid`);
    }
    if (options.provider) {
      params.push(options.provider.trim());
      where.push(`lower(a.provider) = lower($${params.length})`);
    }
    if (options.api) {
      params.push(options.api.trim());
      where.push(`lower(a.api) = lower($${params.length})`);
    }
    if (options.model) {
      params.push(options.model.trim());
      where.push(`lower(a.model_resolved) = lower($${params.length})`);
    }

    const tzParamIndex = params.length + 1;
    const grainSql =
      grain === 'hour'
        ? `to_char(date_trunc('hour', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM-DD"T"HH24:00:00')`
        : grain === 'week'
          ? `to_char(date_trunc('week', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM-DD')`
          : grain === 'month'
            ? `to_char(date_trunc('month', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM')`
            : `to_char(date_trunc('day', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM-DD')`;
    params.push(billingTimezone);

    const res = await this.pool.query(
      `SELECT a.event_id::text AS event_id,
              a.occurred_at,
              a.observed_at,
              a.account_id::text AS account_id,
              acc.handle AS account_handle,
              a.connector_id::text AS connector_id,
              a.source_product,
              a.session_ref,
              a.primary_task_id::text AS primary_task_id,
              a.task_ids,
              a.project_id::text AS project_id,
              proj.name AS project_name,
              a.group_id::text AS group_id,
              grp.name AS group_name,
              a.shared_group_ids,
              a.attribution_status,
              a.attribution_notes,
              a.provider,
              a.api,
              a.model_resolved,
              a.model_version,
              a.calls,
              a.input_tokens,
              a.standard_input_tokens,
              a.output_tokens,
              a.cached_read_tokens,
              a.cached_write_tokens,
              a.reasoning_tokens,
              a.tool_tokens,
              a.total_tokens,
              a.duration_ms,
              a.usage_present,
              a.duration_present,
              a.provider_actual_amount,
              a.provider_actual_currency,
              a.provider_actual_basis,
              COALESCE(est.pricing_status, 'missing_rate') AS pricing_status,
              est.price_version_id::text AS price_version_id,
              est.currency,
              est.base_amount,
              est.discount_amount,
              est.estimated_amount,
              ${grainSql} AS bucket_key
         FROM telemetry_usage_attributions a
         LEFT JOIN telemetry_event_price_estimates est
           ON est.event_id = a.event_id AND est.is_current = TRUE
         LEFT JOIN principals acc ON acc.id = a.account_id
         LEFT JOIN projects proj ON proj.id = a.project_id
         LEFT JOIN groups grp ON grp.id = a.group_id
        WHERE ${where.join(' AND ')}
        ORDER BY a.occurred_at DESC, a.event_id DESC`,
      params,
    );

    let allRows: InternalRow[] = res.rows.map((r) => ({
      eventId: String(r.event_id),
      occurredAt: new Date(String(r.occurred_at)),
      observedAt: new Date(String(r.observed_at)),
      accountId: r.account_id ? String(r.account_id) : null,
      accountHandle: r.account_handle ? String(r.account_handle) : null,
      connectorId: r.connector_id ? String(r.connector_id) : null,
      sourceProduct: String(r.source_product),
      sessionRef: r.session_ref ? String(r.session_ref) : null,
      primaryTaskId: r.primary_task_id ? String(r.primary_task_id) : null,
      taskIds: Array.isArray(r.task_ids) ? r.task_ids.map(String) : [],
      projectId: r.project_id ? String(r.project_id) : null,
      projectName: r.project_name ? String(r.project_name) : null,
      groupId: r.group_id ? String(r.group_id) : null,
      groupName: r.group_name ? String(r.group_name) : null,
      sharedGroupIds: Array.isArray(r.shared_group_ids) ? r.shared_group_ids.map(String) : [],
      attributionStatus: r.attribution_status as UsageAttributionStatus,
      attributionNotes: r.attribution_notes ? String(r.attribution_notes) : null,
      provider: r.provider ? String(r.provider) : null,
      api: r.api ? String(r.api) : null,
      modelResolved: r.model_resolved ? String(r.model_resolved) : null,
      modelVersion: String(r.model_version ?? ''),
      calls: Number(r.calls ?? 1),
      inputTokens: r.input_tokens !== null && r.input_tokens !== undefined ? Number(r.input_tokens) : null,
      standardInputTokens: r.standard_input_tokens !== null && r.standard_input_tokens !== undefined ? Number(r.standard_input_tokens) : null,
      outputTokens: r.output_tokens !== null && r.output_tokens !== undefined ? Number(r.output_tokens) : null,
      cachedReadTokens: r.cached_read_tokens !== null && r.cached_read_tokens !== undefined ? Number(r.cached_read_tokens) : null,
      cachedWriteTokens: r.cached_write_tokens !== null && r.cached_write_tokens !== undefined ? Number(r.cached_write_tokens) : null,
      reasoningTokens: r.reasoning_tokens !== null && r.reasoning_tokens !== undefined ? Number(r.reasoning_tokens) : null,
      toolTokens: r.tool_tokens !== null && r.tool_tokens !== undefined ? Number(r.tool_tokens) : null,
      totalTokens: r.total_tokens !== null && r.total_tokens !== undefined ? Number(r.total_tokens) : null,
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      usagePresent: Boolean(r.usage_present),
      durationPresent: Boolean(r.duration_present),
      providerActualAmount: r.provider_actual_amount !== null && r.provider_actual_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.provider_actual_amount as string), 8)
        : null,
      providerActualCurrency: r.provider_actual_currency ? String(r.provider_actual_currency) : null,
      providerActualBasis: r.provider_actual_basis ? String(r.provider_actual_basis) : null,
      pricingStatus: r.pricing_status as PricingStatus,
      priceVersionId: r.price_version_id ? String(r.price_version_id) : null,
      currency: r.currency ? String(r.currency) : null,
      baseAmount: r.base_amount !== null && r.base_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.base_amount as string), 8)
        : null,
      discountAmount: r.discount_amount !== null && r.discount_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.discount_amount as string), 8)
        : null,
      estimatedAmount: r.estimated_amount !== null && r.estimated_amount !== undefined
        ? formatScaledDecimal(parseDecimalToScaled(r.estimated_amount as string), 8)
        : null,
      bucketKey: String(r.bucket_key),
    }));

    // Strict Project visibility filtering for non-estate callers:
    // Any row belonging to an unreadable project is dropped completely (zero Project B leakage).
    if (scope.kind !== 'estate' && options.readableProjectIds) {
      const candidateProjectIds = [
        ...new Set(allRows.map((r) => r.projectId).filter((id): id is string => id !== null)),
      ];
      const readableProjects = candidateProjectIds.length > 0
        ? await options.readableProjectIds(candidateProjectIds)
        : new Set<string>();
      allRows = allRows.filter((r) => r.projectId === null || readableProjects.has(r.projectId));
    }

    // Coverage metrics
    const coverage: UsageCoverageSummary = {
      totalCalls: 0,
      pricedCalls: 0,
      unpricedCalls: 0,
      missingRateCalls: 0,
      missingUsageCalls: 0,
      usagePresentCalls: 0,
      missingUsageMetricCalls: 0,
      durationPresentCalls: 0,
      zeroDurationCalls: 0,
      missingDurationCalls: 0,
      attributedCalls: 0,
      partialAttributionCalls: 0,
      unattributedCalls: 0,
      externalConnectorCalls: 0,
      multiTaskCalls: 0,
      sharedGroupMembershipCalls: 0,
    };

    for (const r of allRows) {
      coverage.totalCalls += r.calls;
      if (r.pricingStatus === 'priced') coverage.pricedCalls += r.calls;
      else {
        coverage.unpricedCalls += r.calls;
        if (r.pricingStatus === 'missing_rate') coverage.missingRateCalls += r.calls;
        else if (r.pricingStatus === 'missing_usage') coverage.missingUsageCalls += r.calls;
      }
      if (r.usagePresent) coverage.usagePresentCalls += r.calls;
      else coverage.missingUsageMetricCalls += r.calls;

      if (r.durationPresent && r.durationMs !== null) {
        coverage.durationPresentCalls += r.calls;
        if (r.durationMs === 0) coverage.zeroDurationCalls += r.calls;
      } else {
        coverage.missingDurationCalls += r.calls;
      }

      if (r.attributionStatus === 'attributed') coverage.attributedCalls += r.calls;
      else if (r.attributionStatus === 'partial') coverage.partialAttributionCalls += r.calls;
      else if (r.attributionStatus === 'external_connector') coverage.externalConnectorCalls += r.calls;
      else coverage.unattributedCalls += r.calls;

      if (r.taskIds.length > 1) coverage.multiTaskCalls += r.calls;
      if (r.sharedGroupIds.length > 1) coverage.sharedGroupMembershipCalls += r.calls;
    }

    const totalTokensSummary = summarizeTokens(allRows);
    const totalDurationSummary = summarizeDuration(allRows);
    const totalEstimated = summarizeEstimatedCharges(allRows);
    const totalActual = summarizeActualCharges(allRows);

    // Optional explicit dated FX conversion (never silent!)
    const fxMode = options.currencyConversion ?? settings.fxConversionMode;
    const targetCurrency = (options.targetCurrency?.trim().toUpperCase()) || settings.defaultCurrency;
    let convertedEstimate: ConvertedCurrencySummary | null = null;
    if (fxMode === 'explicit_dated_fx') {
      const fxCatalogue = (await modelPricingService.listCatalogue({}, this.pool)).fxRates;
      convertedEstimate = convertEstimatesWithDatedFx(allRows, fxCatalogue, targetCurrency);
    }

    // Model & API Breakdown
    const modelMap = new Map<string, InternalRow[]>();
    for (const r of allRows) {
      const key = `${r.provider ?? 'unknown'}|${r.api ?? 'unknown'}|${r.modelResolved ?? 'unknown'}|${r.modelVersion}`;
      const list = modelMap.get(key) ?? [];
      list.push(r);
      modelMap.set(key, list);
    }
    const modelBreakdown: ModelUsageBreakdownRow[] = [...modelMap.values()]
      .map((rows) => {
        const first = rows[0];
        return {
          provider: first.provider ?? 'unknown',
          api: first.api ?? 'unknown',
          model: first.modelResolved ?? 'unknown',
          modelVersion: first.modelVersion,
          calls: rows.reduce((s, x) => s + x.calls, 0),
          pricedCalls: rows.filter((x) => x.pricingStatus === 'priced').reduce((s, x) => s + x.calls, 0),
          unpricedCalls: rows.filter((x) => x.pricingStatus !== 'priced').reduce((s, x) => s + x.calls, 0),
          tokens: summarizeTokens(rows),
          duration: summarizeDuration(rows),
          estimatedCharges: summarizeEstimatedCharges(rows),
          actualCharges: summarizeActualCharges(rows),
        };
      })
      .sort((a, b) => b.calls - a.calls || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));

    // Group Rollups (each event counted in at most one home/single group or unattributed -> reconciles 1:1)
    const groupMap = new Map<string, InternalRow[]>();
    for (const r of allRows) {
      const key = r.groupId ?? '__unattributed__';
      const list = groupMap.get(key) ?? [];
      list.push(r);
      groupMap.set(key, list);
    }
    const groupRollups: GroupRollupRow[] = [...groupMap.entries()]
      .map(([key, rows]) => {
        const first = rows[0];
        const attributionKind: GroupRollupRow['attributionKind'] =
          key === '__unattributed__'
            ? 'unattributed'
            : first.sharedGroupIds.length > 1
              ? 'home_group'
              : 'single_membership';
        return {
          groupId: key === '__unattributed__' ? null : first.groupId,
          groupName: key === '__unattributed__' ? 'Unattributed Group' : (first.groupName ?? first.groupId!),
          attributionKind,
          calls: rows.reduce((s, x) => s + x.calls, 0),
          pricedCalls: rows.filter((x) => x.pricingStatus === 'priced').reduce((s, x) => s + x.calls, 0),
          unpricedCalls: rows.filter((x) => x.pricingStatus !== 'priced').reduce((s, x) => s + x.calls, 0),
          tokens: summarizeTokens(rows),
          duration: summarizeDuration(rows),
          estimatedCharges: summarizeEstimatedCharges(rows),
          actualCharges: summarizeActualCharges(rows),
        };
      })
      .sort((a, b) => (a.groupId === null ? 1 : b.groupId === null ? -1 : b.calls - a.calls || a.groupName.localeCompare(b.groupName)));

    // Project Rollups
    const projectMap = new Map<string, InternalRow[]>();
    for (const r of allRows) {
      const key = r.projectId ?? '__unattributed__';
      const list = projectMap.get(key) ?? [];
      list.push(r);
      projectMap.set(key, list);
    }
    const projectRollups: ProjectRollupRow[] = [...projectMap.entries()]
      .map(([key, rows]) => {
        const first = rows[0];
        return {
          projectId: key === '__unattributed__' ? null : first.projectId,
          projectName: key === '__unattributed__' ? 'Unattributed Project' : (first.projectName ?? first.projectId!),
          calls: rows.reduce((s, x) => s + x.calls, 0),
          pricedCalls: rows.filter((x) => x.pricingStatus === 'priced').reduce((s, x) => s + x.calls, 0),
          unpricedCalls: rows.filter((x) => x.pricingStatus !== 'priced').reduce((s, x) => s + x.calls, 0),
          tokens: summarizeTokens(rows),
          duration: summarizeDuration(rows),
          estimatedCharges: summarizeEstimatedCharges(rows),
          actualCharges: summarizeActualCharges(rows),
        };
      })
      .sort((a, b) => (a.projectId === null ? 1 : b.projectId === null ? -1 : b.calls - a.calls || a.projectName.localeCompare(b.projectName)));

    // Time Buckets
    const bucketMap = new Map<string, InternalRow[]>();
    for (const r of allRows) {
      const list = bucketMap.get(r.bucketKey) ?? [];
      list.push(r);
      bucketMap.set(r.bucketKey, list);
    }
    const timeBuckets: TimeBucketUsageRow[] = [...bucketMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([bucket, rows]) => ({
        bucket,
        timezone: billingTimezone,
        calls: rows.reduce((s, x) => s + x.calls, 0),
        pricedCalls: rows.filter((x) => x.pricingStatus === 'priced').reduce((s, x) => s + x.calls, 0),
        unpricedCalls: rows.filter((x) => x.pricingStatus !== 'priced').reduce((s, x) => s + x.calls, 0),
        tokens: summarizeTokens(rows),
        duration: summarizeDuration(rows),
        estimatedCharges: summarizeEstimatedCharges(rows),
        actualCharges: summarizeActualCharges(rows),
      }));

    // Reconciliation check
    const groupRollupCallsSum = groupRollups.reduce((s, g) => s + g.calls, 0);
    const projectRollupCallsSum = projectRollups.reduce((s, p) => s + p.calls, 0);
    const groupEstimatedDeltaByCurrency = computeCurrencyDelta(
      totalEstimated,
      groupRollups.flatMap((g) => g.estimatedCharges),
    );
    const projectEstimatedDeltaByCurrency = computeCurrencyDelta(
      totalEstimated,
      projectRollups.flatMap((p) => p.estimatedCharges),
    );
    const reconciled =
      groupRollupCallsSum === coverage.totalCalls
      && projectRollupCallsSum === coverage.totalCalls
      && Object.values(groupEstimatedDeltaByCurrency).every((v) => parseDecimalToScaled(v) === 0n)
      && Object.values(projectEstimatedDeltaByCurrency).every((v) => parseDecimalToScaled(v) === 0n);

    // Paginated Drill-Down
    const page = Math.max(1, Math.trunc(options.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Math.trunc(options.pageSize ?? 50)));
    const totalRows = allRows.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
    const startIdx = (page - 1) * pageSize;
    const pagedRows: UsageDrillDownRow[] = allRows.slice(startIdx, startIdx + pageSize).map((r) => ({
      eventId: r.eventId,
      occurredAt: r.occurredAt.toISOString(),
      observedAt: r.observedAt.toISOString(),
      accountId: r.accountId,
      accountHandle: r.accountHandle,
      connectorId: r.connectorId,
      sourceProduct: r.sourceProduct,
      sessionRef: r.sessionRef,
      primaryTaskId: r.primaryTaskId,
      taskIds: r.taskIds,
      projectId: r.projectId,
      projectName: r.projectName,
      groupId: r.groupId,
      groupName: r.groupName,
      attributionStatus: r.attributionStatus,
      attributionNotes: r.attributionNotes,
      provider: r.provider,
      api: r.api,
      model: r.modelResolved,
      modelVersion: r.modelVersion,
      calls: r.calls,
      inputTokens: r.inputTokens,
      standardInputTokens: r.standardInputTokens,
      cachedReadTokens: r.cachedReadTokens,
      cachedWriteTokens: r.cachedWriteTokens,
      outputTokens: r.outputTokens,
      reasoningTokens: r.reasoningTokens,
      toolTokens: r.toolTokens,
      totalTokens: r.totalTokens,
      durationMs: r.durationMs,
      pricingStatus: r.pricingStatus,
      priceVersionId: r.priceVersionId,
      currency: r.currency,
      baseAmount: r.baseAmount,
      discountAmount: r.discountAmount,
      estimatedAmount: r.estimatedAmount,
      actualAmount: r.providerActualAmount,
      actualCurrency: r.providerActualCurrency,
      actualBasis: r.providerActualBasis,
    }));

    return {
      audience: scope.kind === 'estate' ? 'estate' : 'own',
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      grain,
      billingTimezone,
      fxConversionMode: fxMode,
      targetCurrency,
      definitions: {
        tokenOverlapRule:
          'OpenAI/Google cached_read_tokens are subtracted from input_tokens to yield standard_input_tokens; Anthropic cache buckets are additive. total_tokens never double-counts cached reads.',
        concurrencyDurationRule:
          'inferenceDurationMs sums reported call durations; wallClockDurationMs merges overlapping [occurredAt - durationMs, occurredAt] intervals so concurrent calls do not double-count wall time.',
        unpricedVsZeroRule:
          'Calls missing a rate version or usage metrics carry null estimatedAmount and pricingStatus != priced, and are excluded from currency sums (never treated as $0 free). Missing duration stays null distinct from 0 ms.',
        movedTaskAndGroupRule:
          'project_id and home/single group_id are snapshotted at event time on telemetry_usage_attributions; moved tasks and later group membership changes do not rewrite historical project or group totals.',
      },
      totals: {
        calls: coverage.totalCalls,
        tokens: totalTokensSummary,
        duration: totalDurationSummary,
        coverage,
        estimatedCharges: totalEstimated,
        actualCharges: totalActual,
        convertedEstimate,
      },
      reconciliation: {
        scopeCalls: coverage.totalCalls,
        groupRollupCallsSum,
        projectRollupCallsSum,
        callsDeltaGroup: coverage.totalCalls - groupRollupCallsSum,
        callsDeltaProject: coverage.totalCalls - projectRollupCallsSum,
        estimatedByCurrency: totalEstimated,
        groupEstimatedDeltaByCurrency,
        projectEstimatedDeltaByCurrency,
        reconciled,
      },
      modelBreakdown,
      groupRollups,
      projectRollups,
      timeBuckets,
      drillDown: {
        page,
        pageSize,
        totalRows,
        totalPages,
        rows: pagedRows,
      },
    };
  }
}

function computeCurrencyDelta(
  expected: readonly CurrencyAmountSummary[],
  parts: readonly CurrencyAmountSummary[],
): Record<string, string> {
  const expMap = new Map<string, bigint>();
  const partMap = new Map<string, bigint>();
  const currencies = new Set<string>();
  for (const e of expected) {
    currencies.add(e.currency);
    expMap.set(e.currency, (expMap.get(e.currency) ?? 0n) + parseDecimalToScaled(e.amount));
  }
  for (const p of parts) {
    currencies.add(p.currency);
    partMap.set(p.currency, (partMap.get(p.currency) ?? 0n) + parseDecimalToScaled(p.amount));
  }
  const deltas: Record<string, string> = {};
  for (const cur of [...currencies].sort()) {
    const diff = (expMap.get(cur) ?? 0n) - (partMap.get(cur) ?? 0n);
    deltas[cur] = formatScaledDecimal(diff, 8);
  }
  return deltas;
}

function convertEstimatesWithDatedFx(
  rows: readonly InternalRow[],
  fxRates: readonly ModelFxRateRecord[],
  targetCurrency: string,
): ConvertedCurrencySummary {
  let convertedScaled = 0n;
  let convertedCalls = 0;
  const unconvertedCurrencies = new Set<string>();
  let unconvertedCalls = 0;
  const rateScale = 100_000_000n;

  for (const r of rows) {
    if (r.pricingStatus !== 'priced' || !r.currency || r.estimatedAmount === null) continue;
    if (r.currency === targetCurrency) {
      convertedScaled += parseDecimalToScaled(r.estimatedAmount);
      convertedCalls += r.calls;
      continue;
    }
    const atMs = r.occurredAt.getTime();
    const match = fxRates.find((fx) => {
      if (fx.fromCurrency !== r.currency || fx.toCurrency !== targetCurrency) return false;
      const fromMs = Date.parse(fx.effectiveFrom);
      const toMs = fx.effectiveTo ? Date.parse(fx.effectiveTo) : null;
      return atMs >= fromMs && (toMs === null || atMs < toMs);
    });
    if (!match) {
      unconvertedCurrencies.add(r.currency);
      unconvertedCalls += r.calls;
      continue;
    }
    const amt = parseDecimalToScaled(r.estimatedAmount);
    const fxRate = parseDecimalToScaled(match.rate);
    convertedScaled += (amt * fxRate + rateScale / 2n) / rateScale;
    convertedCalls += r.calls;
  }

  return {
    targetCurrency,
    amount: formatScaledDecimal(convertedScaled, 8),
    convertedCalls,
    unconvertedCurrencies: [...unconvertedCurrencies].sort(),
    unconvertedCalls,
  };
}

export { addDecimalStrings };
export const usageCostAnalyticsService = new UsageCostAnalyticsService();
