/**
 * KnowledgeContentStatistics.ts — 4-plane Second Brain content & digestion
 * statistics relay (KV-S8).
 *
 * Unlike `KnowledgeStatistics.ts` (which aggregates the core's own 7-day
 * search/get audit tables), this module relays a knowledge source's own content
 * and digestion statistics via `POST <origin>/knowledge/stats`:
 *
 *   - `estate`: root, administrator login session, or administrator bearer
 *     (`statisticsAudience` in routes/knowledgeStatistics.ts). Dials the HTTP
 *     source with `{ protocol_version: 2, audience: 'estate' }` over
 *     channel-authenticated TLS (`KnowledgeChannelAuth`, `KnowledgeEndpointTrust`,
 *     `KnowledgeDialClient`). Never signs a caller assertion.
 *   - `own`: every other caller (non-admin login session or non-admin rh_
 *     bearer) that holds the `GET /knowledge-sources` ceiling and can address
 *     the source (`listQueryableSources`). Evaluates full §5.2 read arms
 *     (`evaluateKnowledgeArms`), signs a caller assertion
 *     (`signKnowledgeAssertion`), and dials with
 *     `{ protocol_version: 2, audience: 'own', assertion, filter }`.
 *   - `inProcess`: the built-in board pseudo-source returns `supported: false`
 *     immediately without dialling.
 *
 * FAIL-CLOSED VALIDATION:
 *   - Upstream JSON is strictly validated against per-audience schemas.
 *   - `own` MUST NEVER contain `broker` or any estate field; unknown keys fail
 *     closed (`protocol_error`).
 *   - Any string key or value containing `/`, `\\`, `.md`, or ASCII control
 *     characters anywhere in the payload fails closed (`protocol_error`),
 *     preventing filename or vault-path leakage.
 *   - HTTP 404 or `{ protocol_version: 2, status: 'refused', code: 'not_supported' }`
 *     returns `supported: false` cleanly; unreachable/5xx returns `unavailable`
 *     (HTTP 503); never fakes zeros.
 */
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { readableTaskIds } from '../middleware/taskAnswer';
import { filterVisibleReports, type ReportVisibilityRow } from './ReportVisibility';
import { scopesSatisfy } from '../utils/scopeMap';
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { evaluateKnowledgeArms, isBoardSource, type KnowledgeSourceArmRow } from './KnowledgeArmEvaluator';
import type { KnowledgeSourceSummary } from './KnowledgeSourceService';
import {
  buildBucketKeys,
  readBoardContentStatistics,
  type BoardOverviewKpis,
  type BoardOverviewStats,
  type BoardSearchCoverage,
  type BoardSearchCoverageCompartment,
} from './KnowledgeBoardStatistics';

export type {
  BoardOverviewKpis,
  BoardOverviewStats,
  BoardSearchCoverage,
  BoardSearchCoverageCompartment,
};
import { knowledgeProjectNarrowing, narrowingAdmitsUnplacedRead } from './KnowledgeProjectNarrowing';
import { signKnowledgeAssertion } from './KnowledgeAssertionSigner';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { normalizeKnowledgeFilter } from './KnowledgeV2';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

export const CONTENT_STATISTICS_SCHEMA = 'rh.knowledge-source.content-statistics/1';
const MAX_RESPONSE_BYTES = 256 * 1024;
const DIAL_TIMEOUT_MS = 8000;

export const VECTOR_TIER_KEYS = [
  'kf_shared',
  'kf_public',
  'kf_groups',
  'kf_projects',
  'kf_sources',
  'users_total',
] as const;
export type VectorTierKey = typeof VECTOR_TIER_KEYS[number];

export const LEGACY_ESTATE_TIER_KEYS = ['shared', 'public', 'groups', 'projects', 'personal'] as const;
export type LegacyEstateTierKey = typeof LEGACY_ESTATE_TIER_KEYS[number];

export const ESTATE_TIER_KEYS = ['shared', 'public', 'groups', 'projects', 'personal', 'repositories', 'other'] as const;
export type EstateTierKey = typeof ESTATE_TIER_KEYS[number];

export const LEGACY_OWN_TIER_KEYS = ['shared', 'public', 'groups', 'projects', 'personal', 'sources'] as const;
export type LegacyOwnTierKey = typeof LEGACY_OWN_TIER_KEYS[number];

export const OWN_TIER_KEYS = ['shared', 'public', 'groups', 'projects', 'personal', 'sources', 'repositories', 'other'] as const;
export type OwnTierKey = typeof OWN_TIER_KEYS[number];

export type ContentStatisticsAudienceKind = 'estate' | 'own';

export interface DigestionStatusCounts {
  available: boolean;
  digested?: number;
  working?: number;
  reviewPaused?: number;
  failed?: number;
}

/** One processing pipeline of a native RelayBrain store (board ingest, note index, document digestion). */
export interface ProcessingPipeline {
  name: 'board' | 'notes' | 'documents';
  queued: number;
  running: number;
  retrying: number;
  failed: number;
  done: number;
  completedLastHour: number;
  secondsPerItem: number;
  etaSeconds: number;
  oldestPendingAt: string | null;
}

/** One processed item: its kind and id (a RelayHall id, or a store id), never a title or path. */
export interface ProcessingItem {
  kind: 'report' | 'task' | 'note' | 'document';
  id: string;
  version: number;
  updatedAt: string | null;
  chunks: number;
  vectors: number;
  /** Resolved from RelayHall after enforcing the viewer's object grants. */
  title?: string;
}

/**
 * RelayBrain's processing snapshot (estate only, opt-in `processing: true`): the queue per
 * pipeline, an ETA, the inventory by category and the newest processed items.
 */
export type ProcessingStatus =
  | { available: false; reason: string }
  | {
    available: true;
    updatedAt: string;
    stale: boolean;
    state: 'idle' | 'working';
    pending: number;
    etaSeconds: number;
    pipelines: ProcessingPipeline[];
    inventory: {
      items: number;
      chunks: number;
      vectors: number;
      byCategory: Array<{ category: string; items: number; chunks: number; vectors: number }>;
    };
    items: ProcessingItem[];
    itemsTruncated: boolean;
  };

export interface VectorTierCounts {
  notes: number | null;
  chunks: number | null;
  livePoints: number | null;
}

export interface EstatePipelineItem {
  id: string;
  label: string;
  ageSeconds: number | null;
  lastRunAt: string | null;
  items: number | null;
  status: string;
}

export interface EstateBrokerReachableStats {
  reachable: true;
  asOf: string | null;
  vaultNotes: {
    total: number;
    bySource: Record<string, number>;
    byTier: Partial<Record<EstateTierKey, number | null>>;
  } | null;
  vectors: {
    ledgerNotes: number | null;
    ledgerChunks: number | null;
    livePoints: number | null;
    byTier: Partial<Record<VectorTierKey, VectorTierCounts>>;
  } | null;
  retrievalEval: {
    hybridMrr: number | null;
    recallAt5: number | null;
    evalDate: string | null;
  } | null;
  storage: {
    usedBytes: number | null;
    totalBytes: number | null;
    usedPercent: number | null;
  } | null;
  sync: {
    ok: boolean;
    couchdbUp: boolean;
    daemonUp: boolean;
    couchdbVaultSizeBytes: number | null;
  } | null;
  gitSnapshot: {
    ok: boolean;
    ageSeconds: number | null;
    lastAt: string | null;
  } | null;
  backup: {
    ok: boolean;
    ageSeconds: number | null;
    lastAt: string | null;
  } | null;
  restoreTest: {
    ok: boolean;
    ageSeconds: number | null;
    lastAt: string | null;
  } | null;
  privacyCanary: {
    clean: boolean;
    ageSeconds: number | null;
    lastAt: string | null;
  } | null;
  pipelines: EstatePipelineItem[];
  vaultHealth: {
    brokenLinks: number | null;
    missingFrontmatter: number | null;
    staleNotes: number | null;
    duplicates: number | null;
    notesScanned: number | null;
    orphans: number | null;
    wikilinkEdges: number | null;
  } | null;
  notesOverTime: Array<{ date: string; notes: number; orphans: number }>;
}

export type EstateBrokerStats =
  | { reachable: false; asOf: string | null }
  | EstateBrokerReachableStats;

/**
 * Native (PG) estate statistics. Fields a source does not report are `null`
 * (never faked zeros): RelayBrain's `stats_version: 2` `nativeStore` answer
 * (E1126) carries no orphan count, no per-tier breakdown, no embedder model id
 * and no item/chunk split, so those arrive as `null` after adaptation.
 */
export interface GrowthBucket {
  bucketStart?: string;
  bucketDate: string;
  newNotes: number;
  newDocuments: number;
  newTotal: number;
  cumulativeNotes: number;
  cumulativeDocuments: number;
  cumulativeTotal: number;
}

export interface GrowthFacets {
  compartments: Array<{ id: string; key?: string; label: string; kind: 'project' | 'personal' | 'base' | 'shared' | 'groups' | 'group' | 'repository'; count: number; windowNewCount?: number }>;
  noteTypes: Array<{ key: string; label: string; category?: string; count: number; windowNewCount?: number }>;
  authors: Array<{ key: string; id?: string; label?: string; displayName: string; count: number; windowNewCount?: number }>;
}

export interface KnowledgeGrowthSeries {
  granularity: 'day' | 'week';
  windowDays: 30 | 90 | 365;
  priorBaselineTotal: number;
  buckets: GrowthBucket[];
  facets: GrowthFacets;
}

export interface KnowledgeGrowthFilterQuery {
  granularity: 'day' | 'week';
  windowDays: 30 | 90 | 365;
  compartment?: string;
  noteType?: string;
  project?: string;
  kind?: string;
  author?: string;
}

export interface NativeEstateStats {
  available: boolean;
  asOf?: string | null;
  notes?: {
    total: number;
    mocs: number;
    documents: number;
    links: number;
    orphans: number | null;
    byTier: Partial<Record<EstateTierKey, number>> | null;
    byNoteType?: Record<string, number> | null;
    compartments?: number;
  };
  vectors?: {
    available: boolean;
    activeGeneration: string | number | null;
    modelId: string | null;
    dimensions: number | null;
    indexedItems: number | null;
    chunks: number | null;
    projections: number | null;
    metric?: string | null;
    coverageRatio?: number | null;
  };
  storage?: {
    casObjects: number;
    casBytes: number;
  };
  growth?: KnowledgeGrowthSeries | null;
}

export interface OwnReadableStats {
  notes: number;
  mocs: number;
  documents: number;
  wikilinkEdges: number;
  orphans: number;
  compartments?: number;
  /** Compartment tiers (vault index path); `null` when the source reports a note-type breakdown instead. */
  byTier: Partial<Record<OwnTierKey, number>> | null;
  /** RelayBrain native PG `stats_version: 2`/`3` breakdown by note type (e.g. `note`, `moc`, `document`). */
  byNoteType?: Record<string, number>;
  growth?: KnowledgeGrowthSeries | null;
}

export interface AllSourcesOverviewSourceItem {
  sourceId: string;
  sourceName: string;
  inProcess: boolean;
  status: 'ok' | 'unsupported' | 'unavailable';
  errorCode?: 'SOURCE_REFUSED' | 'SOURCE_PROTOCOL_ERROR' | 'SOURCE_UNAVAILABLE';
  errorMessage?: string;
  summaryCount: number | null;
  notesCount?: number | null;
  documentsCount?: number | null;
  /** Board Reports and Tasks this external store mirrors and serves in search; absent when none. */
  mirroredCount?: number;
  indexedShare?: number | null;
  searchEngine?: string;
  latestTotal?: number | null;
  windowAddedTotal?: number | null;
}

