/**
 * TelemetryAdapterHealthService — the §8.3 adapter-health WRITER for the
 * ingest paths (RH-TW1b slice 1, card `dac2ca71`; design `7d5c0cdc` §3.1 item
 * 1 "surfaced on adapter health", §8.3).
 *
 * It writes the migration-055 `session_adapter_health` table, which
 * `GET /sessions/pipeline-health` already reads; no schema change is needed:
 * the per-request counters live in the row's existing `safe_details` JSONB.
 *
 * THE ROW SET IS BOUNDED BY CONSTRUCTION (the lesson candidate A's drill
 * measured: a counted cap in a `WHERE` does not hold under concurrency). Both
 * key columns are RECEIVER-KNOWN: `source` is one of the closed ingest-path
 * names below, and `source_instance` is the owning Connector's principal id,
 * which exists only by an authenticated administrative act. No payload can add
 * a row, so no cap is needed. The counter KEYS inside `safe_details.counts`
 * are equally closed: refusal codes, translation ids and fixed names.
 *
 * ONE STATEMENT per request: the counters are added inside the
 * `ON CONFLICT ... DO UPDATE`, which holds the row lock, so two concurrent
 * requests for one Connector both land — there is no read-modify-write.
 *
 * Metadata only (§6.5.3): counts, codes, versions and timestamps. Never a
 * payload byte, never a producer string.
 */
import type { Pool } from 'pg';
import { pool as defaultPool, telemetryReadPool } from '../db/connection';
import { telemetryAcceptedMajorsAdvertisement } from '../utils/telemetryEnvelopeValidator';
import { connectorRegistryPredicateSql } from '../utils/connectorRegistry';
import { MAX_CHAIN_DEPTH } from './DelegationService';
import { renderTelemetryScopeSql, type TelemetryReadScope } from './TelemetryReadScope';

export const TELEMETRY_ADAPTER_SOURCES = {
  otlpHttp: 'otlp-http',
  // RH-TW1b slice 2: the OTLP/gRPC listener, its own row per Connector so an
  // operator can see which transport a producer is actually using.
  otlpGrpc: 'otlp-grpc',
  nativeEnvelope: 'native-envelope',
  // Telemetry design v3 section 3.3 (TQ4 A): a Connector's own COLLECTOR,
  // reporting its refusals as `kind: 'health'` envelopes
  // (`connector.collector.refused.<CODE>`), one row per Connector with the
  // per-product state in `safe_details.products`.
  collector: 'collector',
} as const;
export type TelemetryAdapterSource = (typeof TELEMETRY_ADAPTER_SOURCES)[keyof typeof TELEMETRY_ADAPTER_SOURCES];

/** OTLP protocol versions the receiver accepts, advertised with the envelope majors. */
export const TELEMETRY_OTLP_ACCEPTED_VERSIONS: readonly string[] = ['v1'];

const COUNTER_KEY_RE = /^[a-z][a-z0-9_.\-]{0,63}$|^rejected\.[A-Z][A-Z0-9_]{2,63}$/;
/** A refusal code as health records it: an upper-case closed-vocabulary word. */
export const TELEMETRY_HEALTH_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
/** A product key as the per-product health map holds it (the ingest product grammar). */
const HEALTH_PRODUCT_RE = /^[A-Za-z0-9._\-]{1,64}$/;

/**
 * Refusals that mean the Connector is MISCONFIGURED rather than that one
 * record was bad: a product its descriptor does not declare, or a schema major
 * this board does not read. Such a refusal degrades the row even when other
 * records in the same request were accepted, so a mixed batch can no longer
 * overwrite the refusal with `healthy` (design v3 section 3.3, R2-N2).
 */
export const TELEMETRY_DECLARATION_REFUSALS: readonly string[] = [
  'TELEMETRY_PRODUCT_NOT_DECLARED', 'OTLP_PRODUCT_NOT_DECLARED', 'UNSUPPORTED_SCHEMA_MAJOR',
];

/**
 * Expected Tier-0 OTLP translation skips (untranslated optional events, metrics
 * or Codex start-up prewarm records). Counted in `counts['rejected.<CODE>']`
 * for diagnostics, but never a connector degradation.
 */
