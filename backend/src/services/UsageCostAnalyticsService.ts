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

export interface ConnectorRollupRow {
  connectorId: string | null;
  connectorName: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: TokenSummary;
  duration: DurationSummary;
  estimatedCharges: CurrencyAmountSummary[];
  actualCharges: CurrencyAmountSummary[];
}

export interface AccountRollupRow {
  accountId: string | null;
  accountName: string;
  accountHandle: string | null;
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
  recordedFrom: string | null;
  pendingBackfillCount: number;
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
    connectorRollupCallsSum: number;
    accountRollupCallsSum: number;
    callsDeltaGroup: number;
    callsDeltaProject: number;
    callsDeltaConnector: number;
    callsDeltaAccount: number;
    estimatedByCurrency: CurrencyAmountSummary[];
    groupEstimatedDeltaByCurrency: Record<string, string>;
    projectEstimatedDeltaByCurrency: Record<string, string>;
    connectorEstimatedDeltaByCurrency: Record<string, string>;
    accountEstimatedDeltaByCurrency: Record<string, string>;
    reconciled: boolean;
  };
  modelBreakdown: ModelUsageBreakdownRow[];
  groupRollups: GroupRollupRow[];
  projectRollups: ProjectRollupRow[];
  connectorRollups: ConnectorRollupRow[];
  accountRollups: AccountRollupRow[];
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
  unattributedProject?: boolean;
  unattributedGroup?: boolean;
  unattributedAccount?: boolean;
  unattributedConnector?: boolean;
  currencyConversion?: FxConversionMode | null;
  targetCurrency?: string | null;
  page?: number;
  pageSize?: number;
  readableProjectIds?: (candidateIds: string[]) => Promise<Set<string>>;
}

interface WallClockDimensionSpec {
  selectSql: string;
  colsSql: string;
}

const CACHE_ADDITIVE_ADAPTERS = new Set(['otlp.openinference', 'claudecode']);
const CACHE_IN_INPUT_ADAPTERS = new Set(['otlp.genai', 'rh.ai.telemetry']);

function optionalNonNegInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.trunc(raw);
}