export interface AllSourcesGrowthSeriesItem {
  sourceId: string;
  sourceName: string;
  inProcess: boolean;
  status: 'ok' | 'unsupported' | 'unavailable';
  available: boolean;
  latestTotal: number;
  windowAddedTotal: number;
  buckets: Array<{
    bucketDate: string;
    newTotal: number;
    cumulativeTotal: number;
  }>;
}

export interface AllSourcesContentStatisticsEnvelope {
  schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
  mode: 'all';
  audience: ContentStatisticsAudienceKind;
  sources: AllSourcesOverviewSourceItem[];
  combined: {
    sourcesTotal: number;
    sourcesOnline: number;
    sourcesUnsupported: number;
    sourcesUnavailable: number;
    externalSourcesTotal: number;
    externalSourcesOnline: number;
    externalSourcesUnavailable: number;
    searchableObjects: number;
    boardReports: number;
    boardReportsPinned: number;
    boardReportsArchived?: number;
    boardTasks: number;
    boardTasksOpen: number;
    boardTasksCompleted: number;
    boardProjects: number;
    boardProjectsArchived?: number;
    boardSkills: number;
    externalNotes: number | null;
    externalDocuments: number | null;
    boardSearchCoverage: {
      engine: 'pg_trgm';
      extensionInstalled: boolean;
      readableIndexed: number;
      overallCoverageRatio?: number | null;
    } | null;
  };
  growth: {
    granularity: 'day' | 'week';
    windowDays: 30 | 90 | 365;
    bucketDates: string[];
    series: AllSourcesGrowthSeriesItem[];
  };
}

export type KnowledgeContentStatisticsEnvelope =
  | {
    schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
    sourceId: string;
    sourceName: string;
    inProcess?: boolean;
    audience: ContentStatisticsAudienceKind;
    supported: false;
  }
  | {
    schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
    sourceId: string;
    sourceName: string;
    inProcess: true;
    audience: ContentStatisticsAudienceKind;
    supported: true;
    board: BoardOverviewStats;
  }
  | {
    schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
    sourceId: string;
    sourceName: string;
    audience: 'estate';
    supported: true;
    broker: EstateBrokerStats;
    native?: NativeEstateStats;
    digestion: DigestionStatusCounts;
    processing?: ProcessingStatus;
  }
  | {
    schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
    sourceId: string;
    sourceName: string;
    audience: 'own';
    supported: true;
    indexComplete: boolean;
    indexUpdatedAt: string | null;
    readable: OwnReadableStats | null;
    digestion: DigestionStatusCounts;
  };

export type ContentStatisticsResult =
  | { ok: true; envelope: KnowledgeContentStatisticsEnvelope }
  | { ok: false; kind: 'not_found' | 'refused' | 'protocol_error' | 'unavailable'; message: string };

interface SourceRow extends KnowledgeSourceArmRow, EndpointTrustRow {
  name: string;
  knowledge_get_endpoint: string | null;
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
  current_descriptor_version: number | null;
  descriptor: ServiceDescriptor | null;
}

const SLUG_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const MD_RE = /\.md/i;
const INVALID = Symbol('invalid');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function onlyAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  return Object.keys(obj).every((key) => set.has(key));
}

function isUnsafeText(text: string): boolean {
  return text.length > 128 || text.includes('/') || text.includes('\\') || MD_RE.test(text) || CONTROL_RE.test(text);
}

/**
 * Recursive safety guard: any string key or value carrying `/`, `\\`, `.md`,
 * control characters, or >128 chars fails closed so vault filenames/paths can
 * never leak through stats fields.
 */
export function hasUnsafeStatsText(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (typeof value === 'string') return isUnsafeText(value);
  if (Array.isArray(value)) return value.some((item) => hasUnsafeStatsText(item, depth + 1));
  if (isPlainObject(value)) {
    return Object.entries(value).some(([k, v]) => isUnsafeText(k) || hasUnsafeStatsText(v, depth + 1));
  }
  return false;
}

function reqNonNegInt(value: unknown, max = 1_000_000_000): number | typeof INVALID {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) return INVALID;
  return value;
}

function optNullableNonNegInt(value: unknown, max = 1_000_000_000): number | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  return reqNonNegInt(value, max);
}

function optNullableNonNegNum(value: unknown, max = 1e16): number | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) return INVALID;
  return value;
}

function optNullableStr(value: unknown, maxLen = 64): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > maxLen || isUnsafeText(value)) return INVALID;
  return value;
}

function reqStr(value: unknown, maxLen = 80): string | typeof INVALID {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen || isUnsafeText(value)) return INVALID;
  return value;
}

const PROCESSING_PIPELINES = ['board', 'notes', 'documents'] as const;
const PROCESSING_KINDS = new Set(['report', 'task', 'note', 'document']);
const PROCESSING_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/;
const PROCESSING_CATEGORIES = new Set([
  'relayhall:report', 'relayhall:task', 'relaybrain:note', 'relaybrain:document',
  'relaybrain:document-text', 'relaybrain:document-transcript',
]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function optIso(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && ISO_RE.test(value) && Number.isFinite(Date.parse(value)) ? value : INVALID;
}

/**
 * Validate RelayBrain's processing block field by field (counts, timings, categories and item
 * ids only). Any deviation answers INVALID; the caller then drops the block and keeps the rest
 * of the estate answer, so an older or newer snapshot never blanks the whole Overview.
 */
export function validateProcessing(raw: unknown): ProcessingStatus | typeof INVALID {
  if (!isPlainObject(raw) || typeof raw.available !== 'boolean') return INVALID;
  if (!raw.available) {
    if (!onlyAllowedKeys(raw, ['available', 'reason'])) return INVALID;
    const reason = reqStr(raw.reason, 32);
    if (reason === INVALID || isUnsafeText(reason)) return INVALID;
    return { available: false, reason: reason === 'missing' ? 'missing' : 'unavailable' };
  }
  if (!onlyAllowedKeys(raw, ['available', 'updatedAt', 'stale', 'state', 'pending', 'etaSeconds', 'pipelines',
    'inventory', 'items', 'itemsTruncated'])) return INVALID;
  const updatedAt = optIso(raw.updatedAt);
  if (updatedAt === INVALID || updatedAt === null) return INVALID;
  if (typeof raw.stale !== 'boolean' || typeof raw.itemsTruncated !== 'boolean') return INVALID;
  if (raw.state !== 'idle' && raw.state !== 'working') return INVALID;
  const pending = reqNonNegInt(raw.pending);
  const etaSeconds = reqNonNegInt(raw.etaSeconds);
  if (pending === INVALID || etaSeconds === INVALID) return INVALID;
  if (!Array.isArray(raw.pipelines) || raw.pipelines.length !== PROCESSING_PIPELINES.length) return INVALID;
  const pipelines: ProcessingPipeline[] = [];
  for (const [index, p] of raw.pipelines.entries()) {
    if (!isPlainObject(p) || p.name !== PROCESSING_PIPELINES[index]) return INVALID;
    if (!onlyAllowedKeys(p, ['name', 'queued', 'running', 'retrying', 'failed', 'done', 'completedLastHour',
      'secondsPerItem', 'etaSeconds', 'oldestPendingAt'])) return INVALID;
    const counts = ['queued', 'running', 'retrying', 'failed', 'done', 'completedLastHour', 'etaSeconds']
      .map((key) => reqNonNegInt(p[key]));
    const spi = optNullableNonNegNum(p.secondsPerItem, 86_400);
    const oldest = optIso(p.oldestPendingAt);
    if (counts.some((c) => c === INVALID) || spi === INVALID || spi === null || oldest === INVALID) return INVALID;
    const [queued, running, retrying, failed, done, completedLastHour, eta] = counts as number[];
    pipelines.push({
      name: PROCESSING_PIPELINES[index], queued, running, retrying, failed, done, completedLastHour,
      secondsPerItem: spi, etaSeconds: eta, oldestPendingAt: oldest,
    });
  }
  const inv = raw.inventory;
  if (!isPlainObject(inv) || !onlyAllowedKeys(inv, ['items', 'chunks', 'vectors', 'byCategory'])) return INVALID;
  const invCounts = [inv.items, inv.chunks, inv.vectors].map((v) => reqNonNegInt(v));
  if (invCounts.some((c) => c === INVALID) || !Array.isArray(inv.byCategory) || inv.byCategory.length > 64) return INVALID;
  const byCategory: Array<{ category: string; items: number; chunks: number; vectors: number }> = [];
  const categories = new Set<string>();
  for (const c of inv.byCategory) {
    if (!isPlainObject(c) || !onlyAllowedKeys(c, ['category', 'items', 'chunks', 'vectors'])) return INVALID;
    if (typeof c.category !== 'string' || !PROCESSING_CATEGORIES.has(c.category) || categories.has(c.category)) return INVALID;
    categories.add(c.category);
    const n = [c.items, c.chunks, c.vectors].map((v) => reqNonNegInt(v));
    if (n.some((x) => x === INVALID)) return INVALID;
    byCategory.push({ category: c.category, items: n[0] as number, chunks: n[1] as number, vectors: n[2] as number });
  }
  if (!Array.isArray(raw.items) || raw.items.length > 200) return INVALID;
  const items: ProcessingItem[] = [];
  for (const it of raw.items) {
    if (!isPlainObject(it) || !onlyAllowedKeys(it, ['kind', 'id', 'version', 'updatedAt', 'chunks', 'vectors'])) return INVALID;
    if (typeof it.kind !== 'string' || !PROCESSING_KINDS.has(it.kind)) return INVALID;
    if (typeof it.id !== 'string' || !PROCESSING_ID_RE.test(it.id)) return INVALID;
    const n = [it.version, it.chunks, it.vectors].map((v) => reqNonNegInt(v));
    const updated = optIso(it.updatedAt);
    if (n.some((x) => x === INVALID) || updated === INVALID) return INVALID;
    items.push({
      kind: it.kind as ProcessingItem['kind'], id: it.id, version: n[0] as number, updatedAt: updated,
      chunks: n[1] as number, vectors: n[2] as number,
    });
  }
  return {
    available: true, updatedAt, stale: raw.stale, state: raw.state, pending, etaSeconds, pipelines,
    inventory: { items: invCounts[0] as number, chunks: invCounts[1] as number, vectors: invCounts[2] as number, byCategory },
    items, itemsTruncated: raw.itemsTruncated,
  };
}

/** A source's estate response cannot authorize disclosure of individual objects. */
async function narrowProcessingItems(
  req: AuthRequest,
  processing: Extract<ProcessingStatus, { available: true }>,
): Promise<ProcessingStatus> {
  const ids = (kind: 'task' | 'report') => processing.items
    .filter((item) => item.kind === kind && item.id.length === 36)
    .map((item) => item.id);
  const taskIds = scopesSatisfy(req.scopes, 'tasks:read') ? ids('task') : [];
  const reportIds = scopesSatisfy(req.scopes, 'reports:read') ? ids('report') : [];
  const readTasks = async () => {
    const readable = await readableTaskIds(req, taskIds);
    if (readable.size === 0) return new Map<string, string>();
    const { rows } = await pool.query<{ id: string; title: string }>(
      'SELECT id::text, title FROM tasks WHERE id = ANY($1::uuid[])',
      [[...readable]],
    );
    return new Map(rows.map((task) => [task.id, task.title]));
  };
  const readReports = async () => {
    if (reportIds.length === 0) return new Map<string, string>();
    const { rows } = await pool.query<ReportVisibilityRow & { title: string }>(
      'SELECT id::text, title, auto_promoted, source_task_id, source_outpost_visibility_tier FROM reports WHERE deleted_at IS NULL AND id = ANY($1::uuid[])',
      [reportIds],
    );
    return new Map((await filterVisibleReports(req, rows)).map((report) => [report.id, report.title]));
  };
  const [tasks, reports] = await Promise.all([
    readTasks().catch(() => new Map<string, string>()),
    readReports().catch(() => new Map<string, string>()),
  ]);
  return {
    ...processing,
    items: processing.items.flatMap((item) => {
      const title = item.kind === 'task' ? tasks.get(item.id) : item.kind === 'report' ? reports.get(item.id) : undefined;
      return typeof title === 'string' ? [{ ...item, title }] : [];
    }),
    itemsTruncated: false,
  };
}

function validateDigestion(raw: unknown): DigestionStatusCounts | typeof INVALID {
  if (!isPlainObject(raw)) return INVALID;
  if (typeof raw.available !== 'boolean') return INVALID;
  if (!raw.available) {
    return onlyAllowedKeys(raw, ['available']) ? { available: false } : INVALID;
  }
  if (!onlyAllowedKeys(raw, ['available', 'digested', 'working', 'reviewPaused', 'failed'])) return INVALID;
  const digested = reqNonNegInt(raw.digested);
  const working = reqNonNegInt(raw.working);
  const reviewPaused = reqNonNegInt(raw.reviewPaused);
  const failed = reqNonNegInt(raw.failed);
  if (digested === INVALID || working === INVALID || reviewPaused === INVALID || failed === INVALID) return INVALID;
  return { available: true, digested, working, reviewPaused, failed };
}

function validateAgeCheck(
  raw: unknown,
  flagKey: 'ok' | 'clean',
): { flag: boolean; ageSeconds: number | null; lastAt: string | null } | null | typeof INVALID {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return INVALID;
  if (!onlyAllowedKeys(raw, [flagKey, 'ageSeconds', 'lastAt'])) return INVALID;
  if (typeof raw[flagKey] !== 'boolean') return INVALID;
  const ageSeconds = optNullableNonNegNum(raw.ageSeconds, 1e10);
  const lastAt = optNullableStr(raw.lastAt, 64);
  if (ageSeconds === INVALID || lastAt === INVALID) return INVALID;
  return { flag: raw[flagKey] as boolean, ageSeconds, lastAt };
}

function validateEstateVaultNotes(raw: unknown): EstateBrokerReachableStats['vaultNotes'] | typeof INVALID {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw) || !onlyAllowedKeys(raw, ['total', 'bySource', 'byTier'])) return INVALID;
  const total = reqNonNegInt(raw.total);
  if (total === INVALID) return INVALID;
  if (!isPlainObject(raw.bySource)) return INVALID;
  const sourceEntries = Object.entries(raw.bySource);
  if (sourceEntries.length > 32) return INVALID;
  const bySource: Record<string, number> = {};
  for (const [k, v] of sourceEntries) {
    if (!SLUG_RE.test(k)) return INVALID;
    const count = reqNonNegInt(v);
    if (count === INVALID) return INVALID;
    bySource[k] = count;
  }
  if (!isPlainObject(raw.byTier) || !onlyAllowedKeys(raw.byTier, LEGACY_ESTATE_TIER_KEYS)) return INVALID;
  const byTier = {} as Record<LegacyEstateTierKey, number | null>;
  for (const tier of LEGACY_ESTATE_TIER_KEYS) {
    const count = optNullableNonNegInt(raw.byTier[tier]);
    if (count === INVALID) return INVALID;
    byTier[tier] = count;
  }
  return { total, bySource, byTier };
}