export const TELEMETRY_BENIGN_SKIP_CODES: readonly string[] = [
  'OTLP_EVENT_NOT_TRANSLATED',
  'OTLP_METRIC_NOT_TRANSLATED',
  'OTLP_CHANNEL_NOT_TRANSLATED',
  'OTLP_NO_TRANSLATION',
  'OTLP_TEMPORALITY_NOT_TRANSLATED',
  'OTLP_CODEX_PREWARM',
];

/** How long a row keeps naming its last refusal after it recovered. */
export const TELEMETRY_HEALTH_LAST_ERROR_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The collector health envelope's refusal marker: `connector.collector.refused.<CODE>`. */
export const COLLECTOR_REFUSED_PREFIX = 'connector.collector.refused.';

/**
 * Card 802d42a3 (owner ruling E1216): the Connector DECLARES that it collects
 * no plan quota for a product (its collector is not configured). A declared
 * state, never a refusal: the collector row reads `not-collected`, which does
 * not degrade the Connector, and its plan-window snapshots stop counting.
 */
export const COLLECTOR_NOT_CONFIGURED_MARKER = 'connector.collector.not_configured';

/** The reason code a `not-collected` collector row carries. */
export const COLLECTOR_NOT_CONFIGURED_CODE = 'COLLECTOR_NOT_CONFIGURED';

/** The status the API names a declared not-collected collector row with (stored as `unavailable`). */
export const COLLECTOR_NOT_COLLECTED = 'not-collected';

/**
 * Card 802d42a3: a collector row, or a quota snapshot's error, older than this
 * has aged out. A configured collector reports every five minutes and a
 * declared not-collected one every hour, so two hours of silence means the
 * collector is gone: the row reads `stale` and degrades nothing, and the
 * snapshot error stops counting.
 */
export const TELEMETRY_COLLECTOR_STALE_MS = 2 * 60 * 60 * 1000;

/** Adapter statuses that do NOT degrade a Connector. */
const NON_DEGRADING_STATUSES: readonly string[] = ['healthy', COLLECTOR_NOT_COLLECTED, 'stale'];

export interface TelemetryAdapterHealthReport {
  source: TelemetryAdapterSource;
  connectorId: string;
  adapterVersion: string;
  /** Counter increments for this request. Keys from a closed vocabulary. */
  counts: Record<string, number>;
  /** The refusal code that dominated this request, if any. */
  reasonCode: string | null;
  accepted: number;
  rejected: number;
  /** Latest source-side timestamp seen in the request. */
  lastSourceAt: Date | null;
  /** Receiver clock minus that timestamp, in whole milliseconds. Never applied to an event. */
  clockSkewMs: number | null;
  /** Extra non-counter facts (signal, encoding). Closed vocabularies only. */
  facts?: Record<string, string>;
}

/**
 * healthy: something was accepted, or nothing was refused.
 * degraded: everything this request carried was refused.
 */
export function adapterStatusFor(
  report: Pick<TelemetryAdapterHealthReport, 'accepted' | 'rejected'> & { reasonCode?: string | null; benignSkipsOnly?: boolean },
): 'healthy' | 'degraded' {
  if (report.benignSkipsOnly) return 'healthy';
  if (report.rejected > 0 && report.reasonCode && TELEMETRY_BENIGN_SKIP_CODES.includes(report.reasonCode) && report.accepted === 0) {
    return 'healthy';
  }
  if (report.rejected > 0 && report.accepted === 0) return 'degraded';
  // A declaration or schema refusal degrades a MIXED request too.
  if (report.rejected > 0 && report.reasonCode && TELEMETRY_DECLARATION_REFUSALS.includes(report.reasonCode)) {
    return 'degraded';
  }
  return 'healthy';
}

/** One product's collector state, as `safe_details.products[product]` holds it. */
export interface CollectorProductHealth {
  status: 'healthy' | 'degraded' | 'not-collected';
  reasonCode: string | null;
  checkedAt: string;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
}

/** One Connector's health as `GET /telemetry/adapter-health` answers it. */
export interface TelemetryConnectorHealth {
  connectorId: string;
  connectorHandle: string | null;
  connectorDisplayName: string | null;
  status: 'healthy' | 'degraded' | 'unknown';
  /**
   * Card 802d42a3: whether plan quota windows are read for this Connector —
   * `collected` (a recent collector row), `not-collected` (declared off),
   * `stale` (the collector stopped reporting) or `none` (never reported).
   */
  quotaCollection: 'collected' | 'not-collected' | 'stale' | 'none';
  adapters: Array<{
    source: string;
    adapterVersion: string | null;
    status: string;
    reasonCode: string | null;
    lastSuccessAt: string | null;
    lastErrorAt: string | null;
    lastErrorCode: string | null;
    checkedAt: string | null;
    products: Record<string, CollectorProductHealth>;
    counts: Record<string, number>;
  }>;
  quotas: Array<{ provider: string; status: string | null; errorCode: string | null; checkedAt: string | null }>;
}

