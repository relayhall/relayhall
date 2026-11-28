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
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { evaluateKnowledgeArms, isBoardSource, type KnowledgeSourceArmRow } from './KnowledgeArmEvaluator';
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

export const ESTATE_TIER_KEYS = ['shared', 'public', 'groups', 'projects', 'personal'] as const;
export type EstateTierKey = typeof ESTATE_TIER_KEYS[number];

export const OWN_TIER_KEYS = ['shared', 'public', 'groups', 'projects', 'personal', 'sources'] as const;
export type OwnTierKey = typeof OWN_TIER_KEYS[number];

export type ContentStatisticsAudienceKind = 'estate' | 'own';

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
    byTier: Record<EstateTierKey, number | null>;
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

export interface OwnReadableStats {
  notes: number;
  mocs: number;
  documents: number;
  wikilinkEdges: number;
  orphans: number;
  byTier: Record<OwnTierKey, number>;
}

export type KnowledgeContentStatisticsEnvelope =
  | {
    schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
    sourceId: string;
    sourceName: string;
    audience: ContentStatisticsAudienceKind;
    supported: false;
  }
  | {
    schemaVersion: typeof CONTENT_STATISTICS_SCHEMA;
    sourceId: string;
    sourceName: string;
    audience: 'estate';
    supported: true;
    broker: EstateBrokerStats;
    digestion: DigestionStatusCounts;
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

const SLUG_RE = /^[a-z0-9_-]{1,64}$/i;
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
  if (!isPlainObject(raw.byTier) || !onlyAllowedKeys(raw.byTier, ESTATE_TIER_KEYS)) return INVALID;
  const byTier = {} as Record<EstateTierKey, number | null>;
  for (const tier of ESTATE_TIER_KEYS) {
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

export function validateEstateStatsResponse(
  raw: unknown,
): { audience: 'estate'; broker: EstateBrokerStats; digestion: DigestionStatusCounts } | null {
  if (!isPlainObject(raw)) return null;
  if (raw.protocol_version !== 2 || raw.audience !== 'estate') return null;
  if (!onlyAllowedKeys(raw, ['protocol_version', 'audience', 'broker', 'digestion'])) return null;
  if (hasUnsafeStatsText(raw)) return null;

  const digestion = raw.digestion === undefined ? { available: false } : validateDigestion(raw.digestion);
  if (digestion === INVALID) return null;

  const brokerRaw = raw.broker;
  if (!isPlainObject(brokerRaw) || typeof brokerRaw.reachable !== 'boolean') return null;

  if (!brokerRaw.reachable) {
    if (!onlyAllowedKeys(brokerRaw, ['reachable', 'asOf'])) return null;
    const asOf = optNullableStr(brokerRaw.asOf, 64);
    if (asOf === INVALID) return null;
    return { audience: 'estate', broker: { reachable: false, asOf }, digestion };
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
    digestion,
  };
}

export function validateOwnStatsResponse(
  raw: unknown,
): { audience: 'own'; indexComplete: boolean; indexUpdatedAt: string | null; readable: OwnReadableStats | null; digestion: DigestionStatusCounts } | null {
  if (!isPlainObject(raw)) return null;
  if (raw.protocol_version !== 2 || raw.audience !== 'own') return null;
  if (!onlyAllowedKeys(raw, ['protocol_version', 'audience', 'indexComplete', 'indexUpdatedAt', 'readable', 'digestion'])) return null;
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
  if (!isPlainObject(r) || !onlyAllowedKeys(r, ['notes', 'mocs', 'documents', 'wikilinkEdges', 'orphans', 'byTier'])) return null;
  const notes = reqNonNegInt(r.notes);
  const mocs = reqNonNegInt(r.mocs);
  const documents = reqNonNegInt(r.documents);
  const wikilinkEdges = reqNonNegInt(r.wikilinkEdges);
  const orphans = reqNonNegInt(r.orphans);
  if (notes === INVALID || mocs === INVALID || documents === INVALID || wikilinkEdges === INVALID || orphans === INVALID) return null;
  if (!isPlainObject(r.byTier) || !onlyAllowedKeys(r.byTier, OWN_TIER_KEYS)) return null;
  const byTier = {} as Record<OwnTierKey, number>;
  for (const tier of OWN_TIER_KEYS) {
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

export async function readKnowledgeContentStatistics(
  req: AuthRequest,
  input: { sourceId: string; audience: ContentStatisticsAudienceKind },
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
    const assertion = await signKnowledgeAssertion({
      armEvaluation: arms,
      issuer: options.issuer,
      callerGroupIds: options.callerGroupIds ?? [],
    });
    requestBody = {
      protocol_version: 2,
      audience: 'own',
      assertion,
      filter: normalizeKnowledgeFilter(['docs']),
    };
  } else {
    requestBody = {
      protocol_version: 2,
      audience: 'estate',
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
  const dialed = await dialKnowledgeSource({
    url,
    method: 'POST',
    body: JSON.stringify(requestBody),
    headers: { 'content-type': 'application/json', ...(channel.headers ?? {}) },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: DIAL_TIMEOUT_MS,
    ...(options.trustAnchors !== undefined ? { trustAnchors: options.trustAnchors } : {}),
    trust: dialTrustFor(row),
  });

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
    const validated = validateEstateStatsResponse(parsed);
    if (!validated) {
      return { ok: false, kind: 'protocol_error', message: 'Knowledge source returned an invalid content statistics response' };
    }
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