function validateEstateVectors(raw: unknown): EstateBrokerReachableStats['vectors'] | typeof INVALID {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw) || !onlyAllowedKeys(raw, ['ledgerNotes', 'ledgerChunks', 'livePoints', 'byTier'])) return INVALID;
  const ledgerNotes = optNullableNonNegInt(raw.ledgerNotes);
  const ledgerChunks = optNullableNonNegInt(raw.ledgerChunks);
  const livePoints = optNullableNonNegInt(raw.livePoints);
  if (ledgerNotes === INVALID || ledgerChunks === INVALID || livePoints === INVALID) return INVALID;
  const byTier: Partial<Record<VectorTierKey, VectorTierCounts>> = {};
  if (raw.byTier !== undefined && raw.byTier !== null) {
    if (!isPlainObject(raw.byTier) || !onlyAllowedKeys(raw.byTier, VECTOR_TIER_KEYS)) return INVALID;
    for (const tier of VECTOR_TIER_KEYS) {
      const entry = raw.byTier[tier];
      if (entry === undefined) continue;
      if (!isPlainObject(entry) || !onlyAllowedKeys(entry, ['notes', 'chunks', 'livePoints'])) return INVALID;
      const notes = optNullableNonNegInt(entry.notes);
      const chunks = optNullableNonNegInt(entry.chunks);
      const pts = optNullableNonNegInt(entry.livePoints);
      if (notes === INVALID || chunks === INVALID || pts === INVALID) return INVALID;
      byTier[tier] = { notes, chunks, livePoints: pts };
    }
  }
  return { ledgerNotes, ledgerChunks, livePoints, byTier };
}

function validateEstatePipelines(raw: unknown): EstatePipelineItem[] | typeof INVALID {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 24) return INVALID;
  const items: EstatePipelineItem[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry) || !onlyAllowedKeys(entry, ['id', 'label', 'ageSeconds', 'lastRunAt', 'items', 'status'])) return INVALID;
    const id = reqStr(entry.id, 64);
    const label = reqStr(entry.label, 80);
    const status = reqStr(entry.status, 32);
    const ageSeconds = optNullableNonNegNum(entry.ageSeconds, 1e10);
    const lastRunAt = optNullableStr(entry.lastRunAt, 64);
    const count = optNullableNonNegInt(entry.items);
    if (id === INVALID || !SLUG_RE.test(id) || label === INVALID || status === INVALID
      || ageSeconds === INVALID || lastRunAt === INVALID || count === INVALID) return INVALID;
    items.push({ id, label, ageSeconds, lastRunAt, items: count, status });
  }
  return items;
}

function validateNotesOverTime(raw: unknown): Array<{ date: string; notes: number; orphans: number }> | typeof INVALID {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 90) return INVALID;
  const series: Array<{ date: string; notes: number; orphans: number }> = [];
  for (const point of raw) {
    if (!isPlainObject(point) || !onlyAllowedKeys(point, ['date', 'notes', 'orphans'])) return INVALID;
    if (typeof point.date !== 'string' || !DATE_RE.test(point.date)) return INVALID;
    const notes = reqNonNegInt(point.notes);
    const orphans = reqNonNegInt(point.orphans);
    if (notes === INVALID || orphans === INVALID) return INVALID;
    series.push({ date: point.date, notes, orphans });
  }
  return series;
}

function validateNativeEstateStats(raw: unknown): NativeEstateStats | typeof INVALID {
  if (!isPlainObject(raw) || typeof raw.available !== 'boolean') return INVALID;
  if (!raw.available) {
    return onlyAllowedKeys(raw, ['available']) ? { available: false } : INVALID;
  }
  if (!onlyAllowedKeys(raw, ['available', 'notes', 'vectors', 'storage'])) return INVALID;

  const out: NativeEstateStats = { available: true };
  if (raw.notes !== undefined) {
    const n = raw.notes;
    if (!isPlainObject(n) || !onlyAllowedKeys(n, ['total', 'mocs', 'documents', 'links', 'orphans', 'byTier'])) return INVALID;
    const total = reqNonNegInt(n.total);
    const mocs = reqNonNegInt(n.mocs);
    const documents = reqNonNegInt(n.documents);
    const links = reqNonNegInt(n.links);
    const orphans = reqNonNegInt(n.orphans);
    if (total === INVALID || mocs === INVALID || documents === INVALID || links === INVALID || orphans === INVALID) return INVALID;
    if (!isPlainObject(n.byTier) || !onlyAllowedKeys(n.byTier, LEGACY_ESTATE_TIER_KEYS)) return INVALID;
    const byTier = {} as Record<LegacyEstateTierKey, number>;
    for (const tier of LEGACY_ESTATE_TIER_KEYS) {
      const count = reqNonNegInt(n.byTier[tier]);
      if (count === INVALID) return INVALID;
      byTier[tier] = count;
    }
    out.notes = { total, mocs, documents, links, orphans, byTier };
  }
  if (raw.vectors !== undefined) {
    const v = raw.vectors;
    if (!isPlainObject(v) || typeof v.available !== 'boolean') return INVALID;
    if (!onlyAllowedKeys(v, ['available', 'activeGeneration', 'modelId', 'dimensions', 'indexedItems', 'chunks', 'projections'])) return INVALID;
    let activeGeneration: string | number | null = null;
    if (v.activeGeneration !== undefined && v.activeGeneration !== null) {
      if (typeof v.activeGeneration === 'number') {
        const g = reqNonNegInt(v.activeGeneration);
        if (g === INVALID) return INVALID;
        activeGeneration = g;
      } else if (typeof v.activeGeneration === 'string' && v.activeGeneration.length <= 64) {
        activeGeneration = v.activeGeneration;
      } else {
        return INVALID;
      }
    }
    const modelId = optNullableStr(v.modelId, 64);
    const dimensions = optNullableNonNegInt(v.dimensions);
    const indexedItems = reqNonNegInt(v.indexedItems);
    const chunks = reqNonNegInt(v.chunks);
    const projections = optNullableNonNegInt(v.projections);
    if (modelId === INVALID || dimensions === INVALID || indexedItems === INVALID || chunks === INVALID || projections === INVALID) {
      return INVALID;
    }
    out.vectors = {
      available: v.available,
      activeGeneration,
      modelId,
      dimensions,
      indexedItems,
      chunks,
      projections,
    };
  }
  if (raw.storage !== undefined) {
    const s = raw.storage;
    if (!isPlainObject(s) || !onlyAllowedKeys(s, ['casObjects', 'casBytes'])) return INVALID;
    const casObjects = reqNonNegInt(s.casObjects);
    const casBytes = reqNonNegInt(s.casBytes);
    if (casObjects === INVALID || casBytes === INVALID) return INVALID;
    out.storage = { casObjects, casBytes };
  }
  return out;
}

const NATIVE_STORE_V2_KEYS = ['available', 'asOf', 'notes', 'mocs', 'documents', 'wikilinkEdges', 'compartments', 'vectors'] as const;
const NATIVE_STORE_V2_VECTOR_KEYS = ['activeGeneration', 'dimensions', 'metric', 'indexed', 'projectionsCount', 'coverageRatio'] as const;

/**
 * E1126: adapt RelayBrain's exact `stats_version: 2` estate `nativeStore` block
 * (`stats_door._native_estate_stats_v2`, RelayBrain e5c454f3) to the envelope's
 * `native` shape. Every key is strictly validated (unknown keys fail closed);
 * fields RelayBrain does not report are `null`, never zero.
 *
 *   { available: false }
 *   { available: true, asOf, notes, mocs, documents, wikilinkEdges, compartments,
 *     vectors: { activeGeneration: bool, dimensions, metric, indexed: bool,
 *                projectionsCount, coverageRatio } }
 */