/**
 * What a STORED `kind: 'health'` record says about its collector, or
 * `undefined` when it is not a health record. The collector names its event in
 * `outcome.error_type` (Tier 0 keeps that class-name-shaped field):
 * `connector.collector.refused.<CODE>` is a refusal with that code, and an
 * `outcome.status` of `error` or `blocked` is a refusal too (its code from the
 * same marker, else `COLLECTOR_ERROR`). Anything else is a healthy cycle.
 * Only the closed code grammar is ever recorded — never free text.
 */
export function collectorHealthOf(record: {
  kind?: string | null; outcomeStatus?: string | null; errorType?: string | null;
}): { code: string | null; notCollected?: true } | undefined {
  if (record.kind !== 'health') return undefined;
  const errorType = record.errorType ?? '';
  if (errorType === COLLECTOR_NOT_CONFIGURED_MARKER) return { code: null, notCollected: true };
  const marked = errorType.startsWith(COLLECTOR_REFUSED_PREFIX)
    ? errorType.slice(COLLECTOR_REFUSED_PREFIX.length) : null;
  if (marked !== null) return { code: TELEMETRY_HEALTH_CODE_RE.test(marked) ? marked : 'COLLECTOR_ERROR' };
  if (record.outcomeStatus === 'error' || record.outcomeStatus === 'blocked') return { code: 'COLLECTOR_ERROR' };
  return { code: null };
}

export class TelemetryAdapterHealthService {
  // Item 25: `record` writes on the main pool; the health READ goes to the
  // separate small telemetry read pool. An injected pool (tests) serves both.
  constructor(
    private readonly pool: Pool = defaultPool,
    private readonly readPool: Pool = pool === defaultPool ? (telemetryReadPool ?? defaultPool) : pool,
  ) {}

