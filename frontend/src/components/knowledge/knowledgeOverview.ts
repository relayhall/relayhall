/**
 * SECOND BRAIN OVERVIEW & DIGESTION STATUS MODEL (KV-S8).
 *
 * Reads `GET /api/knowledge-source-content-statistics/:id` only when the
 * Overview tab is mounted. Never computes an audience itself and never fakes
 * zeros when a broker, index, or digestion pipeline is unavailable.
 */
import { authenticatedFetch } from '../../utils/auth';
import type { KnowledgeSource } from './knowledgeModel';
import type { ProcessingStatus } from './knowledgeProcessing';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export interface DigestionStatusCounts {
  available: boolean;
  digested?: number;
  working?: number;
  reviewPaused?: number;
  failed?: number;
}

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
    byTier: Partial<Record<'shared' | 'public' | 'groups' | 'projects' | 'personal' | 'repositories' | 'other', number | null>>;
  } | null;
  vectors: {
    ledgerNotes: number | null;
    ledgerChunks: number | null;
    livePoints: number | null;
    byTier: Record<string, VectorTierCounts | undefined>;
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

export interface GrowthBucket {
  bucketStart: string;
  bucketDate?: string;
  newNotes: number;
  newDocuments: number;
  newTotal: number;
  cumulativeNotes: number;
  cumulativeDocuments: number;
  cumulativeTotal: number;
}

export interface GrowthFacetItem {
  key: string;
  id?: string;
  label: string;
  displayName?: string;
  count: number;
  windowNewCount?: number;
  kind?: string;
}

export interface GrowthFacets {
  compartments: GrowthFacetItem[];
  noteTypes: GrowthFacetItem[];
  authors: GrowthFacetItem[];
}

export interface KnowledgeGrowthSeries {
  granularity: 'day' | 'week';
  windowDays: 30 | 90 | 365;
  priorBaselineTotal: number;
  buckets: GrowthBucket[];
  facets?: GrowthFacets;
}

export const ALL_OVERVIEW_SOURCE_ID = 'all';

export interface GrowthQueryParams {
  granularity?: 'day' | 'week';
  windowDays?: 30 | 90 | 365;
  compartment?: string;
  noteType?: string;
  project?: string;
  kind?: string;
  author?: string;
}

export interface BoardSearchCoverageCompartment {
  compartment: 'reports' | 'tasks' | 'skills';
  readableCount: number;
  indexedCount: number | null;
  totalActiveCount?: number;
  coverageRatio?: number | null;
}

export interface BoardPublicationStatus {
  enabled: boolean;
  state: 'off' | 'unavailable' | 'active';
  contractTaskId: string;
  designReportId: string;
  lastSuccessfulSyncAt: string | null;
  pendingChanges: number | null;
  exclusionReasons: string[];
  lastError: string | null;
  nextStep: string;
}

export interface BoardOverviewStats {
  available: true;
  kpis: {
    reports: { active: number; archived?: number; pinned: number };
    tasks: {
      active: number;
      todo: number;
      inProgress: number;
      review: number;
      completed: number;
      stuck: number;
    };
    projects: { active: number; archived?: number };
    skills: { total: number };
  };
  searchCoverage: {
    engine: 'pg_trgm';
    extensionInstalled: boolean;
    compartments: BoardSearchCoverageCompartment[];
    indexes?: Array<{ name: string; table: string; valid: boolean }>;
    overallCoverageRatio?: number | null;
  };
  boardPublication?: BoardPublicationStatus;
  growth: KnowledgeGrowthSeries;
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
  /** Board Reports and Tasks this external store mirrors and serves in search. */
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

export interface AllSourcesContentStatisticsData {
  mode: 'all';
  audience: 'estate' | 'own';
  supported: true;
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

export interface NativeEstateStats {
  available: boolean;
  asOf?: string | null;
  notes?: {
    total: number;
    mocs: number;
    documents: number;
    links: number;
    /** null when the source does not report it (RelayBrain stats_version 2, E1126). */
    orphans: number | null;
    byTier: Partial<Record<'shared' | 'public' | 'groups' | 'projects' | 'personal' | 'repositories' | 'other', number>> | null;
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
  graphPredicateVersion?: string;
  connectivityFilterSupported?: boolean;
  growth?: KnowledgeGrowthSeries;
}

export interface OwnReadableStats {
  notes: number;
  mocs: number;
  documents: number;
  wikilinkEdges: number;
  orphans: number;
  compartments?: number;
  /** null when the source reports a note-type breakdown (`byNoteType`) instead of compartment tiers. */
  byTier: Partial<Record<'shared' | 'public' | 'groups' | 'projects' | 'personal' | 'sources' | 'repositories' | 'other', number>> | null;
  byNoteType?: Record<string, number>;
  graphPredicateVersion?: string;
  connectivityFilterSupported?: boolean;
  growth?: KnowledgeGrowthSeries;
}

export type BoardContentStatisticsData = {
  sourceId: string;
  sourceName: string;
  inProcess: true;
  audience: 'estate' | 'own';
  supported: true;
  board: BoardOverviewStats;
};

export type ContentStatisticsData =
  | AllSourcesContentStatisticsData
  | BoardContentStatisticsData
  | {
    sourceId: string;
    sourceName: string;
    audience: 'estate' | 'own';
    supported: false;
  }
  | {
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
    sourceId: string;
    sourceName: string;
    audience: 'own';
    supported: true;
    indexComplete: boolean;
    indexUpdatedAt: string | null;
    readable: OwnReadableStats | null;
    digestion: DigestionStatusCounts;
  };

export type OverviewLoadResult =
  | { ok: true; data: ContentStatisticsData }
  | { ok: false; reason: 'unavailable' | 'refused' | 'not-found' | 'failed'; message: string };

/** Order overview dropdown sources: RelayHall (Board) first, then external sources. */
export function orderOverviewSources(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  return [...sources].sort((a, b) => {
    const aBoard = a.inProcess === true ? 0 : 1;
    const bBoard = b.inProcess === true ? 0 : 1;
    if (aBoard !== bBoard) return aBoard - bBoard;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Resolve the selected Overview target (`'all'` by default, or exact source UUID).
 */
export function resolveOverviewSelection(
  sources: readonly KnowledgeSource[],
  requestedId?: string,
): string | null {
  if (!sources.length) return null;
  if (!requestedId || requestedId === ALL_OVERVIEW_SOURCE_ID) return ALL_OVERVIEW_SOURCE_ID;
  const exact = sources.find((s) => s.id.toLowerCase() === requestedId.toLowerCase());
  return exact ? exact.id : ALL_OVERVIEW_SOURCE_ID;
}

/**
 * Pick a concrete source when matching against explicit id, RelayBrain, or first source.
 * Kept for helper compatibility; default Overview landing uses `resolveOverviewSelection` (`'all'`).
 */
export function selectPreferredOverviewSource(
  sources: readonly KnowledgeSource[],
  requestedId?: string,
): KnowledgeSource | null {
  if (!sources.length) return null;
  if (requestedId && requestedId !== ALL_OVERVIEW_SOURCE_ID) {
    const exact = sources.find((s) => s.id.toLowerCase() === requestedId.toLowerCase());
    if (exact) return exact;
  }
  const relaybrain = sources.find(
    (s) => s.slug === 'relaybrain'
      || s.name.toLowerCase().includes('relaybrain'),
  );
  if (relaybrain) return relaybrain;
  const external = sources.find((s) => s.inProcess !== true);
  return external ?? sources[0];
}

export async function loadContentStatistics(
  sourceId: string,
  growthQuery?: GrowthQueryParams,
): Promise<OverviewLoadResult> {
  let response: Response;
  try {
    const params = new URLSearchParams();
    if (growthQuery?.granularity) params.set('granularity', growthQuery.granularity);
    if (growthQuery?.windowDays) params.set('windowDays', String(growthQuery.windowDays));
    if (growthQuery?.compartment) params.set('compartment', growthQuery.compartment);
    if (growthQuery?.noteType) params.set('noteType', growthQuery.noteType);
    if (growthQuery?.project) params.set('project', growthQuery.project);
    if (growthQuery?.kind) params.set('kind', growthQuery.kind);
    if (growthQuery?.author) params.set('author', growthQuery.author);
    const qs = params.toString();
    const target = sourceId === ALL_OVERVIEW_SOURCE_ID ? ALL_OVERVIEW_SOURCE_ID : encodeURIComponent(sourceId);
    const url = `${API}/knowledge-source-content-statistics/${target}${qs ? `?${qs}` : ''}`;
    response = await authenticatedFetch(url);
  } catch {
    return { ok: false, reason: 'unavailable', message: 'Unable to reach the server to load Second Brain overview.' };
  }

  let body: Record<string, unknown> | null = null;
  try {
    const parsed = await response.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = null;
  }

  if (response.status === 404) {
    return { ok: false, reason: 'not-found', message: 'This knowledge source is not available to you.' };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: 'refused', message: 'Second Brain overview statistics are not available for this credential.' };
  }
  if (response.status === 502 || response.status === 503 || response.status === 504) {
    return {
      ok: false,
      reason: 'unavailable',
      message: typeof body?.message === 'string' && body.message
        ? body.message
        : 'The knowledge source is currently unavailable.',
    };
  }
  if (!response.ok || !body) {
    return { ok: false, reason: 'failed', message: 'Failed to load Second Brain overview statistics.' };
  }

  const audience = body.audience === 'estate' ? 'estate' : 'own';

  if (body.mode === 'all') {
    const rawGrowth = (body.growth ?? {}) as AllSourcesContentStatisticsData['growth'];
    const rawCombined = (body.combined ?? {}) as AllSourcesContentStatisticsData['combined'];
    const rawSources = Array.isArray(body.sources) ? (body.sources as AllSourcesOverviewSourceItem[]) : [];
    const series = Array.isArray(rawGrowth.series) ? rawGrowth.series : [];
    const bucketDates = Array.isArray(rawGrowth.bucketDates) ? rawGrowth.bucketDates : [];
    return {
      ok: true,
      data: {
        mode: 'all',
        audience,
        supported: true,
        sources: rawSources,
        combined: rawCombined,
        growth: {
          granularity: rawGrowth.granularity === 'day' ? 'day' : 'week',
          windowDays: rawGrowth.windowDays === 30 || rawGrowth.windowDays === 365 ? rawGrowth.windowDays : 90,
          bucketDates,
          series,
        },
      },
    };
  }

  const resolvedId = typeof body.sourceId === 'string' ? body.sourceId : sourceId;
  const resolvedName = typeof body.sourceName === 'string' ? body.sourceName : sourceId;

  if (body.supported !== true) {
    return {
      ok: true,
      data: { sourceId: resolvedId, sourceName: resolvedName, audience, supported: false },
    };
  }

  if (body.inProcess === true && body.board && typeof body.board === 'object') {
    const rawBoard = body.board as BoardOverviewStats;
    const normalizedGrowth = rawBoard.growth
      ? normalizeGrowthSeries(rawBoard.growth)
      : rawBoard.growth;
    return {
      ok: true,
      data: {
        sourceId: resolvedId,
        sourceName: resolvedName,
        inProcess: true,
        audience,
        supported: true,
        board: {
          ...rawBoard,
          growth: normalizedGrowth,
        },
      },
    };
  }

  if (audience === 'estate') {
    const broker = (body.broker ?? { reachable: false, asOf: null }) as EstateBrokerStats;
    const digestion = (body.digestion ?? { available: false }) as DigestionStatusCounts;
    const rawNative = body.native && typeof body.native === 'object'
      ? (body.native as NativeEstateStats)
      : undefined;
    const native = rawNative && rawNative.growth
      ? { ...rawNative, growth: normalizeGrowthSeries(rawNative.growth) }
      : rawNative;
    const processing = body.processing && typeof body.processing === 'object'
      ? (body.processing as ProcessingStatus)
      : undefined;
    return {
      ok: true,
      data: {
        sourceId: resolvedId,
        sourceName: resolvedName,
        audience: 'estate',
        supported: true,
        broker,
        ...(native ? { native } : {}),
        digestion,
        ...(processing ? { processing } : {}),
      },
    };
  }

  const indexComplete = body.indexComplete === true;
  const indexUpdatedAt = typeof body.indexUpdatedAt === 'string' ? body.indexUpdatedAt : null;
  const rawReadable = indexComplete && body.readable && typeof body.readable === 'object'
    ? (body.readable as OwnReadableStats)
    : null;
  const readable = rawReadable && rawReadable.growth
    ? { ...rawReadable, growth: normalizeGrowthSeries(rawReadable.growth) }
    : rawReadable;
  const digestion = (body.digestion ?? { available: false }) as DigestionStatusCounts;

  return {
    ok: true,
    data: {
      sourceId: resolvedId,
      sourceName: resolvedName,
      audience: 'own',
      supported: true,
      indexComplete,
      indexUpdatedAt,
      readable,
      digestion,
    },
  };
}

/** Normalize RelayBrain v3 wire fields (`bucketDate`, `id`, `displayName`) alongside FE test aliases (`bucketStart`, `key`, `label`). */
export function normalizeGrowthSeries(raw: KnowledgeGrowthSeries): KnowledgeGrowthSeries {
  const buckets = Array.isArray(raw.buckets)
    ? raw.buckets.map((b) => ({
        ...b,
        bucketStart: String(b.bucketStart ?? b.bucketDate ?? ''),
      }))
    : [];
  const facets: GrowthFacets = {
    compartments: Array.isArray(raw.facets?.compartments)
      ? raw.facets.compartments.map((c) => ({
          ...c,
          key: String(c.key ?? c.id ?? ''),
          label: String(c.label ?? ''),
        }))
      : [],
    noteTypes: Array.isArray(raw.facets?.noteTypes)
      ? raw.facets.noteTypes.map((nt) => ({
          ...nt,
          key: String(nt.key ?? ''),
          label: String(nt.label ?? nt.key ?? ''),
        }))
      : [],
    authors: Array.isArray(raw.facets?.authors)
      ? raw.facets.authors.map((a) => ({
          ...a,
          key: String(a.key ?? ''),
          label: String(a.label ?? a.displayName ?? ''),
        }))
      : [],
  };
  return { ...raw, buckets, facets };
}

export function formatCount(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en-US').format(Math.round(value));
}

export function formatDecimal(value: number | null | undefined, digits = 3): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return i === 0 ? `${Math.round(n)} ${units[i]}` : `${n.toFixed(1)} ${units[i]}`;
}

export function formatBytesParts(bytes: number | null | undefined): { value: string; unit?: string } {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return { value: '—' };
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return {
    value: i === 0 ? String(Math.round(n)) : n.toFixed(1),
    unit: units[i],
  };
}

export interface DetectedImportEvent {
  index: number;
  bucketStart: string;
  added: number;
}

/**
 * Flags bulk-import cliffs so growth charts annotate non-organic jumps honestly
 * instead of implying thousands of notes were authored on a single day.
 */
export function detectImportEvents(
  buckets: readonly GrowthBucket[],
  priorBaselineTotal: number,
): DetectedImportEvent[] {
  if (buckets.length < 2) return [];
  const positiveOthers = (skipIdx: number) =>
    buckets
      .filter((b, i) => i !== skipIdx && b.newTotal > 0)
      .map((b) => b.newTotal)
      .sort((a, b) => a - b);

  const totalEnd = Math.max(
    priorBaselineTotal + buckets.reduce((sum, b) => sum + Math.max(0, b.newTotal), 0),
    buckets[buckets.length - 1]?.cumulativeTotal ?? 0,
  );
  if (totalEnd <= 0) return [];

  const events: DetectedImportEvent[] = [];
  for (let i = 0; i < buckets.length; i++) {
    const added = Math.max(0, buckets[i].newTotal);
    if (added < 200) continue;
    const others = positiveOthers(i);
    const medianOther = others.length > 0 ? others[Math.floor(others.length / 2)] : 0;
    const shareOfTotal = added / totalEnd;
    if (shareOfTotal >= 0.35 || (medianOther > 0 && added >= medianOther * 8 && shareOfTotal >= 0.15)) {
      events.push({ index: i, bucketStart: buckets[i].bucketStart, added });
    }
  }
  return events;
}

export interface UnlinkedReasonBreakdown {
  standalone?: number;
  unresolvedReferences?: number;
  unavailableTargets?: number;
  unlinkedImports?: number;
}

export interface UnlinkedItemEntry {
  handle: string;
  title: string;
  category: string;
  compartmentId?: string;
  compartmentLabel: string;
  recordKind: 'note' | 'document';
  noteType?: string;
  createdAt?: string;
  snippet?: string;
}

export type UnlinkedItemsOutcome =
  | {
    ok: true;
    notes: UnlinkedItemEntry[];
    truncated: boolean;
    after?: string;
    totalCount?: number;
    notesCount?: number;
    documentsCount?: number;
    graphPredicateVersion?: string;
    reasonBreakdown?: UnlinkedReasonBreakdown;
    partial: boolean;
    partialReasons: string[];
  }
  | {
    ok: false;
    code: 'not_supported' | 'not_available_yet' | 'cursor_limit' | 'refused' | 'unavailable' | 'failed';
    message: string;
  };

export async function loadUnlinkedItems(params: {
  sourceId: string;
  compartment?: string;
  type?: string;
  order?: 'title' | 'path';
  after?: string;
}): Promise<UnlinkedItemsOutcome> {
  try {
    const qs = new URLSearchParams({
      sourceId: params.sourceId,
      connectivity: 'unlinked',
      order: params.order ?? 'title',
    });
    if (params.compartment) qs.set('compartment', params.compartment);
    if (params.type) qs.set('type', params.type);
    if (params.after) qs.set('after', params.after);

    const response = await authenticatedFetch(`${API}/knowledge-notes?${qs.toString()}`);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }

    const refusalCode = typeof body?.code === 'string'
      ? body.code
      : typeof body?.refused === 'string'
        ? body.refused
        : '';

    if (!response.ok || !body || body.ok === false || body.status === 'refused') {
      if (refusalCode === 'not_supported') {
        return {
          ok: false,
          code: 'not_supported',
          message: 'Server-filtered unlinked listing (connectivity=unlinked) is not declared by this source version yet. Your reader-scoped unlinked count still reflects the graph predicate.',
        };
      }
      if (refusalCode === 'not_available_yet') {
        return {
          ok: false,
          code: 'not_available_yet',
          message: 'The link index for this knowledge source is still updating.',
        };
      }
      if (refusalCode === 'cursor_limit') {
        return {
          ok: false,
          code: 'cursor_limit',
          message: 'Reached the pagination cap for this walk. Narrow by project or type to inspect further items.',
        };
      }
      if (refusalCode === 'source_unavailable' || refusalCode === 'source_timed_out' || response.status === 503 || response.status === 504) {
        return {
          ok: false,
          code: 'unavailable',
          message: 'This knowledge source is currently unavailable.',
        };
      }
      if (refusalCode === 'refused' || refusalCode === 'not_authorized' || response.status === 403) {
        return {
          ok: false,
          code: 'refused',
          message: 'You are not authorized to list unlinked items from this source.',
        };
      }
      return { ok: false, code: 'failed', message: 'Could not load unlinked items for this knowledge source.' };
    }

    const rawNotes = Array.isArray(body.notes) ? body.notes : [];
    const notes: UnlinkedItemEntry[] = rawNotes
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const comp = item.compartment && typeof item.compartment === 'object'
          ? (item.compartment as Record<string, unknown>)
          : null;
        const compartmentId = typeof comp?.id === 'string' ? comp.id : undefined;
        const compartmentLabel = typeof comp?.label === 'string'
          ? comp.label
          : typeof comp?.name === 'string'
            ? comp.name
            : typeof comp?.kind === 'string'
              ? comp.kind
              : 'workspace';
        const category = String(item.category ?? 'note');
        const noteType = typeof item.noteType === 'string' ? item.noteType : undefined;
        const recordKind: 'note' | 'document' = item.recordKind === 'document'
          || category.startsWith('relaybrain:document')
          || noteType === 'document'
          ? 'document'
          : 'note';
        return {
          handle: String(item.handle ?? ''),
          title: String(item.title ?? 'Untitled item'),
          category,
          ...(compartmentId ? { compartmentId } : {}),
          compartmentLabel,
          recordKind,
          ...(noteType ? { noteType } : {}),
          ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
          ...(typeof item.snippet === 'string' && item.snippet ? { snippet: item.snippet } : {}),
        };
      })
      .filter((n) => n.handle.length > 0);

    const retrieval = body.retrieval && typeof body.retrieval === 'object'
      ? (body.retrieval as Record<string, unknown>)
      : null;
    const partial = retrieval?.status === 'partial';
    const partialReasons = Array.isArray(retrieval?.reasons)
      ? retrieval.reasons.filter((r): r is string => typeof r === 'string')
      : [];

    const reasonBreakdown = body.reasonBreakdown && typeof body.reasonBreakdown === 'object' && !Array.isArray(body.reasonBreakdown)
      ? (body.reasonBreakdown as UnlinkedReasonBreakdown)
      : undefined;

    return {
      ok: true,
      notes,
      truncated: body.truncated === true,
      ...(typeof body.after === 'string' && body.after ? { after: body.after } : {}),
      ...(typeof body.totalCount === 'number' ? { totalCount: body.totalCount } : {}),
      ...(typeof body.notesCount === 'number' ? { notesCount: body.notesCount } : {}),
      ...(typeof body.documentsCount === 'number' ? { documentsCount: body.documentsCount } : {}),
      ...(typeof body.graphPredicateVersion === 'string' ? { graphPredicateVersion: body.graphPredicateVersion } : {}),
      ...(reasonBreakdown ? { reasonBreakdown } : {}),
      partial,
      partialReasons,
    };
  } catch {
    return { ok: false, code: 'unavailable', message: 'Unable to reach the server to load unlinked items.' };
  }
}

export async function loadOwnContentStatistics(
  sourceId: string,
): Promise<{ ok: true; readable: OwnReadableStats | null; indexComplete: boolean } | { ok: false }> {
  try {
    const response = await authenticatedFetch(
      `${API}/knowledge-source-content-statistics/${encodeURIComponent(sourceId)}?audience=own`,
    );
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as Record<string, unknown> | null;
    if (!body || body.supported !== true || body.audience !== 'own') return { ok: false };
    const indexComplete = body.indexComplete === true;
    const rawReadable = indexComplete && body.readable && typeof body.readable === 'object'
      ? (body.readable as OwnReadableStats)
      : null;
    const readable = rawReadable && rawReadable.growth
      ? { ...rawReadable, growth: normalizeGrowthSeries(rawReadable.growth) }
      : rawReadable;
    return { ok: true, readable, indexComplete };
  } catch {
    return { ok: false };
  }
}

export function formatAgeSeconds(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400 * 2) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function formatChartDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const month = SHORT_MONTHS[monthIdx] ?? m[2];
  return `${day} ${month}`;
}

export interface OverviewBarRow {
  key: string;
  label: string;
  count: number;
  kind: 'source' | 'tier' | 'personal';
}

const KNOWN_SOURCE_ORDER = ['board', 'relayhall', 'nim-archive', 'content-engine', 'documents'] as const;
const KNOWN_TIER_ORDER: Array<{ key: 'shared' | 'public' | 'groups' | 'projects' | 'repositories' | 'other' | 'personal'; label: string; kind: 'tier' | 'personal' }> = [
  { key: 'shared', label: 'shared', kind: 'tier' },
  { key: 'public', label: 'public', kind: 'tier' },
  { key: 'groups', label: 'groups', kind: 'tier' },
  { key: 'projects', label: 'projects', kind: 'tier' },
  { key: 'repositories', label: 'repositories', kind: 'tier' },
  { key: 'other', label: 'other', kind: 'tier' },
  { key: 'personal', label: 'personal (all users)', kind: 'personal' },
];

export function buildSourceAndTierBars(
  vaultNotes: EstateBrokerReachableStats['vaultNotes'],
): OverviewBarRow[] {
  if (!vaultNotes) return [];
  const rows: OverviewBarRow[] = [];
  const seen = new Set<string>();

  for (const key of KNOWN_SOURCE_ORDER) {
    if (typeof vaultNotes.bySource[key] === 'number') {
      rows.push({ key: `src:${key}`, label: key, count: vaultNotes.bySource[key], kind: 'source' });
      seen.add(key);
    }
  }
  for (const [key, value] of Object.entries(vaultNotes.bySource)) {
    if (!seen.has(key) && typeof value === 'number') {
      rows.push({ key: `src:${key}`, label: key, count: value, kind: 'source' });
    }
  }
  for (const tier of KNOWN_TIER_ORDER) {
    const val = vaultNotes.byTier[tier.key];
    if (typeof val === 'number') {
      rows.push({ key: `tier:${tier.key}`, label: tier.label, count: val, kind: tier.kind });
    }
  }
  return rows;
}

export interface VectorCollectionRow {
  key: string;
  label: string;
  notes: number | null;
  chunks: number | null;
  livePoints: number | null;
}

const VECTOR_ORDER: Array<{ key: string; label: string }> = [
  { key: 'kf_shared', label: 'kf_shared' },
  { key: 'kf_public', label: 'kf_public' },
  { key: 'kf_groups', label: 'kf_groups' },
  { key: 'kf_projects', label: 'kf_projects' },
  { key: 'kf_sources', label: 'kf_sources' },
  { key: 'users_total', label: 'personal (all users)' },
];

export function buildVectorCollectionRows(
  vectors: EstateBrokerReachableStats['vectors'],
): VectorCollectionRow[] {
  if (!vectors?.byTier) return [];
  const rows: VectorCollectionRow[] = [];
  for (const entry of VECTOR_ORDER) {
    const data = vectors.byTier[entry.key];
    if (!data) continue;
    rows.push({
      key: entry.key,
      label: entry.label,
      notes: data.notes,
      chunks: data.chunks,
      livePoints: data.livePoints,
    });
  }
  return rows;
}

/**
 * Own-audience bars: compartment tiers when reported, otherwise the source's
 * note-type breakdown (RelayBrain native stats_version 2, E1126).
 */
export function buildOwnTierBars(readable: OwnReadableStats): OverviewBarRow[] {
  const t = readable.byTier;
  if (t) {
    const candidates: Array<{ key: keyof typeof t; label: string; kind: OverviewBarRow['kind'] }> = [
      { key: 'shared', label: 'shared', kind: 'tier' },
      { key: 'public', label: 'public', kind: 'tier' },
      { key: 'groups', label: 'groups', kind: 'tier' },
      { key: 'projects', label: 'projects', kind: 'tier' },
      { key: 'repositories', label: 'repositories', kind: 'tier' },
      { key: 'sources', label: 'sources', kind: 'source' },
      { key: 'other', label: 'other', kind: 'tier' },
      { key: 'personal', label: 'personal (yours)', kind: 'personal' },
    ];
    return candidates
      .filter((c) => typeof t[c.key] === 'number' && Number.isFinite(t[c.key]))
      .map((c) => ({ key: c.key, label: c.label, count: t[c.key] as number, kind: c.kind }));
  }
  return buildNoteTypeBars(readable.byNoteType);
}

export function buildNoteTypeBars(
  byNoteType: Record<string, number> | null | undefined,
): OverviewBarRow[] {
  if (!byNoteType) return [];
  return Object.entries(byNoteType)
    .filter(([, count]) => typeof count === 'number' && Number.isFinite(count))
    .sort(([, a], [, b]) => b - a)
    .map(([key, count]) => ({
      key: `type:${key}`,
      label: key,
      count,
      kind: key === 'document' ? 'source' : key === 'moc' ? 'personal' : 'tier',
    }));
}

export function formatPercent(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  const pct = ratio <= 1 && ratio >= 0 ? ratio * 100 : ratio;
  return `${Number(pct.toFixed(1))}%`;
}

export function buildNativeTierBars(
  notes: NativeEstateStats['notes'],
): OverviewBarRow[] {
  if (!notes || !notes.byTier) return [];
  const rows: OverviewBarRow[] = [];
  for (const tier of KNOWN_TIER_ORDER) {
    const val = notes.byTier[tier.key];
    if (typeof val === 'number') {
      rows.push({ key: `tier:${tier.key}`, label: tier.label, count: val, kind: tier.kind });
    }
  }
  return rows;
}