const GROWTH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPARTMENT_KIND_SET = new Set(['project', 'personal', 'base', 'shared', 'groups', 'group', 'repository']);
const NATIVE_STORE_V3_KEYS = [
  'available', 'asOf', 'notes', 'mocs', 'documents', 'wikilinkEdges', 'orphans',
  'compartments', 'byTier', 'byNoteType', 'storage', 'vectors', 'growth',
] as const;
const NATIVE_STORE_V3_VECTOR_KEYS = [
  'activeGeneration', 'modelId', 'dimensions', 'metric', 'indexed',
  'indexedItems', 'chunks', 'projectionsCount', 'coverageRatio',
] as const;

export function validateGrowthSeries(raw: unknown): KnowledgeGrowthSeries | null | typeof INVALID {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return INVALID;
  if (!onlyAllowedKeys(raw, ['granularity', 'windowDays', 'priorBaselineTotal', 'buckets', 'facets'])) return INVALID;
  if (raw.granularity !== 'day' && raw.granularity !== 'week') return INVALID;
  if (raw.windowDays !== 30 && raw.windowDays !== 90 && raw.windowDays !== 365) return INVALID;
  const priorBaselineTotal = reqNonNegInt(raw.priorBaselineTotal);
  if (priorBaselineTotal === INVALID) return INVALID;
  if (!Array.isArray(raw.buckets) || raw.buckets.length > 400) return INVALID;

  const buckets: GrowthBucket[] = [];
  for (const item of raw.buckets) {
    if (!isPlainObject(item) || !onlyAllowedKeys(item, [
      'bucketDate', 'newNotes', 'newDocuments', 'newTotal',
      'cumulativeNotes', 'cumulativeDocuments', 'cumulativeTotal',
    ])) return INVALID;
    const bucketDate = reqStr(item.bucketDate, 16);
    if (bucketDate === INVALID || !GROWTH_DATE_RE.test(bucketDate)) return INVALID;
    const newNotes = reqNonNegInt(item.newNotes);
    const newDocuments = reqNonNegInt(item.newDocuments);
    const newTotal = reqNonNegInt(item.newTotal);
    const cumulativeNotes = reqNonNegInt(item.cumulativeNotes);
    const cumulativeDocuments = reqNonNegInt(item.cumulativeDocuments);
    const cumulativeTotal = reqNonNegInt(item.cumulativeTotal);
    if (
      newNotes === INVALID || newDocuments === INVALID || newTotal === INVALID
      || cumulativeNotes === INVALID || cumulativeDocuments === INVALID || cumulativeTotal === INVALID
    ) return INVALID;
    buckets.push({
      bucketDate, newNotes, newDocuments, newTotal,
      cumulativeNotes, cumulativeDocuments, cumulativeTotal,
    });
  }

  if (!isPlainObject(raw.facets) || !onlyAllowedKeys(raw.facets, ['compartments', 'noteTypes', 'authors'])) return INVALID;
  const facetCompartments = raw.facets.compartments;
  if (!Array.isArray(facetCompartments) || facetCompartments.length > 500) return INVALID;
  if (!Array.isArray(raw.facets.noteTypes) || raw.facets.noteTypes.length > 64) return INVALID;
  if (!Array.isArray(raw.facets.authors) || raw.facets.authors.length > 500) return INVALID;

  const compartments: GrowthFacets['compartments'] = [];
  for (const c of facetCompartments) {
    if (!isPlainObject(c) || !onlyAllowedKeys(c, ['id', 'label', 'kind', 'count'])) return INVALID;
    const id = reqStr(c.id, 128);
    const label = reqStr(c.label, 128);
    const count = reqNonNegInt(c.count);
    if (id === INVALID || label === INVALID || count === INVALID) return INVALID;
    if (typeof c.kind !== 'string' || !COMPARTMENT_KIND_SET.has(c.kind)) return INVALID;
    compartments.push({ id, label, kind: c.kind as GrowthFacets['compartments'][number]['kind'], count });
  }

  const noteTypes: GrowthFacets['noteTypes'] = [];
  for (const nt of raw.facets.noteTypes) {
    if (!isPlainObject(nt) || !onlyAllowedKeys(nt, ['key', 'label', 'category', 'count'])) return INVALID;
    const key = reqStr(nt.key, 64);
    const label = reqStr(nt.label, 64);
    const category = optNullableStr(nt.category, 64);
    const count = reqNonNegInt(nt.count);
    if (key === INVALID || !SLUG_RE.test(key) || label === INVALID || category === INVALID || count === INVALID) return INVALID;
    noteTypes.push({ key, label, ...(category !== null ? { category } : {}), count });
  }

  const authors: GrowthFacets['authors'] = [];
  for (const a of raw.facets.authors) {
    if (!isPlainObject(a) || !onlyAllowedKeys(a, ['key', 'displayName', 'count'])) return INVALID;
    const key = reqStr(a.key, 128);
    const displayName = optNullableStr(a.displayName, 128);
    const count = reqNonNegInt(a.count);
    if (key === INVALID || displayName === INVALID || count === INVALID) return INVALID;
    authors.push({ key, displayName: displayName ?? `Author #${key.slice(0, 6)}`, count });
  }

  return {
    granularity: raw.granularity,
    windowDays: raw.windowDays,
    priorBaselineTotal,
    buckets,
    facets: { compartments, noteTypes, authors },
  };
}

export function adaptNativeStoreV3(raw: unknown): NativeEstateStats | null {
  if (!isPlainObject(raw) || typeof raw.available !== 'boolean') return null;
  if (!raw.available) {
    return onlyAllowedKeys(raw, ['available']) ? { available: false } : null;
  }
  if (!onlyAllowedKeys(raw, NATIVE_STORE_V3_KEYS)) return null;
  const asOf = optNullableStr(raw.asOf, 64);
  const total = reqNonNegInt(raw.notes);
  const mocs = reqNonNegInt(raw.mocs);
  const documents = reqNonNegInt(raw.documents);
  const links = reqNonNegInt(raw.wikilinkEdges);
  const orphans = reqNonNegInt(raw.orphans);
  const compartments = reqNonNegInt(raw.compartments);
  if (
    asOf === INVALID || total === INVALID || mocs === INVALID || documents === INVALID
    || links === INVALID || orphans === INVALID || compartments === INVALID
  ) return null;

  let byTier: Record<EstateTierKey, number> | null = null;
  if (raw.byTier !== undefined && raw.byTier !== null) {
    if (!isPlainObject(raw.byTier) || !onlyAllowedKeys(raw.byTier, ESTATE_TIER_KEYS)) return null;
    const parsedTier = {} as Record<EstateTierKey, number>;
    for (const tier of ESTATE_TIER_KEYS) {
      const rawCount = raw.byTier[tier];
      if (rawCount === undefined) {
        parsedTier[tier] = 0;
        continue;
      }
      const c = reqNonNegInt(rawCount);
      if (c === INVALID) return null;
      parsedTier[tier] = c;
    }
    byTier = parsedTier;
  }

  let byNoteType: Record<string, number> | null = null;
  if (raw.byNoteType !== undefined && raw.byNoteType !== null) {
    if (!isPlainObject(raw.byNoteType) || Object.keys(raw.byNoteType).length > 64) return null;
    const parsedTypes: Record<string, number> = {};
    for (const [k, val] of Object.entries(raw.byNoteType)) {
      if (!SLUG_RE.test(k)) return null;
      const c = reqNonNegInt(val);
      if (c === INVALID) return null;
      parsedTypes[k] = c;
    }
    byNoteType = parsedTypes;
  }

  let storage: { casObjects: number; casBytes: number } | undefined;
  if (raw.storage !== undefined && raw.storage !== null) {
    if (!isPlainObject(raw.storage) || !onlyAllowedKeys(raw.storage, ['casObjects', 'casBytes'])) return null;
    const casObjects = reqNonNegInt(raw.storage.casObjects);
    const casBytes = reqNonNegInt(raw.storage.casBytes, 1e15);
    if (casObjects === INVALID || casBytes === INVALID) return null;
    storage = { casObjects, casBytes };
  }

  const v = raw.vectors;
  if (!isPlainObject(v) || !onlyAllowedKeys(v, NATIVE_STORE_V3_VECTOR_KEYS)) return null;
  const activeGeneration = optNullableStr(v.activeGeneration, 64);
  const modelId = optNullableStr(v.modelId, 128);
  const dimensions = optNullableNonNegInt(v.dimensions, 65_536);
  const metric = optNullableStr(v.metric, 32);
  const indexedItems = optNullableNonNegInt(v.indexedItems);
  const chunks = optNullableNonNegInt(v.chunks);
  const projections = optNullableNonNegInt(v.projectionsCount);
  const coverageRatio = optNullableNonNegNum(v.coverageRatio, 1);
  if (
    activeGeneration === INVALID || modelId === INVALID || dimensions === INVALID || metric === INVALID
    || indexedItems === INVALID || chunks === INVALID || projections === INVALID || coverageRatio === INVALID
  ) return null;
  if (v.indexed !== undefined && typeof v.indexed !== 'boolean') return null;
  if (metric !== null && !SLUG_RE.test(metric)) return null;
  const vectorAvailable = typeof v.indexed === 'boolean'
    ? (v.indexed && activeGeneration !== null)
    : activeGeneration !== null;

  const growth = validateGrowthSeries(raw.growth);
  if (growth === INVALID) return null;

  return {
    available: true,
    asOf,
    notes: {
      total,
      mocs,
      documents,
      links,
      orphans,
      byTier,
      ...(byNoteType !== null ? { byNoteType } : {}),
      compartments,
    },
    vectors: {
      available: vectorAvailable,
      activeGeneration,
      modelId,
      dimensions,
      indexedItems,
      chunks,
      projections,
      metric,
      coverageRatio,
    },
    ...(storage ? { storage } : {}),
    ...(growth !== null ? { growth } : {}),
  };
}

export function isNativeStoreV3Answer(raw: unknown): boolean {
  return isPlainObject(raw) && raw.stats_version === 3 && 'nativeStore' in raw;
}

export function adaptNativeStoreV2(raw: unknown): NativeEstateStats | null {
  if (!isPlainObject(raw) || typeof raw.available !== 'boolean') return null;
  if (!raw.available) {
    return onlyAllowedKeys(raw, ['available']) ? { available: false } : null;
  }
  if (!onlyAllowedKeys(raw, NATIVE_STORE_V2_KEYS)) return null;
  const asOf = optNullableStr(raw.asOf, 64);
  const total = reqNonNegInt(raw.notes);
  const mocs = reqNonNegInt(raw.mocs);
  const documents = reqNonNegInt(raw.documents);
  const links = reqNonNegInt(raw.wikilinkEdges);
  const compartments = reqNonNegInt(raw.compartments);
  if (asOf === INVALID || total === INVALID || mocs === INVALID || documents === INVALID
    || links === INVALID || compartments === INVALID) return null;

  const v = raw.vectors;
  if (!isPlainObject(v) || !onlyAllowedKeys(v, NATIVE_STORE_V2_VECTOR_KEYS)) return null;
  if (typeof v.activeGeneration !== 'boolean' || typeof v.indexed !== 'boolean') return null;
  const dimensions = optNullableNonNegInt(v.dimensions, 65_536);
  const metric = optNullableStr(v.metric, 32);
  const projections = reqNonNegInt(v.projectionsCount);
  const coverageRatio = optNullableNonNegNum(v.coverageRatio, 1);
  if (dimensions === INVALID || metric === INVALID || projections === INVALID || coverageRatio === INVALID) return null;
  if (metric !== null && !SLUG_RE.test(metric)) return null;

  return {
    available: true,
    asOf,
    notes: { total, mocs, documents, links, orphans: null, byTier: null, compartments },
    vectors: {
      available: v.indexed && v.activeGeneration,
      activeGeneration: null,
      modelId: null,
      dimensions,
      indexedItems: null,
      chunks: null,
      projections,
      metric,
      coverageRatio,
    },
  };
}