  async record(report: TelemetryAdapterHealthReport, now: Date = new Date()): Promise<void> {
    const counts: Record<string, number> = {};
    for (const [key, value] of Object.entries(report.counts)) {
      if (!COUNTER_KEY_RE.test(key)) throw new Error('adapter health counter keys are a closed vocabulary');
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('adapter health counters are non-negative integers');
      if (value > 0) counts[key] = value;
    }
    const advertisement = telemetryAcceptedMajorsAdvertisement();
    // A declaration or schema refusal anywhere in the request names the row,
    // even when other records were accepted (design v3 section 3.3, R2-N2).
    const declaration = report.rejected > 0
      ? TELEMETRY_DECLARATION_REFUSALS.find((code) => (counts[`rejected.${code}`] ?? 0) > 0) ?? null
      : null;
    const rejectedCodes = Object.entries(counts)
      .filter(([key, val]) => key.startsWith('rejected.') && val > 0)
      .map(([key]) => key.slice('rejected.'.length));
    const nonBenignCountCode = rejectedCodes.find((code) => !TELEMETRY_BENIGN_SKIP_CODES.includes(code)) ?? null;
    const reportReasonIsBenign = Boolean(report.reasonCode && TELEMETRY_BENIGN_SKIP_CODES.includes(report.reasonCode));
    const benignSkipsOnly = report.rejected > 0
      && declaration === null
      && nonBenignCountCode === null
      && (rejectedCodes.length > 0 || reportReasonIsBenign)
      && (report.reasonCode === null || reportReasonIsBenign);
    const reasonCode = benignSkipsOnly
      ? null
      : declaration ?? (reportReasonIsBenign ? nonBenignCountCode : report.reasonCode);
    const lastErrorCode = !benignSkipsOnly && report.rejected > 0 && reasonCode && TELEMETRY_HEALTH_CODE_RE.test(reasonCode)
      ? reasonCode : null;
    const details = {
      schemaFamily: advertisement.schemaFamily,
      acceptedMajors: advertisement.acceptedMajors,
      acceptedOtlpVersions: TELEMETRY_OTLP_ACCEPTED_VERSIONS,
      lastClockSkewMs: report.clockSkewMs,
      ...(report.facts ?? {}),
      // Kept across later clean requests (the merge below only overwrites a
      // key the new request carries), so a recovery never erases the last
      // refusal silently; readers show it for `TELEMETRY_HEALTH_LAST_ERROR_WINDOW_MS`.
      ...(lastErrorCode ? { lastErrorCode, lastErrorAt: now.toISOString() } : {}),
      counts,
    };
    const status = adapterStatusFor({ ...report, reasonCode, benignSkipsOnly });
    await this.pool.query(
      `INSERT INTO session_adapter_health (
         source, source_instance, adapter_version, status, reason_code,
         last_source_at, last_success_at, last_error_at, checked_at, safe_details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       ON CONFLICT (source, source_instance) DO UPDATE SET
         adapter_version = EXCLUDED.adapter_version,
         status = EXCLUDED.status,
         reason_code = EXCLUDED.reason_code,
         last_source_at = GREATEST(session_adapter_health.last_source_at, EXCLUDED.last_source_at),
         last_success_at = COALESCE(EXCLUDED.last_success_at, session_adapter_health.last_success_at),
         last_error_at = COALESCE(EXCLUDED.last_error_at, session_adapter_health.last_error_at),
         checked_at = EXCLUDED.checked_at,
         safe_details = (session_adapter_health.safe_details - 'counts') || (EXCLUDED.safe_details - 'counts')
           || jsonb_build_object('counts', (
             SELECT COALESCE(jsonb_object_agg(k,
                      COALESCE((session_adapter_health.safe_details->'counts'->>k)::bigint, 0)
                      + COALESCE((EXCLUDED.safe_details->'counts'->>k)::bigint, 0)), '{}'::jsonb)
               FROM (SELECT jsonb_object_keys(COALESCE(session_adapter_health.safe_details->'counts', '{}'::jsonb))
                     UNION
                     SELECT jsonb_object_keys(COALESCE(EXCLUDED.safe_details->'counts', '{}'::jsonb))) AS keys(k)))`,
      [
        report.source,
        report.connectorId,
        report.adapterVersion,
        status,
        status === 'degraded' ? reasonCode : null,
        report.lastSourceAt,
        report.accepted > 0 || benignSkipsOnly ? now : null,
        report.rejected > 0 && !benignSkipsOnly ? now : null,
        now,
        JSON.stringify(details),
      ],
    );
  }