function parseOptionalCount(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function formatOptionalDecimal(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  return formatScaledDecimal(parseDecimalToScaled(String(raw)), 8);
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

function buildTokenSummaryFromRow(r: Record<string, unknown> | undefined): TokenSummary {
  if (!r) {
    return {
      inputTokens: null,
      standardInputTokens: null,
      outputTokens: null,
      cachedReadTokens: null,
      cachedWriteTokens: null,
      reasoningTokens: null,
      toolTokens: null,
      totalTokens: null,
    };
  }
  return {
    inputTokens: parseOptionalCount(r.input_tokens),
    standardInputTokens: parseOptionalCount(r.standard_input_tokens),
    outputTokens: parseOptionalCount(r.output_tokens),
    cachedReadTokens: parseOptionalCount(r.cached_read_tokens),
    cachedWriteTokens: parseOptionalCount(r.cached_write_tokens),
    reasoningTokens: parseOptionalCount(r.reasoning_tokens),
    toolTokens: parseOptionalCount(r.tool_tokens),
    totalTokens: parseOptionalCount(r.total_tokens),
  };
}

function buildDurationSummary(
  inferenceDurationMs: number | null,
  wallClockDurationMs: number | null,
  presentCalls: number,
  zeroDurationCalls: number,
  missingDurationCalls: number,
): DurationSummary {
  const effectiveInference = presentCalls > 0 ? inferenceDurationMs : null;
  const concurrencyFactor =
    effectiveInference !== null && wallClockDurationMs !== null && wallClockDurationMs > 0
      ? Number((effectiveInference / wallClockDurationMs).toFixed(2))
      : null;
  return {
    inferenceDurationMs: effectiveInference,
    wallClockDurationMs,
    concurrencyFactor,
    presentCalls,
    zeroDurationCalls,
    missingDurationCalls,
  };
}

function buildWallClockSql(whereSql: string, dim: WallClockDimensionSpec): string {
  const selectDims = dim.selectSql ? `${dim.selectSql}
              ` : '';
  const groupPrefix = dim.colsSql ? `${dim.colsSql},
              ` : '';
  const groupSelect = dim.colsSql ? `${dim.colsSql},
            ` : '';
  const partitionClause = dim.colsSql ? `PARTITION BY ${dim.colsSql}
                ` : '';
  const outerGroupBy = dim.colsSql ? `
      GROUP BY ${dim.colsSql}` : '';
  return `WITH intervals AS (
       SELECT ${selectDims}a.occurred_at - (GREATEST(0, a.duration_ms)::numeric * INTERVAL '1 millisecond') AS start_ts,
              a.occurred_at AS end_ts
         FROM telemetry_usage_attributions a
        WHERE ${whereSql}
          AND a.duration_ms IS NOT NULL
     ),
     ordered AS (
       SELECT ${groupPrefix}start_ts,
              end_ts,
              MAX(end_ts) OVER (
                ${partitionClause}ORDER BY start_ts ASC, end_ts ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ) AS prev_max_end
         FROM intervals
     ),
     islands AS (
       SELECT ${groupPrefix}start_ts,
              end_ts,
              SUM(CASE WHEN prev_max_end IS NULL OR start_ts > prev_max_end THEN 1 ELSE 0 END) OVER (
                ${partitionClause}ORDER BY start_ts ASC, end_ts ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              ) AS island_id
         FROM ordered
     ),
     merged AS (
       SELECT ${groupPrefix}ROUND(EXTRACT(EPOCH FROM (MAX(end_ts) - MIN(start_ts))) * 1000)::bigint AS island_ms
         FROM islands
        GROUP BY ${groupPrefix.trimEnd()} island_id
     )
     SELECT ${groupSelect}SUM(island_ms)::bigint AS wall_clock_duration_ms
       FROM merged${outerGroupBy}`;
}

function addChargeToMap(
  map: Map<string, CurrencyAmountSummary[]>,
  key: string,
  entry: CurrencyAmountSummary,
): void {
  const list = map.get(key) ?? [];
  list.push(entry);
  map.set(key, list);
}

function getSortedCharges(map: Map<string, CurrencyAmountSummary[]>, key: string): CurrencyAmountSummary[] {
  const list = map.get(key);
  if (!list || list.length === 0) return [];
  return [...list].sort((a, b) => a.currency.localeCompare(b.currency));
}

function rollupKeyFromRow(r: Record<string, unknown>, dim: string): string {
  if (dim === 'totals') return 'totals';
  if (dim === 'by_model') {
    const provider = r.provider ? String(r.provider) : 'unknown';
    const api = r.api ? String(r.api) : 'unknown';
    const model = r.model_resolved ? String(r.model_resolved) : 'unknown';
    const modelVersion = String(r.model_version ?? '');
    return `model:${provider}|${api}|${model}|${modelVersion}`;
  }
  if (dim === 'by_group') {
    return `group:${r.group_id ? String(r.group_id) : '__unattributed__'}`;
  }
  if (dim === 'by_project') {
    return `project:${r.project_id ? String(r.project_id) : '__unattributed__'}`;
  }
  if (dim === 'by_connector') {
    return `connector:${r.connector_id ? String(r.connector_id) : '__unattributed__'}`;
  }
  if (dim === 'by_account') {
    return `account:${r.account_id ? String(r.account_id) : '__unattributed__'}`;
  }
  return `bucket:${String(r.bucket_key ?? '')}`;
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
   * Idempotent backfill of existing `session_events` rows that pre-date migration 250
   * or were written directly. Preserves historical timestamps and existing rows.
   *
   * Only selects events with non-null `account_id` and `connector_id` and whose
   * `idempotency_key` is not already present in `telemetry_usage_attributions`, so
   * unattributable or duplicate-idempotency rows never stall bounded `LIMIT` windows.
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
          AND e.account_id IS NOT NULL
          AND e.connector_id IS NOT NULL
          AND e.event_kind IN ('model_call', 'usage', 'turn', 'agent_step', 'session', 'tool_call')
          AND NOT EXISTS (
            SELECT 1
              FROM telemetry_usage_attributions ak
             WHERE ak.idempotency_key = e.idempotency_key
          )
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

  /**
   * Bounded multi-batch historical attribution sweeper called on a short
   * periodic cadence until pending rows catch up to zero.
   */
  async sweepBackfillBatches(batchSize = 500, maxBatches = 4): Promise<number> {
    const safeBatch = Math.min(5000, Math.max(1, Math.trunc(batchSize)));
    const safeMax = Math.min(20, Math.max(1, Math.trunc(maxBatches)));
    let totalInserted = 0;
    for (let i = 0; i < safeMax; i += 1) {
      const inserted = await this.backfillMissingAttributions(safeBatch);
      totalInserted += inserted;
      if (inserted < safeBatch) break;
    }
    return totalInserted;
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
    const scopeWhere: string[] = [];
    const scopeParams: unknown[] = [];
    const addScopeCondition = (buildClause: (paramRef: string) => string, value: unknown) => {
      params.push(value);
      where.push(buildClause(`$${params.length}`));
      scopeParams.push(value);
      scopeWhere.push(buildClause(`$${scopeParams.length}`));
    };

    if (scope.kind === 'account') {
      addScopeCondition((p) => `a.account_id = ${p}::uuid`, scope.accountId.toLowerCase());
      if (options.unattributedAccount) {
        where.push('FALSE');
        scopeWhere.push('FALSE');
      }
    } else if (options.unattributedAccount) {
      where.push('a.account_id IS NULL');
      scopeWhere.push('a.account_id IS NULL');
    } else if (options.accountIds && options.accountIds.length > 0) {
      addScopeCondition(
        (p) => `a.account_id = ANY(${p}::uuid[])`,
        options.accountIds.map((id) => id.toLowerCase()),
      );
    }

    if (options.unattributedGroup) {
      where.push('a.group_id IS NULL');
      scopeWhere.push('a.group_id IS NULL');
    } else if (options.groupId) {
      addScopeCondition((p) => `a.group_id = ${p}::uuid`, options.groupId.toLowerCase());
    }
    if (options.unattributedProject) {
      where.push('a.project_id IS NULL');
      scopeWhere.push('a.project_id IS NULL');
    } else if (options.projectId) {
      addScopeCondition((p) => `a.project_id = ${p}::uuid`, options.projectId.toLowerCase());
    }
    if (options.unattributedConnector) {
      where.push('a.connector_id IS NULL');
      scopeWhere.push('a.connector_id IS NULL');
    } else if (options.connectorId) {
      addScopeCondition((p) => `a.connector_id = ${p}::uuid`, options.connectorId.toLowerCase());
    }
    if (options.provider) {
      addScopeCondition((p) => `lower(a.provider) = lower(${p})`, options.provider.trim());
    }
    if (options.api) {
      addScopeCondition((p) => `lower(a.api) = lower(${p})`, options.api.trim());
    }
    if (options.model) {
      addScopeCondition((p) => `lower(a.model_resolved) = lower(${p})`, options.model.trim());
    }

    // Strict Project visibility filtering for non-estate callers:
    // Fetch only distinct candidate project UUIDs in the window (never full event rows),
    // resolve authorized project IDs, and enforce Project visibility directly in SQL.
    let checkedProjectSet = new Set<string>();
    let readableProjects = new Set<string>();
    if (scope.kind !== 'estate' && options.readableProjectIds) {
      const candidateRes = await this.pool.query(
        `SELECT DISTINCT a.project_id::text AS project_id
           FROM telemetry_usage_attributions a
          WHERE ${where.join(' AND ')}
            AND a.project_id IS NOT NULL`,
        params,
      );
      const candidateProjectIds = candidateRes.rows
        .map((r) => (r.project_id ? String(r.project_id) : null))
        .filter((id): id is string => id !== null);
      checkedProjectSet = new Set(candidateProjectIds);
      readableProjects = candidateProjectIds.length > 0
        ? await options.readableProjectIds(candidateProjectIds)
        : new Set<string>();
      if (readableProjects.size > 0) {
        params.push([...readableProjects]);
        where.push(`(a.project_id IS NULL OR a.project_id = ANY($${params.length}::uuid[]))`);
      } else {
        where.push('a.project_id IS NULL');
      }
    }

    const filteredWhereSql = where.join(' AND ');
    const baseParams = [...params];
    const tzParamIndex = baseParams.length + 1;
    const grainSql =
      grain === 'hour'
        ? `to_char(date_trunc('hour', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM-DD"T"HH24:00:00')`
        : grain === 'week'
          ? `to_char(date_trunc('week', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM-DD')`
          : grain === 'month'
            ? `to_char(date_trunc('month', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM')`
            : `to_char(date_trunc('day', a.occurred_at AT TIME ZONE $${tzParamIndex}), 'YYYY-MM-DD')`;
    const tzParams = [...baseParams, billingTimezone];

    const scopeWhereSql = scopeWhere.length > 0 ? scopeWhere.join(' AND ') : 'TRUE';
    let recordedFrom: string | null = null;
    if (scope.kind !== 'estate' && options.readableProjectIds) {
      const earliestRes = await this.pool.query(
        `SELECT a.project_id::text AS project_id, MIN(a.occurred_at) AS min_occurred_at
           FROM telemetry_usage_attributions a
          WHERE ${scopeWhereSql}
          GROUP BY a.project_id`,
        scopeParams,
      );
      const uncheckedMetaProjectIds = [
        ...new Set(
          earliestRes.rows
            .map((r) => (r.project_id ? String(r.project_id) : null))
            .filter((id): id is string => id !== null && !checkedProjectSet.has(id)),
        ),
      ];
      if (uncheckedMetaProjectIds.length > 0) {
        const extraReadable = await options.readableProjectIds(uncheckedMetaProjectIds);
        for (const id of extraReadable) readableProjects.add(id);
      }
      let minMs = Number.POSITIVE_INFINITY;
      for (const row of earliestRes.rows) {
        const pid = row.project_id ? String(row.project_id) : null;
        if (pid !== null && !readableProjects.has(pid)) continue;
        if (row.min_occurred_at) {
          const ms = new Date(String(row.min_occurred_at)).getTime();
          if (!Number.isNaN(ms) && ms < minMs) minMs = ms;
        }
      }
      if (Number.isFinite(minMs)) recordedFrom = new Date(minMs).toISOString();
    } else {
      const earliestRes = await this.pool.query(
        `SELECT MIN(a.occurred_at) AS min_occurred_at
           FROM telemetry_usage_attributions a
          WHERE ${scopeWhereSql}`,
        scopeParams,
      );
      const rawMin = earliestRes.rows[0]?.min_occurred_at;
      if (rawMin) {
        const parsed = new Date(String(rawMin));
        if (!Number.isNaN(parsed.getTime())) recordedFrom = parsed.toISOString();
      }
    }

    const pendingWhereSql = scope.kind === 'account'
      ? 'AND e.account_id = $1::uuid'
      : 'AND e.account_id IS NOT NULL';
    const pendingParams = scope.kind === 'account' ? [scope.accountId.toLowerCase()] : [];
    const pendingPromise = this.pool.query(
      `SELECT COUNT(*)::int AS cnt
         FROM (
           SELECT 1
             FROM session_events e
             LEFT JOIN telemetry_usage_attributions a ON a.event_id = e.event_id
            WHERE a.event_id IS NULL
              ${pendingWhereSql}
              AND e.connector_id IS NOT NULL
              AND e.event_kind IN ('model_call', 'usage', 'turn', 'agent_step', 'session', 'tool_call')
              AND NOT EXISTS (
                SELECT 1
                  FROM telemetry_usage_attributions ak
                 WHERE ak.idempotency_key = e.idempotency_key
              )
            LIMIT 100000
         ) pending`,
      pendingParams,
    );

    const providerExpr = `COALESCE(NULLIF(a.provider, ''), 'unknown')`;
    const apiExpr = `COALESCE(NULLIF(a.api, ''), 'unknown')`;
    const modelExpr = `COALESCE(NULLIF(a.model_resolved, ''), 'unknown')`;
    const modelVerExpr = `COALESCE(a.model_version, '')`;
    const pricingExpr = `COALESCE(est.pricing_status, 'missing_rate')`;
    const groupingMaskSql = `GROUPING(dim_provider, dim_group_id, dim_project_id, dim_connector_id, dim_account_id, dim_bucket)`;
    const rollupDimCaseSql = `CASE ${groupingMaskSql}
              WHEN 63 THEN 'totals'
              WHEN 31 THEN 'by_model'
              WHEN 47 THEN 'by_group'
              WHEN 55 THEN 'by_project'
              WHEN 59 THEN 'by_connector'
              WHEN 61 THEN 'by_account'
              ELSE 'by_bucket'
            END AS rollup_dim`;

    const metricsPromise = this.pool.query(
      `WITH scoped AS (
         SELECT a.calls,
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
                a.attribution_status,
                (jsonb_array_length(a.task_ids) > 1) AS is_multi_task,
                a.shared_group_ids,
                a.occurred_at,
                ${pricingExpr} AS pricing_status,
                ${providerExpr} AS dim_provider,
                ${apiExpr} AS dim_api,
                ${modelExpr} AS dim_model,
                ${modelVerExpr} AS dim_model_version,
                a.group_id::text AS dim_group_id,
                grp.name AS dim_group_name,
                a.project_id::text AS dim_project_id,
                proj.name AS dim_project_name,
                a.connector_id::text AS dim_connector_id,
                COALESCE(NULLIF(BTRIM(conn.display_name), ''), NULLIF(BTRIM(conn.handle), '')) AS dim_connector_name,
                a.account_id::text AS dim_account_id,
                COALESCE(NULLIF(BTRIM(acc.display_name), ''), NULLIF(BTRIM(acc.handle), '')) AS dim_account_name,
                NULLIF(BTRIM(acc.handle), '') AS dim_account_handle,
                ${grainSql} AS dim_bucket
           FROM telemetry_usage_attributions a
           LEFT JOIN telemetry_event_price_estimates est
             ON est.event_id = a.event_id AND est.is_current = TRUE
           LEFT JOIN projects proj ON proj.id = a.project_id
           LEFT JOIN groups grp ON grp.id = a.group_id
           LEFT JOIN principals conn ON conn.id = a.connector_id
           LEFT JOIN principals acc ON acc.id = a.account_id
          WHERE ${filteredWhereSql}
       )
       SELECT ${rollupDimCaseSql},
              dim_provider AS provider,
              dim_api AS api,
              dim_model AS model_resolved,
              dim_model_version AS model_version,
              dim_group_id AS group_id,
              MAX(dim_group_name) AS group_name,
              BOOL_OR(jsonb_array_length(shared_group_ids) > 1) AS has_shared_group,
              dim_project_id AS project_id,
              MAX(dim_project_name) AS project_name,
              dim_connector_id AS connector_id,
              MAX(dim_connector_name) AS connector_name,
              dim_account_id AS account_id,
              MAX(dim_account_name) AS account_name,
              MAX(dim_account_handle) AS account_handle,
              dim_bucket AS bucket_key,
              COUNT(*)::int AS row_count,
              MIN(occurred_at) AS min_occurred_at,
              COALESCE(SUM(calls), 0)::bigint AS calls,
              COALESCE(SUM(calls) FILTER (WHERE pricing_status = 'priced'), 0)::bigint AS priced_calls,
              COALESCE(SUM(calls) FILTER (WHERE pricing_status <> 'priced'), 0)::bigint AS unpriced_calls,
              COALESCE(SUM(calls) FILTER (WHERE pricing_status = 'missing_rate'), 0)::bigint AS missing_rate_calls,
              COALESCE(SUM(calls) FILTER (WHERE pricing_status = 'missing_usage'), 0)::bigint AS missing_usage_calls,
              COALESCE(SUM(calls) FILTER (WHERE usage_present), 0)::bigint AS usage_present_calls,
              COALESCE(SUM(calls) FILTER (WHERE NOT usage_present), 0)::bigint AS missing_usage_metric_calls,
              COALESCE(SUM(calls) FILTER (WHERE duration_present AND duration_ms IS NOT NULL), 0)::bigint AS duration_present_calls,
              COALESCE(SUM(calls) FILTER (WHERE duration_present AND duration_ms IS NOT NULL AND duration_ms = 0), 0)::bigint AS zero_duration_calls,
              COALESCE(SUM(calls) FILTER (WHERE NOT (duration_present AND duration_ms IS NOT NULL)), 0)::bigint AS missing_duration_calls,
              COALESCE(SUM(calls) FILTER (WHERE attribution_status = 'attributed'), 0)::bigint AS attributed_calls,
              COALESCE(SUM(calls) FILTER (WHERE attribution_status = 'partial'), 0)::bigint AS partial_attribution_calls,
              COALESCE(SUM(calls) FILTER (WHERE attribution_status = 'external_connector'), 0)::bigint AS external_connector_calls,
              COALESCE(SUM(calls) FILTER (WHERE attribution_status NOT IN ('attributed', 'partial', 'external_connector')), 0)::bigint AS unattributed_calls,
              COALESCE(SUM(calls) FILTER (WHERE is_multi_task), 0)::bigint AS multi_task_calls,
              COALESCE(SUM(calls) FILTER (WHERE jsonb_array_length(shared_group_ids) > 1), 0)::bigint AS shared_group_membership_calls,
              SUM(input_tokens)::bigint AS input_tokens,
              SUM(standard_input_tokens)::bigint AS standard_input_tokens,
              SUM(output_tokens)::bigint AS output_tokens,
              SUM(cached_read_tokens)::bigint AS cached_read_tokens,
              SUM(cached_write_tokens)::bigint AS cached_write_tokens,
              SUM(reasoning_tokens)::bigint AS reasoning_tokens,
              SUM(tool_tokens)::bigint AS tool_tokens,
              SUM(total_tokens)::bigint AS total_tokens,
              (SUM(duration_ms) FILTER (WHERE duration_present AND duration_ms IS NOT NULL))::bigint AS inference_duration_ms
         FROM scoped
        GROUP BY GROUPING SETS (
          (),
          (dim_provider, dim_api, dim_model, dim_model_version),
          (dim_group_id),
          (dim_project_id),
          (dim_connector_id),
          (dim_account_id),
          (dim_bucket)
        )`,
      tzParams,
    );

    const estimatedPromise = this.pool.query(
      `WITH scoped AS (
         SELECT a.calls,
                ${providerExpr} AS dim_provider,
                ${apiExpr} AS dim_api,
                ${modelExpr} AS dim_model,
                ${modelVerExpr} AS dim_model_version,
                a.group_id::text AS dim_group_id,
                a.project_id::text AS dim_project_id,
                a.connector_id::text AS dim_connector_id,
                a.account_id::text AS dim_account_id,
                ${grainSql} AS dim_bucket,
                est.currency,
                est.estimated_amount,
                COALESCE(est.base_amount, est.estimated_amount) AS base_amount,
                COALESCE(est.discount_amount, 0) AS discount_amount
           FROM telemetry_usage_attributions a
           JOIN telemetry_event_price_estimates est
             ON est.event_id = a.event_id AND est.is_current = TRUE
          WHERE ${filteredWhereSql}
            AND est.pricing_status = 'priced'
            AND est.currency IS NOT NULL
            AND est.estimated_amount IS NOT NULL
       )
       SELECT ${rollupDimCaseSql},
              dim_provider AS provider,
              dim_api AS api,
              dim_model AS model_resolved,
              dim_model_version AS model_version,
              dim_group_id AS group_id,
              dim_project_id AS project_id,
              dim_connector_id AS connector_id,
              dim_account_id AS account_id,
              dim_bucket AS bucket_key,
              currency,
              SUM(estimated_amount)::text AS amount,
              SUM(base_amount)::text AS base_amount,
              SUM(discount_amount)::text AS discount_amount,
              COALESCE(SUM(calls), 0)::bigint AS calls
         FROM scoped
        GROUP BY GROUPING SETS (
          (currency),
          (dim_provider, dim_api, dim_model, dim_model_version, currency),
          (dim_group_id, currency),
          (dim_project_id, currency),
          (dim_connector_id, currency),
          (dim_account_id, currency),
          (dim_bucket, currency)
        )`,
      tzParams,
    );

    const actualPromise = this.pool.query(
      `WITH scoped AS (
         SELECT a.calls,
                ${providerExpr} AS dim_provider,
                ${apiExpr} AS dim_api,
                ${modelExpr} AS dim_model,
                ${modelVerExpr} AS dim_model_version,
                a.group_id::text AS dim_group_id,
                a.project_id::text AS dim_project_id,
                a.connector_id::text AS dim_connector_id,
                a.account_id::text AS dim_account_id,
                ${grainSql} AS dim_bucket,
                a.provider_actual_currency AS currency,
                a.provider_actual_amount AS actual_amount
           FROM telemetry_usage_attributions a
          WHERE ${filteredWhereSql}
            AND a.provider_actual_amount IS NOT NULL
            AND a.provider_actual_currency IS NOT NULL
            AND a.provider_actual_basis IN ('provider', 'reconciled')
       )
       SELECT ${rollupDimCaseSql},
              dim_provider AS provider,
              dim_api AS api,
              dim_model AS model_resolved,
              dim_model_version AS model_version,
              dim_group_id AS group_id,
              dim_project_id AS project_id,
              dim_connector_id AS connector_id,
              dim_account_id AS account_id,
              dim_bucket AS bucket_key,
              currency,
              SUM(actual_amount)::text AS amount,
              COALESCE(SUM(calls), 0)::bigint AS calls
         FROM scoped
        GROUP BY GROUPING SETS (
          (currency),
          (dim_provider, dim_api, dim_model, dim_model_version, currency),
          (dim_group_id, currency),
          (dim_project_id, currency),
          (dim_connector_id, currency),
          (dim_account_id, currency),
          (dim_bucket, currency)
        )`,
      tzParams,
    );

    const wcTotalPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, { selectSql: '', colsSql: '' }),
      baseParams,
    );
    const wcModelPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, {
        selectSql: `${providerExpr} AS dim_provider, ${apiExpr} AS dim_api, ${modelExpr} AS dim_model, ${modelVerExpr} AS dim_model_version,`,
        colsSql: 'dim_provider, dim_api, dim_model, dim_model_version',
      }),
      baseParams,
    );
    const wcGroupPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, {
        selectSql: 'a.group_id::text AS dim_group_id,',
        colsSql: 'dim_group_id',
      }),
      baseParams,
    );
    const wcProjectPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, {
        selectSql: 'a.project_id::text AS dim_project_id,',
        colsSql: 'dim_project_id',
      }),
      baseParams,
    );
    const wcConnectorPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, {
        selectSql: 'a.connector_id::text AS dim_connector_id,',
        colsSql: 'dim_connector_id',
      }),
      baseParams,
    );
    const wcAccountPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, {
        selectSql: 'a.account_id::text AS dim_account_id,',
        colsSql: 'dim_account_id',
      }),
      baseParams,
    );
    const wcBucketPromise = this.pool.query(
      buildWallClockSql(filteredWhereSql, {
        selectSql: `${grainSql} AS dim_bucket,`,
        colsSql: 'dim_bucket',
      }),
      tzParams,
    );

    const fxMode = options.currencyConversion ?? settings.fxConversionMode;
    const targetCurrency = (options.targetCurrency?.trim().toUpperCase()) || settings.defaultCurrency;
    const fxParams = [...baseParams, targetCurrency];
    const targetCurParam = `$${fxParams.length}`;
    const fxPromise = fxMode === 'explicit_dated_fx'
      ? this.pool.query(
        `SELECT est.currency,
                fx.rate IS NOT NULL AS has_rate,
                COALESCE(SUM(a.calls), 0)::bigint AS calls,
                SUM(est.estimated_amount)::text AS same_cur_amount,
                SUM(CASE WHEN fx.rate IS NOT NULL THEN ROUND(est.estimated_amount * fx.rate, 8) ELSE 0 END)::text AS converted_amount
           FROM telemetry_usage_attributions a
           JOIN telemetry_event_price_estimates est
             ON est.event_id = a.event_id AND est.is_current = TRUE
           LEFT JOIN LATERAL (
             SELECT r.rate
               FROM model_fx_rates r
              WHERE r.from_currency = est.currency
                AND r.to_currency = ${targetCurParam}
                AND a.occurred_at >= r.effective_from
                AND (r.effective_to IS NULL OR a.occurred_at < r.effective_to)
              ORDER BY r.effective_from ASC
              LIMIT 1
           ) fx ON est.currency <> ${targetCurParam}
          WHERE ${filteredWhereSql}
            AND est.pricing_status = 'priced'
            AND est.currency IS NOT NULL
            AND est.estimated_amount IS NOT NULL
          GROUP BY est.currency, (fx.rate IS NOT NULL)`,
        fxParams,
      )
      : Promise.resolve(null);

    const page = Math.max(1, Math.trunc(options.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Math.trunc(options.pageSize ?? 50)));
    const offset = (page - 1) * pageSize;
    const drillDownParams = [...baseParams, pageSize, offset];
    const limitParam = `$${drillDownParams.length - 1}`;
    const offsetParam = `$${drillDownParams.length}`;
    const drillDownPromise = this.pool.query(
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
              a.provider_actual_amount,
              a.provider_actual_currency,
              a.provider_actual_basis,
              ${pricingExpr} AS pricing_status,
              est.price_version_id::text AS price_version_id,
              est.currency,
              est.base_amount,
              est.discount_amount,
              est.estimated_amount
         FROM telemetry_usage_attributions a
         LEFT JOIN telemetry_event_price_estimates est
           ON est.event_id = a.event_id AND est.is_current = TRUE
         LEFT JOIN principals acc ON acc.id = a.account_id
         LEFT JOIN projects proj ON proj.id = a.project_id
         LEFT JOIN groups grp ON grp.id = a.group_id
        WHERE ${filteredWhereSql}
        ORDER BY a.occurred_at DESC, a.event_id DESC
        LIMIT ${limitParam} OFFSET ${offsetParam}`,
      drillDownParams,
    );

    const [
      pendingRes,
      metricsRes,
      estimatedRes,
      actualRes,
      wcTotalRes,
      wcModelRes,
      wcGroupRes,
      wcProjectRes,
      wcConnectorRes,
      wcAccountRes,
      wcBucketRes,
      fxRes,
      drillDownRes,
    ] = await Promise.all([
      pendingPromise,
      metricsPromise,
      estimatedPromise,
      actualPromise,
      wcTotalPromise,
      wcModelPromise,
      wcGroupPromise,
      wcProjectPromise,
      wcConnectorPromise,
      wcAccountPromise,
      wcBucketPromise,
      fxPromise,
      drillDownPromise,
    ]);

    const pendingBackfillCount = Number(pendingRes.rows[0]?.cnt ?? 0);

    const estimatedByKey = new Map<string, CurrencyAmountSummary[]>();
    for (const r of estimatedRes.rows as Array<Record<string, unknown>>) {
      if (!r.currency || r.amount === null || r.amount === undefined) continue;
      const key = rollupKeyFromRow(r, String(r.rollup_dim));
      addChargeToMap(estimatedByKey, key, {
        currency: String(r.currency),
        amount: formatScaledDecimal(parseDecimalToScaled(String(r.amount)), 8),
        baseAmount: formatScaledDecimal(parseDecimalToScaled(String(r.base_amount ?? r.amount)), 8),
        discountAmount: formatScaledDecimal(parseDecimalToScaled(String(r.discount_amount ?? '0')), 8),
        calls: Number(r.calls ?? 0),
      });
    }

    const actualByKey = new Map<string, CurrencyAmountSummary[]>();
    for (const r of actualRes.rows as Array<Record<string, unknown>>) {
      if (!r.currency || r.amount === null || r.amount === undefined) continue;
      const key = rollupKeyFromRow(r, String(r.rollup_dim));
      addChargeToMap(actualByKey, key, {
        currency: String(r.currency),
        amount: formatScaledDecimal(parseDecimalToScaled(String(r.amount)), 8),
        calls: Number(r.calls ?? 0),
      });
    }

    const wcTotalMs = parseOptionalCount(wcTotalRes.rows[0]?.wall_clock_duration_ms);
    const wcModelMap = new Map<string, number | null>();
    for (const r of wcModelRes.rows as Array<Record<string, unknown>>) {
      const key = `model:${String(r.dim_provider ?? 'unknown')}|${String(r.dim_api ?? 'unknown')}|${String(r.dim_model ?? 'unknown')}|${String(r.dim_model_version ?? '')}`;
      wcModelMap.set(key, parseOptionalCount(r.wall_clock_duration_ms));
    }
    const wcGroupMap = new Map<string, number | null>();
    for (const r of wcGroupRes.rows as Array<Record<string, unknown>>) {
      const key = `group:${r.dim_group_id ? String(r.dim_group_id) : '__unattributed__'}`;
      wcGroupMap.set(key, parseOptionalCount(r.wall_clock_duration_ms));
    }
    const wcProjectMap = new Map<string, number | null>();
    for (const r of wcProjectRes.rows as Array<Record<string, unknown>>) {
      const key = `project:${r.dim_project_id ? String(r.dim_project_id) : '__unattributed__'}`;
      wcProjectMap.set(key, parseOptionalCount(r.wall_clock_duration_ms));
    }
    const wcConnectorMap = new Map<string, number | null>();
    for (const r of wcConnectorRes.rows as Array<Record<string, unknown>>) {
      const key = `connector:${r.dim_connector_id ? String(r.dim_connector_id) : '__unattributed__'}`;
      wcConnectorMap.set(key, parseOptionalCount(r.wall_clock_duration_ms));
    }
    const wcAccountMap = new Map<string, number | null>();
    for (const r of wcAccountRes.rows as Array<Record<string, unknown>>) {
      const key = `account:${r.dim_account_id ? String(r.dim_account_id) : '__unattributed__'}`;
      wcAccountMap.set(key, parseOptionalCount(r.wall_clock_duration_ms));
    }
    const wcBucketMap = new Map<string, number | null>();
    for (const r of wcBucketRes.rows as Array<Record<string, unknown>>) {
      const key = `bucket:${String(r.dim_bucket ?? '')}`;
      wcBucketMap.set(key, parseOptionalCount(r.wall_clock_duration_ms));
    }

    const totalsRow = (metricsRes.rows as Array<Record<string, unknown>>).find(
      (r) => r.rollup_dim === 'totals',
    );
    if (recordedFrom === null && totalsRow?.min_occurred_at) {
      const parsed = new Date(String(totalsRow.min_occurred_at));
      if (!Number.isNaN(parsed.getTime())) recordedFrom = parsed.toISOString();
    }

    const coverage: UsageCoverageSummary = {
      totalCalls: Number(totalsRow?.calls ?? 0),
      pricedCalls: Number(totalsRow?.priced_calls ?? 0),
      unpricedCalls: Number(totalsRow?.unpriced_calls ?? 0),
      missingRateCalls: Number(totalsRow?.missing_rate_calls ?? 0),
      missingUsageCalls: Number(totalsRow?.missing_usage_calls ?? 0),
      usagePresentCalls: Number(totalsRow?.usage_present_calls ?? 0),
      missingUsageMetricCalls: Number(totalsRow?.missing_usage_metric_calls ?? 0),
      durationPresentCalls: Number(totalsRow?.duration_present_calls ?? 0),
      zeroDurationCalls: Number(totalsRow?.zero_duration_calls ?? 0),
      missingDurationCalls: Number(totalsRow?.missing_duration_calls ?? 0),
      attributedCalls: Number(totalsRow?.attributed_calls ?? 0),
      partialAttributionCalls: Number(totalsRow?.partial_attribution_calls ?? 0),
      unattributedCalls: Number(totalsRow?.unattributed_calls ?? 0),
      externalConnectorCalls: Number(totalsRow?.external_connector_calls ?? 0),
      multiTaskCalls: Number(totalsRow?.multi_task_calls ?? 0),
      sharedGroupMembershipCalls: Number(totalsRow?.shared_group_membership_calls ?? 0),
    };

    const totalTokensSummary = buildTokenSummaryFromRow(totalsRow);
    const totalDurationSummary = buildDurationSummary(
      parseOptionalCount(totalsRow?.inference_duration_ms),
      wcTotalMs,
      coverage.durationPresentCalls,
      coverage.zeroDurationCalls,
      coverage.missingDurationCalls,
    );
    const totalEstimated = getSortedCharges(estimatedByKey, 'totals');
    const totalActual = getSortedCharges(actualByKey, 'totals');

    let convertedEstimate: ConvertedCurrencySummary | null = null;
    if (fxMode === 'explicit_dated_fx') {
      let convertedScaled = 0n;
      let convertedCalls = 0;
      const unconvertedCurrencies = new Set<string>();
      let unconvertedCalls = 0;
      for (const r of (fxRes?.rows ?? []) as Array<Record<string, unknown>>) {
        const currency = r.currency ? String(r.currency) : '';
        if (!currency) continue;
        const calls = Number(r.calls ?? 0);
        if (currency === targetCurrency) {
          if (r.same_cur_amount !== null && r.same_cur_amount !== undefined) {
            convertedScaled += parseDecimalToScaled(String(r.same_cur_amount));
          }
          convertedCalls += calls;
        } else if (Boolean(r.has_rate)) {
          if (r.converted_amount !== null && r.converted_amount !== undefined) {
            convertedScaled += parseDecimalToScaled(String(r.converted_amount));
          }
          convertedCalls += calls;
        } else {
          unconvertedCurrencies.add(currency);
          unconvertedCalls += calls;
        }
      }
      convertedEstimate = {
        targetCurrency,
        amount: formatScaledDecimal(convertedScaled, 8),
        convertedCalls,
        unconvertedCurrencies: [...unconvertedCurrencies].sort(),
        unconvertedCalls,
      };
    }

    const modelBreakdown: ModelUsageBreakdownRow[] = [];
    const groupRollups: GroupRollupRow[] = [];
    const projectRollups: ProjectRollupRow[] = [];
    const connectorRollups: ConnectorRollupRow[] = [];
    const accountRollups: AccountRollupRow[] = [];
    const timeBuckets: TimeBucketUsageRow[] = [];

    for (const r of metricsRes.rows as Array<Record<string, unknown>>) {
      const dim = String(r.rollup_dim);
      if (dim === 'totals') continue;
      const key = rollupKeyFromRow(r, dim);
      const calls = Number(r.calls ?? 0);
      const pricedCalls = Number(r.priced_calls ?? 0);
      const unpricedCalls = Number(r.unpriced_calls ?? 0);
      const tokens = buildTokenSummaryFromRow(r);
      const estimatedCharges = getSortedCharges(estimatedByKey, key);
      const actualCharges = getSortedCharges(actualByKey, key);
      const presentCalls = Number(r.duration_present_calls ?? 0);
      const zeroDurationCalls = Number(r.zero_duration_calls ?? 0);
      const missingDurationCalls = Number(r.missing_duration_calls ?? 0);
      const inferenceDurationMs = parseOptionalCount(r.inference_duration_ms);

      if (dim === 'by_model') {
        modelBreakdown.push({
          provider: r.provider ? String(r.provider) : 'unknown',
          api: r.api ? String(r.api) : 'unknown',
          model: r.model_resolved ? String(r.model_resolved) : 'unknown',
          modelVersion: String(r.model_version ?? ''),
          calls,
          pricedCalls,
          unpricedCalls,
          tokens,
          duration: buildDurationSummary(
            inferenceDurationMs,
            wcModelMap.get(key) ?? null,
            presentCalls,
            zeroDurationCalls,
            missingDurationCalls,
          ),
          estimatedCharges,
          actualCharges,
        });
      } else if (dim === 'by_group') {
        const groupId = r.group_id ? String(r.group_id) : null;
        const attributionKind: GroupRollupRow['attributionKind'] =
          groupId === null
            ? 'unattributed'
            : Boolean(r.has_shared_group)
              ? 'home_group'
              : 'single_membership';
        groupRollups.push({
          groupId,
          groupName: groupId === null ? 'Unattributed Group' : (r.group_name ? String(r.group_name) : groupId),
          attributionKind,
          calls,
          pricedCalls,
          unpricedCalls,
          tokens,
          duration: buildDurationSummary(
            inferenceDurationMs,
            wcGroupMap.get(key) ?? null,
            presentCalls,
            zeroDurationCalls,
            missingDurationCalls,
          ),
          estimatedCharges,
          actualCharges,
        });
      } else if (dim === 'by_project') {
        const projectId = r.project_id ? String(r.project_id) : null;
        projectRollups.push({
          projectId,
          projectName: projectId === null ? 'Unattributed Project' : (r.project_name ? String(r.project_name) : projectId),
          calls,
          pricedCalls,
          unpricedCalls,
          tokens,
          duration: buildDurationSummary(
            inferenceDurationMs,
            wcProjectMap.get(key) ?? null,
            presentCalls,
            zeroDurationCalls,
            missingDurationCalls,
          ),
          estimatedCharges,
          actualCharges,
        });
      } else if (dim === 'by_connector') {
        const connectorId = r.connector_id ? String(r.connector_id) : null;
        connectorRollups.push({
          connectorId,
          connectorName: connectorId === null ? 'Unattributed Connector' : (r.connector_name ? String(r.connector_name) : connectorId),
          calls,
          pricedCalls,
          unpricedCalls,
          tokens,
          duration: buildDurationSummary(
            inferenceDurationMs,
            wcConnectorMap.get(key) ?? null,
            presentCalls,
            zeroDurationCalls,
            missingDurationCalls,
          ),
          estimatedCharges,
          actualCharges,
        });
      } else if (dim === 'by_account') {
        const accountId = r.account_id ? String(r.account_id) : null;
        accountRollups.push({
          accountId,
          accountName: accountId === null ? 'Unattributed Account' : (r.account_name ? String(r.account_name) : accountId),
          accountHandle: accountId === null ? null : (r.account_handle ? String(r.account_handle) : null),
          calls,
          pricedCalls,
          unpricedCalls,
          tokens,
          duration: buildDurationSummary(
            inferenceDurationMs,
            wcAccountMap.get(key) ?? null,
            presentCalls,
            zeroDurationCalls,
            missingDurationCalls,
          ),
          estimatedCharges,
          actualCharges,
        });
      } else if (dim === 'by_bucket') {
        timeBuckets.push({
          bucket: String(r.bucket_key ?? ''),
          timezone: billingTimezone,
          calls,
          pricedCalls,
          unpricedCalls,
          tokens,
          duration: buildDurationSummary(
            inferenceDurationMs,
            wcBucketMap.get(key) ?? null,
            presentCalls,
            zeroDurationCalls,
            missingDurationCalls,
          ),
          estimatedCharges,
          actualCharges,
        });
      }
    }

    modelBreakdown.sort((a, b) => b.calls - a.calls || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
    groupRollups.sort((a, b) => (a.groupId === null ? 1 : b.groupId === null ? -1 : b.calls - a.calls || a.groupName.localeCompare(b.groupName)));
    projectRollups.sort((a, b) => (a.projectId === null ? 1 : b.projectId === null ? -1 : b.calls - a.calls || a.projectName.localeCompare(b.projectName)));
    connectorRollups.sort((a, b) => (a.connectorId === null ? 1 : b.connectorId === null ? -1 : b.calls - a.calls || a.connectorName.localeCompare(b.connectorName)));
    accountRollups.sort((a, b) => (a.accountId === null ? 1 : b.accountId === null ? -1 : b.calls - a.calls || a.accountName.localeCompare(b.accountName)));
    timeBuckets.sort((a, b) => a.bucket.localeCompare(b.bucket));

    // Reconciliation check
    const groupRollupCallsSum = groupRollups.reduce((s, g) => s + g.calls, 0);
    const projectRollupCallsSum = projectRollups.reduce((s, p) => s + p.calls, 0);
    const connectorRollupCallsSum = connectorRollups.reduce((s, c) => s + c.calls, 0);
    const accountRollupCallsSum = accountRollups.reduce((s, a) => s + a.calls, 0);
    const groupEstimatedDeltaByCurrency = computeCurrencyDelta(
      totalEstimated,
      groupRollups.flatMap((g) => g.estimatedCharges),
    );
    const projectEstimatedDeltaByCurrency = computeCurrencyDelta(
      totalEstimated,
      projectRollups.flatMap((p) => p.estimatedCharges),
    );
    const connectorEstimatedDeltaByCurrency = computeCurrencyDelta(
      totalEstimated,
      connectorRollups.flatMap((c) => c.estimatedCharges),
    );
    const accountEstimatedDeltaByCurrency = computeCurrencyDelta(
      totalEstimated,
      accountRollups.flatMap((a) => a.estimatedCharges),
    );
    const reconciled =
      groupRollupCallsSum === coverage.totalCalls
      && projectRollupCallsSum === coverage.totalCalls
      && connectorRollupCallsSum === coverage.totalCalls
      && accountRollupCallsSum === coverage.totalCalls
      && Object.values(groupEstimatedDeltaByCurrency).every((v) => parseDecimalToScaled(v) === 0n)
      && Object.values(projectEstimatedDeltaByCurrency).every((v) => parseDecimalToScaled(v) === 0n)
      && Object.values(connectorEstimatedDeltaByCurrency).every((v) => parseDecimalToScaled(v) === 0n)
      && Object.values(accountEstimatedDeltaByCurrency).every((v) => parseDecimalToScaled(v) === 0n);

    // Paginated Drill-Down (ONLY the requested page fetched from PostgreSQL)
    const totalRows = Number(totalsRow?.row_count ?? 0);
    const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
    const pagedRows: UsageDrillDownRow[] = (drillDownRes.rows as Array<Record<string, unknown>>).map((r) => ({
      eventId: String(r.event_id),
      occurredAt: new Date(String(r.occurred_at)).toISOString(),
      observedAt: new Date(String(r.observed_at)).toISOString(),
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
      attributionStatus: r.attribution_status as UsageAttributionStatus,
      attributionNotes: r.attribution_notes ? String(r.attribution_notes) : null,
      provider: r.provider ? String(r.provider) : null,
      api: r.api ? String(r.api) : null,
      model: r.model_resolved ? String(r.model_resolved) : null,
      modelVersion: String(r.model_version ?? ''),
      calls: Number(r.calls ?? 1),
      inputTokens: parseOptionalCount(r.input_tokens),
      standardInputTokens: parseOptionalCount(r.standard_input_tokens),
      cachedReadTokens: parseOptionalCount(r.cached_read_tokens),
      cachedWriteTokens: parseOptionalCount(r.cached_write_tokens),
      outputTokens: parseOptionalCount(r.output_tokens),
      reasoningTokens: parseOptionalCount(r.reasoning_tokens),
      toolTokens: parseOptionalCount(r.tool_tokens),
      totalTokens: parseOptionalCount(r.total_tokens),
      durationMs: parseOptionalCount(r.duration_ms),
      pricingStatus: r.pricing_status as PricingStatus,
      priceVersionId: r.price_version_id ? String(r.price_version_id) : null,
      currency: r.currency ? String(r.currency) : null,
      baseAmount: formatOptionalDecimal(r.base_amount),
      discountAmount: formatOptionalDecimal(r.discount_amount),
      estimatedAmount: formatOptionalDecimal(r.estimated_amount),
      actualAmount: formatOptionalDecimal(r.provider_actual_amount),
      actualCurrency: r.provider_actual_currency ? String(r.provider_actual_currency) : null,
      actualBasis: r.provider_actual_basis ? String(r.provider_actual_basis) : null,
    }));

    return {
      audience: scope.kind === 'estate' ? 'estate' : 'own',
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      recordedFrom,
      pendingBackfillCount,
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
        connectorRollupCallsSum,
        accountRollupCallsSum,
        callsDeltaGroup: coverage.totalCalls - groupRollupCallsSum,
        callsDeltaProject: coverage.totalCalls - projectRollupCallsSum,
        callsDeltaConnector: coverage.totalCalls - connectorRollupCallsSum,
        callsDeltaAccount: coverage.totalCalls - accountRollupCallsSum,
        estimatedByCurrency: totalEstimated,
        groupEstimatedDeltaByCurrency,
        projectEstimatedDeltaByCurrency,
        connectorEstimatedDeltaByCurrency,
        accountEstimatedDeltaByCurrency,
        reconciled,
      },
      modelBreakdown,
      groupRollups,
      projectRollups,
      connectorRollups,
      accountRollups,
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
export { addDecimalStrings };
export const usageCostAnalyticsService = new UsageCostAnalyticsService();