/** True when an estate answer is RelayBrain's `stats_version: 2` native-store shape. */
export function isNativeStoreV2Answer(raw: unknown): boolean {
  return isPlainObject(raw) && raw.stats_version === 2 && 'nativeStore' in raw;
}

export function validateEstateStatsResponse(
  raw: unknown,
): { audience: 'estate'; broker: EstateBrokerStats; native?: NativeEstateStats; digestion: DigestionStatusCounts; processing?: ProcessingStatus } | null {
  if (!isPlainObject(raw)) return null;
  if (raw.protocol_version !== 2 || raw.audience !== 'estate') return null;
  if (raw.stats_version !== undefined && raw.stats_version !== 2 && raw.stats_version !== 3) return null;
  if (isNativeStoreV3Answer(raw)) {
    if (!onlyAllowedKeys(raw, ['protocol_version', 'stats_version', 'audience', 'nativeStore', 'digestion', 'processing'])) return null;
    const { processing: upstreamProcessing, ...estateStats } = raw;
    if (hasUnsafeStatsText(estateStats)) return null;
    const digestionV3 = raw.digestion === undefined ? { available: false } : validateDigestion(raw.digestion);
    if (digestionV3 === INVALID) return null;
    const nativeV3 = adaptNativeStoreV3(raw.nativeStore);
    if (!nativeV3) return null;
    let processing: ProcessingStatus | undefined;
    if (upstreamProcessing !== undefined) {
      const parsedProcessing = validateProcessing(upstreamProcessing);
      processing = parsedProcessing === INVALID ? { available: false, reason: 'invalid' } : parsedProcessing;
    }
    return {
      audience: 'estate',
      broker: { reachable: false, asOf: null },
      native: nativeV3,
      digestion: digestionV3,
      ...(processing !== undefined ? { processing } : {}),
    };
  }
  if (raw.stats_version === 3) return null;
  if (isNativeStoreV2Answer(raw)) {
    // RelayBrain native PG estate answer (E1126): no broker block at all.
    if (!onlyAllowedKeys(raw, ['protocol_version', 'stats_version', 'audience', 'nativeStore', 'digestion'])) return null;
    if (hasUnsafeStatsText(raw)) return null;
    const digestionV2 = raw.digestion === undefined ? { available: false } : validateDigestion(raw.digestion);
    if (digestionV2 === INVALID) return null;
    const nativeV2 = adaptNativeStoreV2(raw.nativeStore);
    if (!nativeV2) return null;
    return {
      audience: 'estate',
      broker: { reachable: false, asOf: null },
      native: nativeV2,
      digestion: digestionV2,
    };
  }
  if (!onlyAllowedKeys(raw, ['protocol_version', 'stats_version', 'audience', 'broker', 'native', 'digestion'])) return null;
  if (hasUnsafeStatsText(raw)) return null;

  const digestion = raw.digestion === undefined ? { available: false } : validateDigestion(raw.digestion);
  if (digestion === INVALID) return null;

  let native: NativeEstateStats | undefined;
  if (raw.native !== undefined) {
    const parsedNative = validateNativeEstateStats(raw.native);
    if (parsedNative === INVALID) return null;
    native = parsedNative;
  }

  const brokerRaw = raw.broker;
  if (!isPlainObject(brokerRaw) || typeof brokerRaw.reachable !== 'boolean') return null;

  if (!brokerRaw.reachable) {
    if (!onlyAllowedKeys(brokerRaw, ['reachable', 'asOf'])) return null;
    const asOf = optNullableStr(brokerRaw.asOf, 64);
    if (asOf === INVALID) return null;
    return {
      audience: 'estate',
      broker: { reachable: false, asOf },
      ...(native !== undefined ? { native } : {}),
      digestion,
    };
  }

  const brokerAllowed = [
    'reachable', 'asOf', 'vaultNotes', 'vectors', 'retrievalEval', 'storage',
    'sync', 'gitSnapshot', 'backup', 'restoreTest', 'privacyCanary', 'pipelines',
    'vaultHealth', 'notesOverTime',
  ];
  if (!onlyAllowedKeys(brokerRaw, brokerAllowed)) return null;

  const asOf = optNullableStr(brokerRaw.asOf, 64);
  const vaultNotes = validateEstateVaultNotes(brokerRaw.vaultNotes);
  const vectors = validateEstateVectors(brokerRaw.vectors);
  const pipelines = validateEstatePipelines(brokerRaw.pipelines);
  const notesOverTime = validateNotesOverTime(brokerRaw.notesOverTime);
  if (asOf === INVALID || vaultNotes === INVALID || vectors === INVALID || pipelines === INVALID || notesOverTime === INVALID) return null;

  let retrievalEval: EstateBrokerReachableStats['retrievalEval'] = null;
  if (brokerRaw.retrievalEval !== undefined && brokerRaw.retrievalEval !== null) {
    if (!isPlainObject(brokerRaw.retrievalEval) || !onlyAllowedKeys(brokerRaw.retrievalEval, ['hybridMrr', 'recallAt5', 'evalDate'])) return null;
    const hybridMrr = optNullableNonNegNum(brokerRaw.retrievalEval.hybridMrr, 10);
    const recallAt5 = optNullableNonNegNum(brokerRaw.retrievalEval.recallAt5, 10);
    const evalDate = optNullableStr(brokerRaw.retrievalEval.evalDate, 32);
    if (hybridMrr === INVALID || recallAt5 === INVALID || evalDate === INVALID) return null;
    retrievalEval = { hybridMrr, recallAt5, evalDate };
  }

  let storage: EstateBrokerReachableStats['storage'] = null;
  if (brokerRaw.storage !== undefined && brokerRaw.storage !== null) {
    if (!isPlainObject(brokerRaw.storage) || !onlyAllowedKeys(brokerRaw.storage, ['usedBytes', 'totalBytes', 'usedPercent'])) return null;
    const usedBytes = optNullableNonNegNum(brokerRaw.storage.usedBytes);
    const totalBytes = optNullableNonNegNum(brokerRaw.storage.totalBytes);
    const usedPercent = optNullableNonNegNum(brokerRaw.storage.usedPercent, 100);
    if (usedBytes === INVALID || totalBytes === INVALID || usedPercent === INVALID) return null;
    storage = { usedBytes, totalBytes, usedPercent };
  }

  let sync: EstateBrokerReachableStats['sync'] = null;
  if (brokerRaw.sync !== undefined && brokerRaw.sync !== null) {
    if (!isPlainObject(brokerRaw.sync) || !onlyAllowedKeys(brokerRaw.sync, ['ok', 'couchdbUp', 'daemonUp', 'couchdbVaultSizeBytes'])) return null;
    if (typeof brokerRaw.sync.ok !== 'boolean' || typeof brokerRaw.sync.couchdbUp !== 'boolean' || typeof brokerRaw.sync.daemonUp !== 'boolean') return null;
    const couchdbVaultSizeBytes = optNullableNonNegNum(brokerRaw.sync.couchdbVaultSizeBytes);
    if (couchdbVaultSizeBytes === INVALID) return null;
    sync = {
      ok: brokerRaw.sync.ok,
      couchdbUp: brokerRaw.sync.couchdbUp,
      daemonUp: brokerRaw.sync.daemonUp,
      couchdbVaultSizeBytes,
    };
  }

  const git = validateAgeCheck(brokerRaw.gitSnapshot, 'ok');
  const backup = validateAgeCheck(brokerRaw.backup, 'ok');
  const restore = validateAgeCheck(brokerRaw.restoreTest, 'ok');
  const canary = validateAgeCheck(brokerRaw.privacyCanary, 'clean');
  if (git === INVALID || backup === INVALID || restore === INVALID || canary === INVALID) return null;

  let vaultHealth: EstateBrokerReachableStats['vaultHealth'] = null;
  if (brokerRaw.vaultHealth !== undefined && brokerRaw.vaultHealth !== null) {
    const healthAllowed = ['brokenLinks', 'missingFrontmatter', 'staleNotes', 'duplicates', 'notesScanned', 'orphans', 'wikilinkEdges'];
    if (!isPlainObject(brokerRaw.vaultHealth) || !onlyAllowedKeys(brokerRaw.vaultHealth, healthAllowed)) return null;
    const brokenLinks = optNullableNonNegInt(brokerRaw.vaultHealth.brokenLinks);
    const missingFrontmatter = optNullableNonNegInt(brokerRaw.vaultHealth.missingFrontmatter);
    const staleNotes = optNullableNonNegInt(brokerRaw.vaultHealth.staleNotes);
    const duplicates = optNullableNonNegInt(brokerRaw.vaultHealth.duplicates);
    const notesScanned = optNullableNonNegInt(brokerRaw.vaultHealth.notesScanned);
    const orphans = optNullableNonNegInt(brokerRaw.vaultHealth.orphans);
    const wikilinkEdges = optNullableNonNegInt(brokerRaw.vaultHealth.wikilinkEdges);
    if ([brokenLinks, missingFrontmatter, staleNotes, duplicates, notesScanned, orphans, wikilinkEdges].includes(INVALID)) return null;
    vaultHealth = {
      brokenLinks: brokenLinks as number | null,
      missingFrontmatter: missingFrontmatter as number | null,
      staleNotes: staleNotes as number | null,
      duplicates: duplicates as number | null,
      notesScanned: notesScanned as number | null,
      orphans: orphans as number | null,
      wikilinkEdges: wikilinkEdges as number | null,
    };
  }

  return {
    audience: 'estate',
    broker: {
      reachable: true,
      asOf,
      vaultNotes,
      vectors,
      retrievalEval,
      storage,
      sync,
      gitSnapshot: git ? { ok: git.flag, ageSeconds: git.ageSeconds, lastAt: git.lastAt } : null,
      backup: backup ? { ok: backup.flag, ageSeconds: backup.ageSeconds, lastAt: backup.lastAt } : null,
      restoreTest: restore ? { ok: restore.flag, ageSeconds: restore.ageSeconds, lastAt: restore.lastAt } : null,
      privacyCanary: canary ? { clean: canary.flag, ageSeconds: canary.ageSeconds, lastAt: canary.lastAt } : null,
      pipelines,
      vaultHealth,
      notesOverTime,
    },
    ...(native !== undefined ? { native } : {}),
    digestion,
  };
}