  /**
   * ONE collector health observation for ONE product on ONE Connector (design
   * v3 section 3.3, TQ4 A). One statement: the product's entry in
   * `safe_details.products` is replaced, a refusal increments
   * `counts['rejected.<CODE>']`, and the row's status is DERIVED from the
   * merged product map inside the same `ON CONFLICT` — degraded while any
   * product is degraded, so a clean `claude-code` cycle never masks a `codex`
   * refusal on the same Connector. `reason_code` names a degraded product's
   * code and clears once every product is healthy; `lastErrorCode` stays.
   */
  async recordCollector(
    input: { connectorId: string; product: string; code: string | null; adapterVersion: string; notCollected?: boolean },
    now: Date = new Date(),
  ): Promise<void> {
    if (!HEALTH_PRODUCT_RE.test(input.product)) throw new Error('collector health products follow the ingest product grammar');
    // Card 802d42a3: a declared not-collected state is never a refusal, whatever code rode with it.
    const notCollected = input.notCollected === true;
    const code = notCollected || input.code === null
      ? null : (TELEMETRY_HEALTH_CODE_RE.test(input.code) ? input.code : 'COLLECTOR_ERROR');
    const entry: Record<string, unknown> = {
      status: notCollected ? COLLECTOR_NOT_COLLECTED : code === null ? 'healthy' : 'degraded',
      reasonCode: notCollected ? COLLECTOR_NOT_CONFIGURED_CODE : code,
      checkedAt: now.toISOString(),
      ...(code === null ? {} : { lastErrorCode: code, lastErrorAt: now.toISOString() }),
    };
    const advertisement = telemetryAcceptedMajorsAdvertisement();
    const details = {
      schemaFamily: advertisement.schemaFamily,
      acceptedMajors: advertisement.acceptedMajors,
      products: { [input.product]: entry },
      ...(code === null ? {} : { lastErrorCode: code, lastErrorAt: now.toISOString() }),
      counts: notCollected ? { 'collector.not_configured': 1 }
        : code === null ? { 'collector.ok': 1 } : { [`rejected.${code}`]: 1 },
    };
    // The merged product map, written once as SQL and used three times.
    const MERGED_PRODUCTS = `(COALESCE(session_adapter_health.safe_details->'products', '{}'::jsonb)
           || jsonb_build_object($8::text,
                COALESCE(session_adapter_health.safe_details->'products'->$8::text, '{}'::jsonb)
                || (EXCLUDED.safe_details->'products'->$8::text)))`;
    await this.pool.query(
      `INSERT INTO session_adapter_health (
         source, source_instance, adapter_version, status, reason_code,
         last_source_at, last_success_at, last_error_at, checked_at, safe_details)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $10, $9::jsonb)
       ON CONFLICT (source, source_instance) DO UPDATE SET
         adapter_version = EXCLUDED.adapter_version,
         status = CASE WHEN EXISTS (SELECT 1 FROM jsonb_each(${MERGED_PRODUCTS}) AS p(k, v)
                                     WHERE p.v->>'status' = 'degraded')
                       THEN 'degraded'
                       -- Card 802d42a3: every product declared not collected. Stored as the
                       -- schema's 'unavailable'; the read names it not-collected.
                       WHEN NOT EXISTS (SELECT 1 FROM jsonb_each(${MERGED_PRODUCTS}) AS p(k, v)
                                         WHERE p.v->>'status' IS DISTINCT FROM 'not-collected')
                       THEN 'unavailable'
                       ELSE 'healthy' END,
         reason_code = COALESCE(
           (SELECT p.v->>'reasonCode' FROM jsonb_each(${MERGED_PRODUCTS}) AS p(k, v)
             WHERE p.v->>'status' = 'degraded'
             ORDER BY p.v->>'checkedAt' DESC, p.k LIMIT 1),
           CASE WHEN NOT EXISTS (SELECT 1 FROM jsonb_each(${MERGED_PRODUCTS}) AS p(k, v)
                                  WHERE p.v->>'status' IS DISTINCT FROM 'not-collected')
                THEN '${COLLECTOR_NOT_CONFIGURED_CODE}' END),
         last_success_at = COALESCE(EXCLUDED.last_success_at, session_adapter_health.last_success_at),
         last_error_at = COALESCE(EXCLUDED.last_error_at, session_adapter_health.last_error_at),
         checked_at = EXCLUDED.checked_at,
         safe_details = (session_adapter_health.safe_details - 'counts' - 'products')
           || (EXCLUDED.safe_details - 'counts' - 'products')
           || jsonb_build_object('products', ${MERGED_PRODUCTS})
           || jsonb_build_object('counts', (
             SELECT COALESCE(jsonb_object_agg(k,
                      COALESCE((session_adapter_health.safe_details->'counts'->>k)::bigint, 0)
                      + COALESCE((EXCLUDED.safe_details->'counts'->>k)::bigint, 0)), '{}'::jsonb)
               FROM (SELECT jsonb_object_keys(COALESCE(session_adapter_health.safe_details->'counts', '{}'::jsonb))
                     UNION
                     SELECT jsonb_object_keys(COALESCE(EXCLUDED.safe_details->'counts', '{}'::jsonb))) AS keys(k)))`,
      [
        TELEMETRY_ADAPTER_SOURCES.collector,
        input.connectorId,
        input.adapterVersion,
        notCollected ? 'unavailable' : code === null ? 'healthy' : 'degraded',
        notCollected ? COLLECTOR_NOT_CONFIGURED_CODE : code,
        code === null && !notCollected ? now : null,
        code === null ? null : now,
        input.product,
        JSON.stringify(details),
        now,
      ],
    );
  }

