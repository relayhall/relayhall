/**
 * SECOND BRAIN OVERVIEW & DIGESTION STATUS MODEL (KV-S8).
 *
 * Reads `GET /api/knowledge-source-content-statistics/:id` only when the
 * Overview tab is mounted. Never computes an audience itself and never fakes
 * zeros when a broker, index, or digestion pipeline is unavailable.
 */
import { authenticatedFetch } from '../../utils/auth';
import type { KnowledgeSource } from './knowledgeModel';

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
    byTier: Record<'shared' | 'public' | 'groups' | 'projects' | 'personal', number | null>;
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

export interface OwnReadableStats {
  notes: number;
  mocs: number;
  documents: number;
  wikilinkEdges: number;
  orphans: number;
  byTier: Record<'shared' | 'public' | 'groups' | 'projects' | 'personal' | 'sources', number>;
}

export type ContentStatisticsData =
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
    digestion: DigestionStatusCounts;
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

/**
 * Pick the source to show on the Overview tab: requested id if valid, otherwise
 * preferring RelayBrain PROD (`slug === 'relaybrain'` or matching name), then
 * the first external source, then `sources[0]`.
 */
export function selectPreferredOverviewSource(
  sources: readonly KnowledgeSource[],
  requestedId?: string,
): KnowledgeSource | null {
  if (!sources.length) return null;
  if (requestedId) {
    const exact = sources.find((s) => s.id.toLowerCase() === requestedId.toLowerCase());
    if (exact) return exact;
  }
  const prod = sources.find(
    (s) => s.slug === 'relaybrain'
      || s.name.toLowerCase().includes('relaybrain prod')
      || s.name.toLowerCase().includes('relaybrain'),
  );
  if (prod) return prod;
  const external = sources.find((s) => s.inProcess !== true);
  return external ?? sources[0];
}

export async function loadContentStatistics(sourceId: string): Promise<OverviewLoadResult> {
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-source-content-statistics/${encodeURIComponent(sourceId)}`);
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

  const resolvedId = typeof body.sourceId === 'string' ? body.sourceId : sourceId;
  const resolvedName = typeof body.sourceName === 'string' ? body.sourceName : sourceId;
  const audience = body.audience === 'estate' ? 'estate' : 'own';

  if (body.supported !== true) {
    return {
      ok: true,
      data: { sourceId: resolvedId, sourceName: resolvedName, audience, supported: false },
    };
  }

  if (audience === 'estate') {
    const broker = (body.broker ?? { reachable: false, asOf: null }) as EstateBrokerStats;
    const digestion = (body.digestion ?? { available: false }) as DigestionStatusCounts;
    return {
      ok: true,
      data: {
        sourceId: resolvedId,
        sourceName: resolvedName,
        audience: 'estate',
        supported: true,
        broker,
        digestion,
      },
    };
  }

  const indexComplete = body.indexComplete === true;
  const indexUpdatedAt = typeof body.indexUpdatedAt === 'string' ? body.indexUpdatedAt : null;
  const readable = indexComplete && body.readable && typeof body.readable === 'object'
    ? (body.readable as OwnReadableStats)
    : null;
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
const KNOWN_TIER_ORDER: Array<{ key: 'shared' | 'public' | 'groups' | 'projects' | 'personal'; label: string; kind: 'tier' | 'personal' }> = [
  { key: 'shared', label: 'shared', kind: 'tier' },
  { key: 'public', label: 'public', kind: 'tier' },
  { key: 'groups', label: 'groups', kind: 'tier' },
  { key: 'projects', label: 'projects', kind: 'tier' },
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