export function validateOwnStatsResponse(
  raw: unknown,
): { audience: 'own'; indexComplete: boolean; indexUpdatedAt: string | null; readable: OwnReadableStats | null; digestion: DigestionStatusCounts } | null {
  if (!isPlainObject(raw)) return null;
  if (raw.protocol_version !== 2 || raw.audience !== 'own') return null;
  if (raw.stats_version !== undefined && raw.stats_version !== 2 && raw.stats_version !== 3) return null;
  if (!onlyAllowedKeys(raw, ['protocol_version', 'stats_version', 'audience', 'indexComplete', 'indexUpdatedAt', 'readable', 'digestion'])) return null;
  if (hasUnsafeStatsText(raw)) return null;
  if (typeof raw.indexComplete !== 'boolean') return null;
  const indexUpdatedAt = optNullableStr(raw.indexUpdatedAt, 64);
  if (indexUpdatedAt === INVALID) return null;

  const digestion = raw.digestion === undefined ? { available: false } : validateDigestion(raw.digestion);
  if (digestion === INVALID) return null;

  if (!raw.indexComplete) {
    if (raw.readable !== null && raw.readable !== undefined) return null;
    return { audience: 'own', indexComplete: false, indexUpdatedAt, readable: null, digestion };
  }

  const r = raw.readable;
  if (raw.stats_version === 3) {
    if (!isPlainObject(r) || !onlyAllowedKeys(r, [
      'notes', 'mocs', 'documents', 'wikilinkEdges', 'orphans',
      'compartments', 'byTier', 'byNoteType', 'growth',
    ])) return null;
    const notes = reqNonNegInt(r.notes);
    const mocs = reqNonNegInt(r.mocs);
    const documents = reqNonNegInt(r.documents);
    const wikilinkEdges = reqNonNegInt(r.wikilinkEdges);
    const orphans = reqNonNegInt(r.orphans);
    const compartments = r.compartments === undefined ? undefined : reqNonNegInt(r.compartments);
    if (
      notes === INVALID || mocs === INVALID || documents === INVALID
      || wikilinkEdges === INVALID || orphans === INVALID || compartments === INVALID
    ) return null;

    let byTier: Record<OwnTierKey, number> | null = null;
    if (r.byTier !== undefined && r.byTier !== null) {
      if (!isPlainObject(r.byTier) || !onlyAllowedKeys(r.byTier, OWN_TIER_KEYS)) return null;
      const parsedTier = {} as Record<OwnTierKey, number>;
      for (const tier of OWN_TIER_KEYS) {
        const val = r.byTier[tier];
        if (val === undefined) {
          parsedTier[tier] = 0;
          continue;
        }
        const c = reqNonNegInt(val);
        if (c === INVALID) return null;
        parsedTier[tier] = c;
      }
      byTier = parsedTier;
    }

    let byNoteType: Record<string, number> | undefined;
    if (r.byNoteType !== undefined && r.byNoteType !== null) {
      if (!isPlainObject(r.byNoteType) || Object.keys(r.byNoteType).length > 64) return null;
      const parsedTypes: Record<string, number> = {};
      for (const [k, val] of Object.entries(r.byNoteType)) {
        if (!SLUG_RE.test(k)) return null;
        const c = reqNonNegInt(val);
        if (c === INVALID) return null;
        parsedTypes[k] = c;
      }
      byNoteType = parsedTypes;
    }

    const growth = validateGrowthSeries(r.growth);
    if (growth === INVALID) return null;

    return {
      audience: 'own',
      indexComplete: true,
      indexUpdatedAt,
      readable: {
        notes,
        mocs,
        documents,
        wikilinkEdges,
        orphans,
        ...(compartments !== undefined ? { compartments } : {}),
        byTier,
        ...(byNoteType !== undefined ? { byNoteType } : {}),
        ...(growth !== null ? { growth } : {}),
      },
      digestion,
    };
  }

  if (!isPlainObject(r) || !onlyAllowedKeys(r, ['notes', 'mocs', 'documents', 'wikilinkEdges', 'orphans', 'byTier'])) return null;
  const notes = reqNonNegInt(r.notes);
  const mocs = reqNonNegInt(r.mocs);
  const documents = reqNonNegInt(r.documents);
  const wikilinkEdges = reqNonNegInt(r.wikilinkEdges);
  const orphans = reqNonNegInt(r.orphans);
  if (notes === INVALID || mocs === INVALID || documents === INVALID || wikilinkEdges === INVALID || orphans === INVALID) return null;
  if (!isPlainObject(r.byTier)) return null;
  const tierKeys = Object.keys(r.byTier);
  const isCompartmentTiers = onlyAllowedKeys(r.byTier, LEGACY_OWN_TIER_KEYS)
    && LEGACY_OWN_TIER_KEYS.every((tier) => (r.byTier as Record<string, unknown>)[tier] !== undefined);
  if (!isCompartmentTiers) {
    // E1126: RelayBrain native PG `stats_version: 2` reports `byTier` as a note-type
    // map (`rb_notes.native_own_stats.tier_counts`, e.g. {"note":3,"moc":1,"document":2},
    // or {} when no compartment is admitted). Accept it only on a v2 answer, as `byNoteType`.
    if (raw.stats_version !== 2 || tierKeys.length > 32) return null;
    const byNoteType: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.byTier)) {
      if (!SLUG_RE.test(k)) return null;
      const count = reqNonNegInt(v);
      if (count === INVALID) return null;
      byNoteType[k] = count;
    }
    return {
      audience: 'own',
      indexComplete: true,
      indexUpdatedAt,
      readable: { notes, mocs, documents, wikilinkEdges, orphans, byTier: null, byNoteType },
      digestion,
    };
  }
  const byTier = {} as Record<LegacyOwnTierKey, number>;
  for (const tier of LEGACY_OWN_TIER_KEYS) {
    const count = reqNonNegInt(r.byTier[tier]);
    if (count === INVALID) return null;
    byTier[tier] = count;
  }

  return {
    audience: 'own',
    indexComplete: true,
    indexUpdatedAt,
    readable: { notes, mocs, documents, wikilinkEdges, orphans, byTier },
    digestion,
  };
}

/**
 * Derive the source's `/knowledge/stats` endpoint strictly from its configured
 * `knowledge_get_endpoint` or `knowledge_query_endpoint` (`/knowledge/(get|search)$`
 * -> `/knowledge/stats`). Any other path shape is `null`.
 */
export function knowledgeStatsUrl(endpoint: string): string | null {
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  const match = /^(.*)\/knowledge\/(get|search)\/?$/.exec(url.pathname);
  if (!match) return null;
  url.pathname = `${match[1]}/knowledge/stats`;
  url.search = '';
  return url.toString();
}

const AUTHOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function enrichGrowthAuthorNames(growth: KnowledgeGrowthSeries | null | undefined): Promise<void> {
  if (!growth || growth.facets.authors.length === 0) return;
  const unresolvedUuids = growth.facets.authors
    .filter((a) => AUTHOR_UUID_RE.test(a.key) && (AUTHOR_UUID_RE.test(a.displayName) || a.displayName.startsWith('Author #')))
    .map((a) => a.key);
  if (unresolvedUuids.length === 0) return;
  try {
    const rows = await pool.query(
      `SELECT id::text AS id, COALESCE(NULLIF(display_name, ''), handle) AS label
         FROM principals
        WHERE id = ANY($1::uuid[]) AND status = 'active'`,
      [unresolvedUuids],
    );
    const byId = new Map<string, string>();
    for (const r of rows.rows) {
      if (r.id && r.label && !isUnsafeText(String(r.label))) {
        byId.set(String(r.id).toLowerCase(), String(r.label));
      }
    }
    for (const author of growth.facets.authors) {
      const mapped = byId.get(author.key.toLowerCase());
      if (mapped) author.displayName = mapped;
    }
  } catch {
    // Fallback cleanly to Author #<short> when principal lookup is unavailable.
  }
}