  /**
   * `GET /telemetry/adapter-health` (design v3 section 3.3 item 3, R2-BL-1).
   *
   * Anchored on the CONNECTOR REGISTRY — `connectorRegistryPredicateSql`, the
   * ratified predicate (owner ruling `4ae7ce53`), never a principal column —
   * over ACTIVE principals, so a Connector that has written ZERO envelopes still
   * shows its failing collector or quota reporter. Narrowed by the caller's
   * telemetry scope against each Connector's CURRENT chain head (the same walk
   * write attribution uses), so an Account sees its own Connectors only and
   * root sees the estate. Health rows and quota snapshots are LEFT-joined.
   */
  async healthForConnectors(
    viewerScope: TelemetryReadScope,
    options: { now?: Date; limit?: number } = {},
  ): Promise<TelemetryConnectorHealth[]> {
    const now = options.now ?? new Date();
    const limit = Math.max(1, Math.min(options.limit ?? TELEMETRY_ADAPTER_HEALTH_MAX_CONNECTORS, TELEMETRY_ADAPTER_HEALTH_MAX_CONNECTORS));
    const params: unknown[] = [];
    const owner = renderTelemetryScopeSql(viewerScope, 'head.head_principal_id', params.length + 1);
    params.push(...owner.params);
    params.push(limit);
    const connectors = await this.readPool.query(
      `WITH RECURSIVE registry AS (
         SELECT p.id, p.handle, p.display_name
           FROM principals p
          WHERE p.status = 'active'
            AND ${connectorRegistryPredicateSql('p.id')}
       ), chain AS (
         SELECT r.id AS connector_id, cp.id AS node_id, cp.parent_principal_id, 0 AS depth
           FROM registry r JOIN principals cp ON cp.id = r.id
          UNION ALL
         SELECT c.connector_id, up.id, up.parent_principal_id, c.depth + 1
           FROM chain c JOIN principals up ON up.id = c.parent_principal_id
          WHERE c.depth < ${MAX_CHAIN_DEPTH}
       ), head AS (
         SELECT connector_id, node_id AS head_principal_id FROM chain WHERE parent_principal_id IS NULL
       )
       SELECT r.id::text AS connector_id, r.handle, r.display_name
         FROM registry r
         JOIN head ON head.connector_id = r.id
        WHERE ${owner.sql}
        ORDER BY r.handle COLLATE "C", r.id
        LIMIT $${params.length}`,
      params,
    );
    const ids = connectors.rows.map((row) => String(row.connector_id));
    if (ids.length === 0) return [];
    const health = await this.readPool.query(
      `SELECT source_instance, source, adapter_version, status, reason_code,
              last_success_at, last_error_at, checked_at, safe_details
         FROM session_adapter_health
        WHERE source_instance = ANY($1::text[])
        ORDER BY source_instance, source`,
      [ids],
    );
    const quotas = await this.readPool.query(
      `SELECT q.connector_id::text AS connector_id, q.provider,
              q.snapshot->>'sourceProduct' AS source_product,
              q.snapshot->>'status' AS status, q.snapshot->>'errorCode' AS error_code,
              q.snapshot->>'checkedAt' AS checked_at, q.received_at
         FROM usage_quota_snapshots q
        WHERE q.connector_id = ANY($1::uuid[])
          AND (q.snapshot->>'errorCode' IS NOT NULL OR q.snapshot->>'status' = 'reported')
        ORDER BY q.connector_id, q.provider`,
      [ids],
    );
    const isoOrNull = (value: unknown): string | null => {
      if (value === null || value === undefined) return null;
      const date = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    };
    const textOf = (value: unknown): string | null =>
      typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
    const recent = (at: string | null): boolean =>
      at !== null && now.getTime() - new Date(at).getTime() < TELEMETRY_HEALTH_LAST_ERROR_WINDOW_MS;
    const fresh = (at: string | null): boolean => {
      const ms = at === null ? Number.NaN : new Date(at).getTime();
      return Number.isFinite(ms) && now.getTime() - ms < TELEMETRY_COLLECTOR_STALE_MS;
    };
    const timestampMs = (at: string | null): number => {
      if (!at) return Number.NaN;
      const ms = Date.parse(at);
      return Number.isFinite(ms) ? ms : Number.NaN;
    };
    const productMatchesQuota = (product: string, q: { sourceProduct: string | null; provider: string }): boolean => {
      if (q.sourceProduct && q.sourceProduct === product) return true;
      if (q.provider === product) return true;
      if (q.provider === 'anthropic' && product === 'claude-code') return true;
      if (q.provider === 'openai' && product === 'codex') return true;
      return false;
    };
    return connectors.rows.map((row): TelemetryConnectorHealth => {
      const connectorId = String(row.connector_id);
      const connectorQuotaRows = quotas.rows.filter((q) => String(q.connector_id) === connectorId);
      const freshHealthyQuotas: Array<{ sourceProduct: string | null; provider: string; atMs: number }> = [];
      let hasFreshQuotaError = false;
      for (const q of connectorQuotaRows) {
        const stated = textOf(q.checked_at);
        const datedAt = stated !== null && Number.isFinite(Date.parse(stated)) ? stated : isoOrNull(q.received_at);
        if (!fresh(datedAt)) continue;
        if (textOf(q.error_code) !== null) {
          hasFreshQuotaError = true;
        } else if (textOf(q.status) === 'reported') {
          const atMs = timestampMs(datedAt);
          if (Number.isFinite(atMs)) {
            freshHealthyQuotas.push({
              sourceProduct: textOf(q.source_product),
              provider: String(q.provider ?? ''),
              atMs,
            });
          }
        }
      }

      const rawAdapters = health.rows.filter((h) => String(h.source_instance) === connectorId).map((h) => {
        const details = (h.safe_details && typeof h.safe_details === 'object' ? h.safe_details : {}) as Record<string, unknown>;
        const lastErrorAt = textOf(details.lastErrorAt);
        const productsIn = (details.products && typeof details.products === 'object' ? details.products : {}) as Record<string, Record<string, unknown>>;
        const products: Record<string, CollectorProductHealth> = {};
        for (const [product, value] of Object.entries(productsIn)) {
          if (!HEALTH_PRODUCT_RE.test(product) || !value || typeof value !== 'object') continue;
          const productErrorAt = textOf(value.lastErrorAt);
          products[product] = {
            status: value.status === 'degraded' ? 'degraded'
              : value.status === COLLECTOR_NOT_COLLECTED ? COLLECTOR_NOT_COLLECTED : 'healthy',
            reasonCode: textOf(value.reasonCode),
            checkedAt: textOf(value.checkedAt) ?? '',
            lastErrorCode: recent(productErrorAt) ? textOf(value.lastErrorCode) : null,
            lastErrorAt: recent(productErrorAt) ? productErrorAt : null,
          };
        }
        const countsIn = (details.counts && typeof details.counts === 'object' ? details.counts : {}) as Record<string, unknown>;
        const counts: Record<string, number> = {};
        for (const [key, value] of Object.entries(countsIn)) {
          if (COUNTER_KEY_RE.test(key) && Number.isFinite(Number(value))) counts[key] = Number(value);
        }
        // Card 802d42a3: a collector row is the collector's own word, so it ages out
        // when the collector stops speaking; a declared not-collected row is named so.
        const checkedAt = isoOrNull(h.checked_at);
        let status = String(h.status);
        let reasonCode = textOf(h.reason_code);
        if (String(h.source) === TELEMETRY_ADAPTER_SOURCES.collector) {
          if (status === 'unavailable' && reasonCode === COLLECTOR_NOT_CONFIGURED_CODE) status = COLLECTOR_NOT_COLLECTED;
          if (!fresh(checkedAt)) { status = 'stale'; reasonCode = null; }
        } else if (
          (String(h.source) === TELEMETRY_ADAPTER_SOURCES.otlpHttp || String(h.source) === TELEMETRY_ADAPTER_SOURCES.otlpGrpc)
          && status === 'degraded'
          && reasonCode !== null
          && TELEMETRY_BENIGN_SKIP_CODES.includes(reasonCode)
        ) {
          status = 'healthy';
          reasonCode = null;
        }
        const rawLastError = recent(lastErrorAt) ? textOf(details.lastErrorCode) : null;
        const surfacedLastError = rawLastError && TELEMETRY_BENIGN_SKIP_CODES.includes(rawLastError) ? null : rawLastError;
        return {
          source: String(h.source),
          adapterVersion: textOf(h.adapter_version),
          status,
          reasonCode,
          lastSuccessAt: isoOrNull(h.last_success_at),
          lastErrorAt: isoOrNull(h.last_error_at),
          lastErrorCode: surfacedLastError,
          checkedAt,
          products,
          counts,
        };
      });

      const latestHealthyTelemetryMs = rawAdapters.reduce((best, adapter) => {
        if (adapter.source === TELEMETRY_ADAPTER_SOURCES.collector || adapter.status !== 'healthy') return best;
        const successMs = timestampMs(adapter.lastSuccessAt ?? adapter.checkedAt);
        return Number.isFinite(successMs) && successMs > best ? successMs : best;
      }, Number.NEGATIVE_INFINITY);

      const adapters = rawAdapters.map((adapter) => {
        if (adapter.source !== TELEMETRY_ADAPTER_SOURCES.collector || adapter.status !== 'degraded') return adapter;
        const collectorErrorMs = timestampMs(adapter.lastErrorAt ?? adapter.checkedAt);
        // Resolve product entries superseded by a newer fresh healthy local-quota snapshot.
        const updatedProducts: Record<string, CollectorProductHealth> = { ...adapter.products };
        for (const [product, entry] of Object.entries(updatedProducts)) {
          if (entry.status !== 'degraded') continue;
          const productErrMs = timestampMs(entry.lastErrorAt ?? (entry.checkedAt || null)) || collectorErrorMs;
          const supersededByQuota = freshHealthyQuotas.some(
            (q) => productMatchesQuota(product, q) && (!Number.isFinite(productErrMs) || q.atMs >= productErrMs),
          );
          if (supersededByQuota) {
            updatedProducts[product] = { ...entry, status: 'healthy', reasonCode: null };
          }
        }
        const productEntries = Object.values(updatedProducts);
        const remainingDegradedProduct = productEntries.find((entry) => entry.status === 'degraded');
        const hasNewerHealthyQuota = !hasFreshQuotaError && freshHealthyQuotas.some(
          (q) => !Number.isFinite(collectorErrorMs) || q.atMs >= collectorErrorMs,
        );
        if (productEntries.length > 0 && !remainingDegradedProduct) {
          return { ...adapter, status: 'healthy', reasonCode: null, products: updatedProducts };
        }
        if (productEntries.length === 0 && hasNewerHealthyQuota) {
          return { ...adapter, status: 'healthy', reasonCode: null, products: updatedProducts };
        }
        // If legacy collector.json emitted a generic COLLECTOR_ERROR and was later turned off
        // while active OTLP/native telemetry keeps succeeding cleanly across a full collector cycle (>= 5 min),
        // retire the stale fault without masking same-batch/fresh collector failures.
        if (
          adapter.reasonCode === 'COLLECTOR_ERROR'
          && !hasFreshQuotaError
          && Number.isFinite(collectorErrorMs)
          && latestHealthyTelemetryMs - collectorErrorMs >= 5 * 60 * 1000
        ) {
          return { ...adapter, status: 'stale', reasonCode: null, products: updatedProducts };
        }
        return { ...adapter, products: updatedProducts };
      });
      const collector = adapters.find((a) => a.source === TELEMETRY_ADAPTER_SOURCES.collector);
      const quotaCollection: TelemetryConnectorHealth['quotaCollection'] = !collector ? 'none'
        : collector.status === COLLECTOR_NOT_COLLECTED ? 'not-collected'
          : collector.status === 'stale' ? 'stale' : 'collected';
      // Card 802d42a3: a snapshot error keeps naming the Connector only while it is
      // fresh and quota is still collected; a declared-off or silent collector's
      // last error is history, not a live degradation.
      const quotaRows = quotaCollection === 'not-collected' ? [] : connectorQuotaRows
        // `checkedAt` is optional in a snapshot: without a readable one, the server's
        // own received time dates the error, so it still shows while it is fresh.
        .filter((q) => {
          if (textOf(q.error_code) === null) return false;
          const stated = textOf(q.checked_at);
          return fresh(stated !== null && Number.isFinite(Date.parse(stated)) ? stated : isoOrNull(q.received_at));
        })
        .map((q) => ({
          provider: String(q.provider),
          status: textOf(q.status),
          errorCode: textOf(q.error_code),
          checkedAt: textOf(q.checked_at),
        }));
      const degraded = adapters.some((a) => !NON_DEGRADING_STATUSES.includes(a.status)) || quotaRows.length > 0;
      return {
        connectorId,
        connectorHandle: textOf(row.handle),
        connectorDisplayName: textOf(row.display_name),
        // A Connector whose only rows have aged out says nothing live: unknown, as one that never reported.
        status: adapters.every((a) => a.status === 'stale') && quotaRows.length === 0
          ? 'unknown' : degraded ? 'degraded' : 'healthy',
        quotaCollection,
        adapters,
        quotas: quotaRows,
      };
    });
  }
}

/** The most Connectors one adapter-health read returns. */
export const TELEMETRY_ADAPTER_HEALTH_MAX_CONNECTORS = 200;

export const telemetryAdapterHealthService = new TelemetryAdapterHealthService();