export async function readKnowledgeContentStatistics(
  req: AuthRequest,
  input: { sourceId: string; audience: ContentStatisticsAudienceKind; growth?: KnowledgeGrowthFilterQuery; includeProcessingItems?: boolean },
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<ContentStatisticsResult> {
  const result = await pool.query(
    `SELECT s.id, s.slug, s.name, s.status, s.retired_at,
            s.knowledge_query_endpoint, s.knowledge_get_endpoint,
            s.knowledge_claims_mode, s.knowledge_subject_mode,
            s.knowledge_relevant_groups, s.knowledge_allowed_networks,
            s.knowledge_core_credential_ref,
            s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
            s.knowledge_endpoint_certificate_sha256,
            s.current_descriptor_version,
            v.descriptor
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.id = $1`,
    [input.sourceId],
  );
  if (result.rows.length === 0) {
    return { ok: false, kind: 'not_found', message: 'No such knowledge source' };
  }
  const row = result.rows[0] as SourceRow;
  if (row.retired_at !== null || row.status === 'retired') {
    return { ok: false, kind: 'not_found', message: 'No such knowledge source' };
  }
  if (isBoardSource(row.slug)) {
    const board = await readBoardContentStatistics(req, {
      audience: input.audience,
      growth: input.growth,
    });
    return {
      ok: true,
      envelope: {
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: row.id,
        sourceName: row.name,
        inProcess: true,
        audience: input.audience,
        supported: true,
        board,
      },
    };
  }

  let requestBody: Record<string, unknown>;
  if (input.audience === 'own') {
    const arms = await evaluateKnowledgeArms(req, row);
    if (!arms) {
      return { ok: false, kind: 'not_found', message: 'No such knowledge source' };
    }
    const block = row.descriptor?.knowledgeSource ?? null;
    if (
      row.knowledge_claims_mode !== 'asserted'
      || !block
      || block.protocol_version !== 2
      || block.compartment_mode !== 'dynamic-opaque'
    ) {
      return {
        ok: true,
        envelope: {
          schemaVersion: CONTENT_STATISTICS_SCHEMA,
          sourceId: row.id,
          sourceName: row.name,
          audience: 'own',
          supported: false,
        },
      };
    }
    // S0a (card 029705b4): own-audience statistics are counts over the caller's whole
    // scope with no per-item placement, so no count can be shown to be about a matched
    // Project only. A Project-only caller gets the unsupported envelope, before signing.
    if (!narrowingAdmitsUnplacedRead(knowledgeProjectNarrowing(req, row.id, arms))) {
      return {
        ok: true,
        envelope: {
          schemaVersion: CONTENT_STATISTICS_SCHEMA,
          sourceId: row.id,
          sourceName: row.name,
          audience: 'own',
          supported: false,
        },
      };
    }
    const assertion = await signKnowledgeAssertion({
      armEvaluation: arms,
      issuer: options.issuer,
      callerGroupIds: options.callerGroupIds ?? [],
    });
    const growthReq = {
      granularity: input.growth?.granularity ?? 'day',
      windowDays: input.growth?.windowDays ?? 90,
      ...(input.growth?.compartment ? { compartment: input.growth.compartment } : {}),
      ...(input.growth?.noteType ? { noteType: input.growth.noteType } : {}),
      ...(input.growth?.author ? { author: input.growth.author } : {}),
    };
    requestBody = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'own',
      assertion,
      filter: normalizeKnowledgeFilter(['docs']),
      growth: growthReq,
    };
  } else {
    const growthReq = {
      granularity: input.growth?.granularity ?? 'day',
      windowDays: input.growth?.windowDays ?? 90,
      ...(input.growth?.compartment ? { compartment: input.growth.compartment } : {}),
      ...(input.growth?.noteType ? { noteType: input.growth.noteType } : {}),
      ...(input.growth?.author ? { author: input.growth.author } : {}),
    };
    requestBody = {
      protocol_version: 2,
      stats_version: 3,
      audience: 'estate',
      growth: growthReq,
      processing: true,
      ...(input.includeProcessingItems &&
        (scopesSatisfy(req.scopes, 'tasks:read') || scopesSatisfy(req.scopes, 'reports:read'))
        ? { processing_board_items: true } : {}),
    };
  }

  const endpoint = row.knowledge_get_endpoint ?? row.knowledge_query_endpoint;
  const url = endpoint ? knowledgeStatsUrl(endpoint) : null;
  if (!url) {
    return {
      ok: true,
      envelope: {
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: row.id,
        sourceName: row.name,
        audience: input.audience,
        supported: false,
      },
    };
  }

  const credential = resolveChannelCredential(row.knowledge_core_credential_ref);
  if (!credential) {
    return { ok: false, kind: 'unavailable', message: 'Knowledge source channel credential is unavailable' };
  }
  const channel = channelAuthDialOptions(credential);
  const dialOnce = (bodyObj: Record<string, unknown>) => dialKnowledgeSource({
    url,
    method: 'POST',
    body: JSON.stringify(bodyObj),
    headers: { 'content-type': 'application/json', ...(channel.headers ?? {}) },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: DIAL_TIMEOUT_MS,
    ...(options.trustAnchors !== undefined ? { trustAnchors: options.trustAnchors } : {}),
    trust: dialTrustFor(row),
  });

  let dialed = await dialOnce(requestBody);
  if (dialed.ok && dialed.status === 400 && requestBody.processing_board_items === true) {
    const { processing_board_items: _droppedBoardItems, ...aggregateProcessing } = requestBody;
    requestBody = aggregateProcessing;
    dialed = await dialOnce(requestBody);
  }
  // A source that predates the processing block refuses the unknown key with 400: ask again without it first.
  if (dialed.ok && dialed.status === 400 && requestBody.processing === true) {
    const { processing: _droppedProcessing, ...withoutProcessing } = requestBody;
    requestBody = withoutProcessing;
    dialed = await dialOnce(requestBody);
  }
  // Fall back cleanly from stats_version: 3 -> stats_version: 2 -> legacy v1 when a source rejects newer protocol fields with 400.
  if (dialed.ok && dialed.status === 400 && requestBody.stats_version === 3) {
    const { growth: _droppedGrowth, ...v2Base } = requestBody;
    dialed = await dialOnce({ ...v2Base, stats_version: 2 });
    if (dialed.ok && dialed.status === 400) {
      const { stats_version: _droppedVer, ...legacyBody } = v2Base;
      dialed = await dialOnce(legacyBody);
    }
  } else if (dialed.ok && dialed.status === 400 && 'stats_version' in requestBody) {
    const { stats_version: _dropped, growth: _droppedGrowth, ...legacyBody } = requestBody;
    dialed = await dialOnce(legacyBody);
  }

  if (!dialed.ok) {
    return { ok: false, kind: 'unavailable', message: 'Knowledge source content statistics are currently unavailable' };
  }
  if (dialed.status === 404) {
    return {
      ok: true,
      envelope: {
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: row.id,
        sourceName: row.name,
        audience: input.audience,
        supported: false,
      },
    };
  }
  if ([401, 403].includes(dialed.status)) {
    return { ok: false, kind: 'refused', message: 'Knowledge source refused the request' };
  }
  if (dialed.status === 400) {
    return { ok: false, kind: 'protocol_error', message: 'Knowledge source returned an invalid content statistics response' };
  }
  if (dialed.status < 200 || dialed.status >= 300) {
    return { ok: false, kind: 'unavailable', message: 'Knowledge source content statistics are currently unavailable' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(dialed.body);
  } catch {
    return { ok: false, kind: 'protocol_error', message: 'Knowledge source returned an invalid content statistics response' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, kind: 'protocol_error', message: 'Knowledge source returned an invalid content statistics response' };
  }

  if (parsed.protocol_version === 2 && parsed.status === 'refused') {
    if (parsed.code === 'not_supported' && onlyAllowedKeys(parsed, ['protocol_version', 'status', 'code'])) {
      return {
        ok: true,
        envelope: {
          schemaVersion: CONTENT_STATISTICS_SCHEMA,
          sourceId: row.id,
          sourceName: row.name,
          audience: input.audience,
          supported: false,
        },
      };
    }
    if (input.audience === 'own' && parsed.code === 'not_available_yet' && onlyAllowedKeys(parsed, ['protocol_version', 'status', 'code'])) {
      return {
        ok: true,
        envelope: {
          schemaVersion: CONTENT_STATISTICS_SCHEMA,
          sourceId: row.id,
          sourceName: row.name,
          audience: 'own',
          supported: true,
          indexComplete: false,
          indexUpdatedAt: null,
          readable: null,
          digestion: { available: false },
        },
      };
    }
    return { ok: false, kind: 'refused', message: 'Knowledge source refused the request' };
  }

  if (input.audience === 'estate') {
    let validated = validateEstateStatsResponse(parsed);
    if (!validated) {
      return { ok: false, kind: 'protocol_error', message: 'Knowledge source returned an invalid content statistics response' };
    }
    // E1126: a stats_version-aware source without a native PG store (legacy kf-broker
    // deployment) answers v2 with `nativeStore: { available: false }` and no broker block.
    // Ask once more with the legacy v1 body so the kf-broker estate statistics stay intact;
    // keep the v2 answer if the legacy dial does not yield a valid broker answer.
    if (validated.native?.available === false && (isNativeStoreV3Answer(parsed) || isNativeStoreV2Answer(parsed)) && 'stats_version' in requestBody) {
      const { stats_version: _droppedV2, growth: _droppedGrowth, processing: _droppedProcessing,
        processing_board_items: _droppedBoardItems, ...legacyBody } = requestBody;
      const legacy = await dialOnce(legacyBody);
      if (legacy.ok && legacy.status >= 200 && legacy.status < 300) {
        let legacyParsed: unknown = null;
        try { legacyParsed = JSON.parse(legacy.body); } catch { legacyParsed = null; }
        const legacyValidated = (isNativeStoreV3Answer(legacyParsed) || isNativeStoreV2Answer(legacyParsed))
          ? null
          : validateEstateStatsResponse(legacyParsed);
        if (legacyValidated) validated = legacyValidated;
      }
    }
    if (validated.processing?.available) {
      validated.processing = input.includeProcessingItems
        ? await narrowProcessingItems(req, validated.processing)
        : { ...validated.processing, items: [], itemsTruncated: false };
    }
    await enrichGrowthAuthorNames(validated.native?.growth);
    return {
      ok: true,
      envelope: {
        schemaVersion: CONTENT_STATISTICS_SCHEMA,
        sourceId: row.id,
        sourceName: row.name,
        supported: true,
        ...validated,
      },
    };
  }

  const validated = validateOwnStatsResponse(parsed);
  if (!validated) {
    return { ok: false, kind: 'protocol_error', message: 'Knowledge source returned an invalid content statistics response' };
  }
  await enrichGrowthAuthorNames(validated.readable?.growth);
  return {
    ok: true,
    envelope: {
      schemaVersion: CONTENT_STATISTICS_SCHEMA,
      sourceId: row.id,
      sourceName: row.name,
      supported: true,
      ...validated,
    },
  };
}


function safeOverviewSourceName(raw: string): string {
  const cleaned = String(raw ?? '').replace(CONTROL_RE, ' ').trim();
  if (!cleaned || isUnsafeText(cleaned)) return 'Knowledge source';
  return cleaned;
}

function alignSourceGrowthToDates(
  growth: KnowledgeGrowthSeries | null | undefined,
  canonicalDates: string[],
): {
  available: boolean;
  latestTotal: number;
  windowAddedTotal: number;
  buckets: Array<{ bucketDate: string; newTotal: number; cumulativeTotal: number }>;
} {
  if (!growth || !Array.isArray(growth.buckets) || growth.buckets.length === 0) {
    return {
      available: false,
      latestTotal: 0,
      windowAddedTotal: 0,
      buckets: canonicalDates.map((bucketDate) => ({ bucketDate, newTotal: 0, cumulativeTotal: 0 })),
    };
  }
  const byDate = new Map<string, { newTotal: number; cumulativeTotal: number }>();
  for (const b of growth.buckets) {
    const d = b.bucketDate ?? b.bucketStart;
    if (!d) continue;
    byDate.set(d, {
      newTotal: Number.isFinite(b.newTotal) ? b.newTotal : 0,
      cumulativeTotal: Number.isFinite(b.cumulativeTotal) ? b.cumulativeTotal : 0,
    });
  }
  let running = Number.isFinite(growth.priorBaselineTotal) ? growth.priorBaselineTotal : 0;
  let windowAddedTotal = 0;
  const aligned: Array<{ bucketDate: string; newTotal: number; cumulativeTotal: number }> = [];
  for (const bucketDate of canonicalDates) {
    const hit = byDate.get(bucketDate);
    if (hit) {
      running = hit.cumulativeTotal;
      windowAddedTotal += hit.newTotal;
      aligned.push({ bucketDate, newTotal: hit.newTotal, cumulativeTotal: hit.cumulativeTotal });
    } else {
      aligned.push({ bucketDate, newTotal: 0, cumulativeTotal: running });
    }
  }
  const latestTotal = aligned.length > 0 ? aligned[aligned.length - 1].cumulativeTotal : running;
  return {
    available: true,
    latestTotal,
    windowAddedTotal,
    buckets: aligned,
  };
}

function mapBrokerNotesOverTime(
  notesOverTime: Array<{ date: string; notes: number; orphans: number }> | undefined,
  canonicalDates: string[],
): KnowledgeGrowthSeries | null {
  if (!Array.isArray(notesOverTime) || notesOverTime.length === 0) return null;
  const sorted = [...notesOverTime]
    .filter((pt) => pt && typeof pt.date === 'string' && DATE_RE.test(pt.date) && Number.isFinite(pt.notes))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length === 0) return null;
  const pointAt = (dateStr: string): number | null => {
    let val: number | null = null;
    for (const pt of sorted) {
      if (pt.date <= dateStr) val = pt.notes;
      else break;
    }
    return val;
  };
  let prev = pointAt(canonicalDates[0] ?? '') ?? sorted[0].notes;
  const buckets: GrowthBucket[] = canonicalDates.map((bucketDate, idx) => {
    const cur = pointAt(bucketDate) ?? prev;
    const delta = idx === 0 ? 0 : Math.max(0, cur - prev);
    prev = cur;
    return {
      bucketDate,
      newNotes: delta,
      newDocuments: 0,
      newTotal: delta,
      cumulativeNotes: cur,
      cumulativeDocuments: 0,
      cumulativeTotal: cur,
    };
  });
  return {
    granularity: 'week',
    windowDays: 90,
    priorBaselineTotal: buckets[0]?.cumulativeTotal ?? 0,
    buckets,
    facets: { compartments: [], noteTypes: [], authors: [] },
  };
}

export async function readAllSourcesContentStatistics(
  req: AuthRequest,
  input: {
    sources: KnowledgeSourceSummary[];
    audience: ContentStatisticsAudienceKind;
    growth?: KnowledgeGrowthFilterQuery;
    now?: Date;
  },
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<AllSourcesContentStatisticsEnvelope> {
  const windowDays: 30 | 90 | 365 = input.growth?.windowDays === 30 || input.growth?.windowDays === 365 ? input.growth.windowDays : 90;
  const granularity: 'day' | 'week' = input.growth?.granularity === 'day' || input.growth?.granularity === 'week'
    ? input.growth.granularity
    : (windowDays === 30 ? 'day' : 'week');
  const growthQuery: KnowledgeGrowthFilterQuery = {
    granularity,
    windowDays,
    ...(input.growth?.project ? { project: input.growth.project } : {}),
    ...(input.growth?.kind ? { kind: input.growth.kind } : {}),
    ...(input.growth?.author ? { author: input.growth.author } : {}),
  };

  const orderedSources = [...input.sources].sort((a, b) => {
    const aIn = a.inProcess === true ? 0 : 1;
    const bIn = b.inProcess === true ? 0 : 1;
    if (aIn !== bIn) return aIn - bIn;
    return a.name.localeCompare(b.name);
  });

  const { bucketDates } = buildBucketKeys(windowDays, granularity, input.now ?? new Date());

  const outcomes = await Promise.all(
    orderedSources.map(async (source) => {
      try {
        const outcome = await readKnowledgeContentStatistics(
          req,
          { sourceId: source.id, audience: input.audience, growth: growthQuery },
          options,
        );
        return { source, outcome };
      } catch {
        return {
          source,
          outcome: { ok: false, kind: 'unavailable', message: 'Knowledge source content statistics are currently unavailable' } as ContentStatisticsResult,
        };
      }
    }),
  );

  let boardSearchableTotal = 0;
  let boardReports = 0;
  let boardReportsPinned = 0;
  let boardReportsArchived: number | undefined;
  let boardTasks = 0;
  let boardTasksOpen = 0;
  let boardTasksCompleted = 0;
  let boardProjects = 0;
  let boardProjectsArchived: number | undefined;
  let boardSkills = 0;
  let boardSearchCoverage: AllSourcesContentStatisticsEnvelope['combined']['boardSearchCoverage'] = null;

  let externalNotesSum = 0;
  let externalDocumentsSum = 0;
  let externalSourcesTotal = 0;
  let externalSourcesOnline = 0;
  let externalSourcesUnavailable = 0;
  let sourcesOnline = 0;
  let sourcesUnsupported = 0;
  let sourcesUnavailable = 0;

  const sourceItems: AllSourcesOverviewSourceItem[] = [];
  const series: AllSourcesGrowthSeriesItem[] = [];

  for (const { source, outcome } of outcomes) {
    const isBoard = source.inProcess === true;
    const safeName = safeOverviewSourceName(source.name);
    if (!isBoard) externalSourcesTotal += 1;

    if (!outcome.ok) {
      sourcesUnavailable += 1;
      if (!isBoard) externalSourcesUnavailable += 1;
      const errorCode =
        outcome.kind === 'refused'
          ? 'SOURCE_REFUSED'
          : outcome.kind === 'protocol_error'
            ? 'SOURCE_PROTOCOL_ERROR'
            : 'SOURCE_UNAVAILABLE';
      sourceItems.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: isBoard,
        status: 'unavailable',
        errorCode,
        errorMessage: outcome.message,
        summaryCount: null,
        notesCount: null,
        documentsCount: null,
        indexedShare: null,
        latestTotal: null,
        windowAddedTotal: null,
      });
      series.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: isBoard,
        status: 'unavailable',
        available: false,
        latestTotal: 0,
        windowAddedTotal: 0,
        buckets: bucketDates.map((bucketDate) => ({ bucketDate, newTotal: 0, cumulativeTotal: 0 })),
      });
      continue;
    }

    const env = outcome.envelope;
    if (env.supported !== true) {
      sourcesUnsupported += 1;
      sourceItems.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: isBoard,
        status: 'unsupported',
        summaryCount: null,
        notesCount: null,
        documentsCount: null,
        indexedShare: null,
        latestTotal: null,
        windowAddedTotal: null,
      });
      series.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: isBoard,
        status: 'unsupported',
        available: false,
        latestTotal: 0,
        windowAddedTotal: 0,
        buckets: bucketDates.map((bucketDate) => ({ bucketDate, newTotal: 0, cumulativeTotal: 0 })),
      });
      continue;
    }

    if ('board' in env) {
      sourcesOnline += 1;
      const b = env.board;
      boardReports += b.kpis.reports.active;
      boardReportsPinned += b.kpis.reports.pinned;
      if (typeof b.kpis.reports.archived === 'number') {
        boardReportsArchived = (boardReportsArchived ?? 0) + b.kpis.reports.archived;
      }
      boardTasks += b.kpis.tasks.active;
      boardTasksOpen += b.kpis.tasks.todo + b.kpis.tasks.inProgress + b.kpis.tasks.review + b.kpis.tasks.stuck;
      boardTasksCompleted += b.kpis.tasks.completed;
      boardProjects += b.kpis.projects.active;
      if (typeof b.kpis.projects.archived === 'number') {
        boardProjectsArchived = (boardProjectsArchived ?? 0) + b.kpis.projects.archived;
      }
      boardSkills += b.kpis.skills.total;

      const readableIndexed = b.searchCoverage.compartments.reduce(
        (sum, c) => sum + (c.indexedCount ?? 0),
        0,
      );
      const boardSearchable = b.searchCoverage.compartments.reduce(
        (sum, c) => sum + c.readableCount,
        0,
      );
      boardSearchableTotal += boardSearchable;
      boardSearchCoverage = {
        engine: b.searchCoverage.engine,
        extensionInstalled: b.searchCoverage.extensionInstalled,
        readableIndexed,
        ...(typeof b.searchCoverage.overallCoverageRatio !== 'undefined'
          ? { overallCoverageRatio: b.searchCoverage.overallCoverageRatio }
          : {}),
      };

      const aligned = alignSourceGrowthToDates(b.growth, bucketDates);
      const summaryCount = b.kpis.reports.active + b.kpis.tasks.active + b.kpis.projects.active + b.kpis.skills.total;
      sourceItems.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: true,
        status: 'ok',
        summaryCount,
        indexedShare: b.searchCoverage.overallCoverageRatio ?? (b.searchCoverage.extensionInstalled ? 1 : 0),
        searchEngine: b.searchCoverage.engine,
        latestTotal: aligned.latestTotal,
        windowAddedTotal: aligned.windowAddedTotal,
      });
      series.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: true,
        status: 'ok',
        available: aligned.available,
        latestTotal: aligned.latestTotal,
        windowAddedTotal: aligned.windowAddedTotal,
        buckets: aligned.buckets,
      });
      continue;
    }

    if (env.audience === 'estate') {
      const hasBroker = env.broker.reachable === true;
      const hasNative = env.native?.available === true;
      if (!hasBroker && !hasNative) {
        sourcesUnavailable += 1;
        externalSourcesUnavailable += 1;
        sourceItems.push({
          sourceId: source.id,
          sourceName: safeName,
          inProcess: false,
          status: 'unavailable',
          errorCode: 'SOURCE_UNAVAILABLE',
          errorMessage: 'External knowledge source broker and store are currently unavailable',
          summaryCount: null,
          notesCount: null,
          documentsCount: null,
          indexedShare: null,
          latestTotal: null,
          windowAddedTotal: null,
        });
        series.push({
          sourceId: source.id,
          sourceName: safeName,
          inProcess: false,
          status: 'unavailable',
          available: false,
          latestTotal: 0,
          windowAddedTotal: 0,
          buckets: bucketDates.map((bucketDate) => ({ bucketDate, newTotal: 0, cumulativeTotal: 0 })),
        });
        continue;
      }

      sourcesOnline += 1;
      externalSourcesOnline += 1;
      const reachableBroker = env.broker.reachable === true ? env.broker : null;
      const notesCount = hasNative
        ? (env.native?.notes?.total ?? 0)
        : (reachableBroker ? (reachableBroker.vaultNotes?.total ?? 0) : 0);
      const documentsCount = hasNative ? (env.native?.notes?.documents ?? 0) : 0;
      // Board Reports and Tasks the store mirrors (categories `relayhall:*`), from its processing snapshot:
      // searchable through this source too, so they count towards it.
      const processing = 'processing' in env ? env.processing : undefined;
      const mirroredCount = hasNative && processing?.available
        ? processing.inventory.byCategory
          .filter((c) => c.category.startsWith('relayhall:'))
          .reduce((sum, c) => sum + c.items, 0)
        : 0;
      const summaryCount = notesCount + documentsCount + mirroredCount;
      externalNotesSum += notesCount;
      externalDocumentsSum += documentsCount;

      const indexedShare = hasNative && typeof env.native?.vectors?.coverageRatio === 'number'
        ? env.native.vectors.coverageRatio
        : (reachableBroker && reachableBroker.vectors?.livePoints != null && notesCount > 0
          ? Math.min(1, reachableBroker.vectors.livePoints / Math.max(1, reachableBroker.vectors.ledgerNotes ?? notesCount))
          : null);

      const fallbackSeries = !env.native?.growth && reachableBroker
        ? mapBrokerNotesOverTime(reachableBroker.notesOverTime, bucketDates)
        : null;
      const aligned = alignSourceGrowthToDates(env.native?.growth ?? fallbackSeries, bucketDates);

      sourceItems.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: false,
        status: 'ok',
        summaryCount,
        notesCount,
        documentsCount,
        ...(mirroredCount > 0 ? { mirroredCount } : {}),
        indexedShare,
        latestTotal: aligned.available ? aligned.latestTotal : summaryCount,
        windowAddedTotal: aligned.available ? aligned.windowAddedTotal : null,
      });
      series.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: false,
        status: 'ok',
        available: aligned.available,
        latestTotal: aligned.latestTotal,
        windowAddedTotal: aligned.windowAddedTotal,
        buckets: aligned.buckets,
      });
      continue;
    }

    // Own audience external source
    if (env.indexComplete !== true || !env.readable) {
      sourcesUnavailable += 1;
      externalSourcesUnavailable += 1;
      sourceItems.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: false,
        status: 'unavailable',
        errorCode: 'SOURCE_UNAVAILABLE',
        errorMessage: 'Readable content index is not yet complete',
        summaryCount: null,
        notesCount: null,
        documentsCount: null,
        indexedShare: null,
        latestTotal: null,
        windowAddedTotal: null,
      });
      series.push({
        sourceId: source.id,
        sourceName: safeName,
        inProcess: false,
        status: 'unavailable',
        available: false,
        latestTotal: 0,
        windowAddedTotal: 0,
        buckets: bucketDates.map((bucketDate) => ({ bucketDate, newTotal: 0, cumulativeTotal: 0 })),
      });
      continue;
    }

    sourcesOnline += 1;
    externalSourcesOnline += 1;
    const notesCount = env.readable.notes;
    const documentsCount = env.readable.documents;
    const summaryCount = notesCount + documentsCount;
    externalNotesSum += notesCount;
    externalDocumentsSum += documentsCount;
    const aligned = alignSourceGrowthToDates(env.readable.growth, bucketDates);
    sourceItems.push({
      sourceId: source.id,
      sourceName: safeName,
      inProcess: false,
      status: 'ok',
      summaryCount,
      notesCount,
      documentsCount,
      indexedShare: null,
      latestTotal: aligned.available ? aligned.latestTotal : summaryCount,
      windowAddedTotal: aligned.available ? aligned.windowAddedTotal : null,
    });
    series.push({
      sourceId: source.id,
      sourceName: safeName,
      inProcess: false,
      status: 'ok',
      available: aligned.available,
      latestTotal: aligned.latestTotal,
      windowAddedTotal: aligned.windowAddedTotal,
      buckets: aligned.buckets,
    });
  }

  const hasReadableExternal = externalSourcesTotal === 0 || externalSourcesOnline > 0;
  return {
    schemaVersion: CONTENT_STATISTICS_SCHEMA,
    mode: 'all',
    audience: input.audience,
    sources: sourceItems,
    combined: {
      sourcesTotal: orderedSources.length,
      sourcesOnline,
      sourcesUnsupported,
      sourcesUnavailable,
      externalSourcesTotal,
      externalSourcesOnline,
      externalSourcesUnavailable,
      searchableObjects: boardSearchableTotal + externalNotesSum + externalDocumentsSum,
      boardReports,
      boardReportsPinned,
      ...(typeof boardReportsArchived === 'number' ? { boardReportsArchived } : {}),
      boardTasks,
      boardTasksOpen,
      boardTasksCompleted,
      boardProjects,
      ...(typeof boardProjectsArchived === 'number' ? { boardProjectsArchived } : {}),
      boardSkills,
      externalNotes: hasReadableExternal ? externalNotesSum : null,
      externalDocuments: hasReadableExternal ? externalDocumentsSum : null,
      boardSearchCoverage,
    },
    growth: {
      granularity,
      windowDays,
      bucketDates,
      series,
    },
  };
}
