/**
 * WorkStatsService — Stats & Analytics v2, slice S4 (card 529a9c61, owner
 * request E1415, design v0.2 §§2.3, 3, 4, 5, 5.2, 7 and 7.1):
 *
 *   - `GET /stats/work`: W1-W12 work metrics over time (frozen + backfilled
 *     days from `work_metric_daily`, unwritten days from `WORK_COUNT_SQL`,
 *     MCP gaps as null), `by=metric|account|group|connector|project`, top-8 +
 *     `other` folding, strict row bound, 503 `WORK_ROLLUPS_NOT_READY` on ranges
 *     >= 30d until the first freeze or backfill.
 *   - `GET /stats/compare`: 2-6 subjects (`account:<uuid>` or `group:<uuid>`)
 *     side by side with AI usage + W1-W12 + Group overlap flag; estate only
 *     (own tier gets the identical 404 `STATS_SUBJECT_NOT_FOUND` with zero
 *     store reads).
 *
 * Group-owner tier (S7) remains fenced off (`StatsReadScope` has estate and
 * own Account only). Unattributed work rows (`account_id IS NULL`) appear to
 * estate readers only (D8).
 */
import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { pool as mainPool, telemetryReadPool } from '../db/connection';
import { pollCacheGroupGeneration } from '../middleware/pollCache';
import { isValidTaskId } from '../utils/taskIds';
import { DOCUMENT_PROPOSAL_CREATE_MARKER } from './KnowledgeWriteAuditService';
import {
  NO_STATS_FILTERS,
  parseStatsFilters,
  readableAccountPredicate,
  resolveStatsFilters,
  statsAudienceKey,
  statsRefusal,
  SUBJECT_NOT_FOUND,
  type StatsFilterRequest,
  type StatsFilters,
  type StatsReadScope,
  type StatsRefusal,
  type StatsSubjectStore,
} from './StatsAudience';
import {
  TELEMETRY_SERIES_RANGES,
  TelemetryInvalidSeriesParameterError,
  TelemetryRollupsNotReadyError,
  telemetryProjectionService,
  type TelemetrySeriesRange,
} from './TelemetryProjectionService';
import {
  addDays,
  dayRange,
  WORK_COUNT_SQL,
  WORK_METRICS,
  type WorkDayOrigin,
  type WorkMetric,
  type WorkMetricState,
} from './WorkMetricRollupService';

const defaultPool: Pool = telemetryReadPool ?? mainPool;

export const WORK_STATS_RANGES = TELEMETRY_SERIES_RANGES;
export type WorkStatsRange = TelemetrySeriesRange;

export const WORK_STATS_BY = ['metric', 'account', 'group', 'connector', 'project'] as const;
export type WorkStatsBy = (typeof WORK_STATS_BY)[number];
export const WORK_STATS_ESTATE_BY: readonly WorkStatsBy[] = ['account', 'group'];
export const WORK_ROLLUP_REQUIRED_RANGES: readonly WorkStatsRange[] = ['30d', '90d', '365d', 'all'];
export const WORK_COMPARE_MIN_SUBJECTS = 2;
export const WORK_COMPARE_MAX_SUBJECTS = 6;
export const WORK_ROLLUPS_NOT_READY = 'WORK_ROLLUPS_NOT_READY';

const ACTION_FILTER_RE = /^relayhall_[a-z][a-z0-9_]{0,95}$/;
const COMPARE_SUBJECT_RE = /^(account|group):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
const SERIES_MAX_DAYS = 3_650;
const CACHE_MAX_ENTRIES = 256;

const W1_TO_W9_METRICS: readonly WorkMetric[] = [
  'task_created',
  'task_completed',
  'report_created',
  'report_handover',
  'comment',
  'handover_finish',
  'mcp_action',
  'mcp_action_error',
  'knowledge_note',
  'knowledge_document',
];

const METRIC_LABELS: Readonly<Record<WorkMetric, string>> = {
  task_created: 'Tasks created',
  task_completed: 'Task completions',
  report_created: 'Reports created',
  report_handover: 'Reports with handover',
  comment: 'Comments',
  handover_finish: 'Handovers',
  mcp_action: 'MCP actions',
  mcp_action_error: 'MCP action errors',
  knowledge_note: 'Knowledge notes',
  knowledge_document: 'Knowledge documents',
  knowledge_search: 'Knowledge searches',
};

export class WorkInvalidParameterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkInvalidParameterError';
  }
}

export class WorkRollupsNotReadyError extends Error {
  constructor(
    readonly recordedFrom: string | null,
    readonly frozenThrough: string | null,
    readonly backfilledThrough: string | null,
  ) {
    super('Work metric rollups are not ready for ranges of 30 days or longer');
    this.name = 'WorkRollupsNotReadyError';
  }
}

export class WorkStatsRowBoundExceededError extends Error {
  constructor(readonly range: WorkStatsRange, readonly by: WorkStatsBy, readonly bound: number) {
    super(`Work stats exceeded its server-side row bound (${bound}) for ${range} by ${by}`);
    this.name = 'WorkStatsRowBoundExceededError';
  }
}

export interface WorkStatsFilterRequest extends StatsFilterRequest {
  readonly projectId: string | null;
  readonly action: string | null;
}

export interface WorkStatsFilters extends StatsFilters {
  readonly projectId: string | null;
  readonly action: string | null;
}

export const NO_WORK_FILTERS: WorkStatsFilters = Object.freeze({
  ...NO_STATS_FILTERS,
  projectId: null,
  action: null,
});

export interface WorkStatsParams {
  readonly range: WorkStatsRange;
  readonly by: WorkStatsBy;
  readonly filters: WorkStatsFilterRequest;
}

export interface CompareSubjectRef {
  readonly raw: string;
  readonly kind: 'account' | 'group';
  readonly id: string;
}

export interface CompareParams {
  readonly range: WorkStatsRange;
  readonly subjects: readonly CompareSubjectRef[];
}

export interface ResolvedCompareSubject {
  readonly subject: string;
  readonly kind: 'account' | 'group';
  readonly id: string;
  readonly label: string;
  readonly memberCount: number | null;
  readonly accountIds: readonly string[];
}

export interface ResolvedCompareSubjects {
  readonly overlap: boolean;
  readonly overlapNote: string | null;
  readonly subjects: readonly ResolvedCompareSubject[];
}

export type WorkDayDisplayOrigin = WorkDayOrigin | 'live' | 'unrecorded';

export interface WorkDayInfo {
  readonly day: string;
  readonly origin: WorkDayDisplayOrigin;
  readonly gap: boolean;
}

export interface WorkStatsTotals {
  tasksCreated: number | null;
  tasksCompleted: number | null;
  reportsCreated: number | null;
  reportsWithHandover: number | null;
  comments: number | null;
  handovers: number | null;
  mcpActions: number | null;
  mcpActionErrors: number | null;
  knowledgeNotes: number | null;
  knowledgeDocuments: number | null;
  knowledgeSearches: number | null;
  activeProjects: number;
  openProjects: number;
}

export interface WorkStatsSeriesPoint {
  bucket: string;
  partial: boolean;
  value: number | null;
}

export interface WorkStatsSeriesLine {
  key: string | null;
  label: string;
  unstated: boolean;
  folded: boolean;
  points: WorkStatsSeriesPoint[];
}

export interface WorkActionByToolRow {
  toolName: string;
  actions: number;
  errors: number;
}

export interface WorkProjectRow {
  projectId: string | null;
  name: string;
  tasksCreated: number;
  tasksCompleted: number;
  reportsCreated: number;
  reportsWithHandover: number;
  comments: number;
  handovers: number;
  mcpActions: number;
  knowledgeNotes: number;
  knowledgeDocuments: number;
  total: number;
}

export interface WorkStatsResult {
  range: WorkStatsRange;
  by: WorkStatsBy;
  grain: 'day' | 'week' | 'month';
  from: string;
  to: string;
  recordedFrom: string | null;
  frozenThrough: string | null;
  backfilledThrough: string | null;
  hasBackfilledDays: boolean;
  hasGapDays: boolean;
  buckets: string[];
  days: WorkDayInfo[];
  series: WorkStatsSeriesLine[];
  totals: WorkStatsTotals;
  actionsByTool: WorkActionByToolRow[];
  projects: WorkProjectRow[];
  unattributedCount: number;
}

export interface CompareSubjectCostRow {
  currency: string | null;
  basis: string;
  amount: string;
  events: number;
}

export interface CompareSubjectAiTotals {
  events: number;
  errors: number;
  requests: number;
  sessions: number | null;
  inputTokens: number;
  outputTokens: number;
  allTokens: number;
  allTokensUnknownConvention: number;
  cost: CompareSubjectCostRow[];
}

export interface CompareSubjectRow {
  subject: string;
  kind: 'account' | 'group';
  id: string;
  label: string;
  memberCount: number | null;
  ai: CompareSubjectAiTotals;
  work: WorkStatsTotals;
}

export interface CompareStatsResult {
  range: WorkStatsRange;
  from: string;
  to: string;
  overlap: boolean;
  overlapNote: string | null;
  membershipNote: string;
  hasBackfilledDays: boolean;
  hasGapDays: boolean;
  subjects: CompareSubjectRow[];
}

// ────────────────────────── parameter parsing & check ─────────────────────────

function badParam(what: string): StatsRefusal {
  return statsRefusal(400, 'INVALID_STATS_PARAMETER', `Invalid stats parameter: ${what}`);
}

function singleQuery(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  return raw;
}

export function isWorkStatsRange(value: unknown): value is WorkStatsRange {
  return typeof value === 'string' && (WORK_STATS_RANGES as readonly string[]).includes(value);
}

export function isWorkStatsBy(value: unknown): value is WorkStatsBy {
  return typeof value === 'string' && (WORK_STATS_BY as readonly string[]).includes(value);
}

export function parseWorkParams(query: Record<string, unknown>): { ok: true; value: WorkStatsParams } | StatsRefusal {
  const rawRange = singleQuery(query.range);
  if (rawRange === undefined) return badParam('range must be a single string');
  const range = rawRange ?? '30d';
  if (!isWorkStatsRange(range)) {
    return badParam(`range must be one of ${WORK_STATS_RANGES.join(', ')}`);
  }

  const rawBy = singleQuery(query.by);
  if (rawBy === undefined) return badParam('by must be a single string');
  const by = rawBy ?? 'metric';
  if (!isWorkStatsBy(by)) {
    return badParam(`by must be one of ${WORK_STATS_BY.join(', ')}`);
  }

  const baseParsed = parseStatsFilters({
    account: query.account,
    group: query.group,
    connector: query.connector,
  });
  if (!baseParsed.ok) return baseParsed;

  const projectRaw = singleQuery(query.project);
  if (projectRaw === undefined || (projectRaw !== null && !isValidTaskId(projectRaw))) {
    return badParam('project must be a UUID');
  }

  const actionRaw = singleQuery(query.action);
  if (actionRaw === undefined || (actionRaw !== null && !ACTION_FILTER_RE.test(actionRaw))) {
    return badParam('action must be a valid MCP tool name');
  }

  return {
    ok: true,
    value: {
      range,
      by,
      filters: {
        ...baseParsed.value,
        projectId: projectRaw === null ? null : projectRaw.toLowerCase(),
        action: actionRaw,
      },
    },
  };
}

export async function resolveWorkFilters(
  scope: StatsReadScope,
  request: WorkStatsFilterRequest,
  store: StatsSubjectStore,
): Promise<{ ok: true; value: WorkStatsFilters } | StatsRefusal> {
  const base = await resolveStatsFilters(scope, request, store);
  if (!base.ok) return base;
  return {
    ok: true,
    value: {
      ...base.value,
      projectId: request.projectId,
      action: request.action,
    },
  };
}

export function parseCompareParams(query: Record<string, unknown>): { ok: true; value: CompareParams } | StatsRefusal {
  const rawRange = singleQuery(query.range);
  if (rawRange === undefined) return badParam('range must be a single string');
  const range = rawRange ?? '30d';
  if (!isWorkStatsRange(range)) {
    return badParam(`range must be one of ${WORK_STATS_RANGES.join(', ')}`);
  }

  const rawSubject = query.subject;
  if (rawSubject === undefined || rawSubject === null || rawSubject === '') {
    return badParam(`subject requires ${WORK_COMPARE_MIN_SUBJECTS}-${WORK_COMPARE_MAX_SUBJECTS} subjects`);
  }
  const parts = Array.isArray(rawSubject) ? rawSubject : [rawSubject];
  const seen = new Set<string>();
  const subjects: CompareSubjectRef[] = [];
  for (const part of parts) {
    if (typeof part !== 'string') return badParam('subject entries must be strings');
    for (const item of part.split(',')) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const match = COMPARE_SUBJECT_RE.exec(trimmed);
      if (!match) {
        return badParam('each subject must be account:<uuid> or group:<uuid>');
      }
      const kind = match[1].toLowerCase() as 'account' | 'group';
      const id = match[2].toLowerCase();
      const canonical = `${kind}:${id}`;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      subjects.push({ raw: canonical, kind, id });
    }
  }
  if (subjects.length < WORK_COMPARE_MIN_SUBJECTS || subjects.length > WORK_COMPARE_MAX_SUBJECTS) {
    return badParam(`subject requires ${WORK_COMPARE_MIN_SUBJECTS}-${WORK_COMPARE_MAX_SUBJECTS} distinct subjects`);
  }
  return { ok: true, value: { range, subjects } };
}

/**
 * Resolve compare subjects under audience rules (design 2.3 & 3).
 * Own tier: any 2-6 distinct subjects necessarily includes an unreadable
 * Account or Group, so return SUBJECT_NOT_FOUND without reading the store.
 */
export async function resolveCompareSubjects(
  scope: StatsReadScope,
  subjects: readonly CompareSubjectRef[],
  store: StatsSubjectStore,
): Promise<{ ok: true; value: ResolvedCompareSubjects } | StatsRefusal> {
  if (scope.kind === 'account') {
    return SUBJECT_NOT_FOUND;
  }

  const accountIds = subjects.filter((s) => s.kind === 'account').map((s) => s.id);
  const groupIds = subjects.filter((s) => s.kind === 'group').map((s) => s.id);
  const accountLabels = new Map<string, string>();
  const groupLabels = new Map<string, string>();
  const groupMembers = new Map<string, string[]>();

  if (accountIds.length > 0) {
    const res = await store.query(
      `SELECT p.id::text AS id, p.handle, p.display_name
         FROM principals p
        WHERE p.id = ANY($1::uuid[]) AND ${readableAccountPredicate('p')}`,
      [accountIds],
    );
    for (const row of res.rows) {
      const id = String(row.id).toLowerCase();
      accountLabels.set(id, text(row.display_name) ?? text(row.handle) ?? id);
    }
    if (accountLabels.size !== accountIds.length) return SUBJECT_NOT_FOUND;
  }

  if (groupIds.length > 0) {
    const res = await store.query('SELECT g.id::text AS id, g.name FROM groups g WHERE g.id = ANY($1::uuid[])', [groupIds]);
    for (const row of res.rows) {
      const id = String(row.id).toLowerCase();
      groupLabels.set(id, text(row.name) ?? id);
      groupMembers.set(id, []);
    }
    if (groupLabels.size !== groupIds.length) return SUBJECT_NOT_FOUND;

    const memRes = await store.query(
      `SELECT DISTINCT m.group_id::text AS group_id, m.account_principal_id::text AS account_principal_id
         FROM group_members m
        WHERE m.group_id = ANY($1::uuid[])`,
      [groupIds],
    );
    for (const row of memRes.rows) {
      const gId = String(row.group_id).toLowerCase();
      const aId = String(row.account_principal_id).toLowerCase();
      groupMembers.get(gId)?.push(aId);
    }
  }

  const resolved: ResolvedCompareSubject[] = [];
  const seenAccounts = new Set<string>();
  let overlap = false;
  for (const s of subjects) {
    const members = s.kind === 'account' ? [s.id] : [...(groupMembers.get(s.id) ?? [])].sort();
    for (const m of members) {
      if (seenAccounts.has(m)) overlap = true;
      seenAccounts.add(m);
    }
    resolved.push({
      subject: s.raw,
      kind: s.kind,
      id: s.id,
      label: s.kind === 'account' ? (accountLabels.get(s.id) ?? s.id) : (groupLabels.get(s.id) ?? s.id),
      memberCount: s.kind === 'group' ? members.length : null,
      accountIds: members,
    });
  }

  return {
    ok: true,
    value: {
      overlap,
      overlapNote: overlap ? 'Groups overlap; totals are not additive' : null,
      subjects: resolved,
    },
  };
}

// ─────────────────────────────── C3 cache keys ────────────────────────────────

export function workFilterDigest(filters: WorkStatsFilters): string {
  const canonical = JSON.stringify({
    a: filters.accountIds === null ? null : [...filters.accountIds].map((id) => id.toLowerCase()).sort(),
    g: [...filters.groupIds].map((id) => id.toLowerCase()).sort(),
    c: filters.connectorId?.toLowerCase() ?? null,
    p: filters.projectId?.toLowerCase() ?? null,
    act: filters.action ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function workStatsCacheKey(
  scope: StatsReadScope,
  range: WorkStatsRange,
  by: WorkStatsBy,
  filters: WorkStatsFilters,
): string {
  return `work|${statsAudienceKey(scope)}|${range}|${by}|${workFilterDigest(filters)}`;
}

export function compareCacheKey(
  scope: StatsReadScope,
  range: WorkStatsRange,
  subjects: ReadonlyArray<{ kind: 'account' | 'group'; id: string; accountIds: readonly string[] }>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(subjects.map((s) => ({
      k: s.kind,
      id: s.id.toLowerCase(),
      a: [...s.accountIds].map((id) => id.toLowerCase()).sort(),
    }))))
    .digest('hex');
  return `compare|${statsAudienceKey(scope)}|${range}|${digest}`;
}

function workCacheTtlMs(range: WorkStatsRange): number {
  if (range === '24h') return 60_000;
  if (range === '7d') return 300_000;
  return 900_000;
}

interface CacheEntry<T> { value: T; expiresAt: number; generation: number }
const workCache = new WeakMap<Pool, Map<string, CacheEntry<WorkStatsResult>>>();
const compareCache = new WeakMap<Pool, Map<string, CacheEntry<CompareStatsResult>>>();
const cacheCounters = { hit: 0, miss: 0 };

export function workStatsCacheCounters(): { hit: number; miss: number } {
  return { ...cacheCounters };
}

export function resetWorkStatsCache(pool: Pool = defaultPool): void {
  workCache.delete(pool);
  compareCache.delete(pool);
  cacheCounters.hit = 0;
  cacheCounters.miss = 0;
}

function cacheGeneration(): number {
  return pollCacheGroupGeneration('board') + pollCacheGroupGeneration('telemetry');
}

function storeCache<T>(mapStore: WeakMap<Pool, Map<string, CacheEntry<T>>>, pool: Pool, key: string, entry: CacheEntry<T>): void {
  let poolMap = mapStore.get(pool);
  if (!poolMap) {
    poolMap = new Map<string, CacheEntry<T>>();
    mapStore.set(pool, poolMap);
  }
  if (poolMap.has(key)) poolMap.delete(key);
  poolMap.set(key, entry);
  while (poolMap.size > CACHE_MAX_ENTRIES) {
    const oldest = poolMap.keys().next().value;
    if (oldest === undefined) break;
    poolMap.delete(oldest);
  }
}

// ────────────────────────── day classification & grid ─────────────────────────

function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function dayText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : formatDay(value);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
  return m ? m[1] : null;
}

function mondayUtc(date: Date): string {
  const m = utcMidnight(date);
  const offset = (m.getUTCDay() + 6) % 7;
  return addDays(formatDay(m), -offset);
}

interface BucketSpan { bucket: string; days: string[] }

function buildMonthGrid(fromDay: string, todayDay: string): { buckets: string[]; spans: BucketSpan[] } {
  const fromDate = parseDay(fromDay);
  const todayDate = parseDay(todayDay);
  const buckets: string[] = [];
  const spans: BucketSpan[] = [];
  let y = fromDate.getUTCFullYear();
  let m = fromDate.getUTCMonth();
  const endY = todayDate.getUTCFullYear();
  const endM = todayDate.getUTCMonth();
  while (y < endY || (y === endY && m <= endM)) {
    const start = formatDay(new Date(Date.UTC(y, m, 1)));
    const next = formatDay(new Date(Date.UTC(y, m + 1, 1)));
    const endClamped = next <= addDays(todayDay, 1) ? next : addDays(todayDay, 1);
    const startClamped = start < fromDay ? fromDay : start;
    buckets.push(start);
    spans.push({ bucket: start, days: dayRange(startClamped, addDays(endClamped, -1)) });
    m += 1;
    if (m >= 12) { m = 0; y += 1; }
  }
  return { buckets, spans };
}

export function classifyWorkDays(input: {
  dayList: readonly string[];
  requiresRollup: boolean;
  state: WorkMetricState | null;
  writtenDays: ReadonlyMap<string, WorkDayOrigin>;
  gapDays: ReadonlySet<string>;
  todayDay?: string;
}): WorkDayInfo[] {
  const recordedFrom = input.state?.recordedFrom ?? null;
  const frozenThrough = input.state?.frozenThrough ?? null;
  // Short ranges (24h/7d) fall back to live reads for the last 7 UTC days;
  // longer ranges (30d+) must include that same 7-day live window so metrics
  // never shrink as the selected range grows (E1500 / 4.8).
  const lastDay = input.todayDay ?? input.dayList[input.dayList.length - 1] ?? null;
  const liveFloor7d = lastDay ? addDays(lastDay, -6) : null;
  return input.dayList.map((day) => {
    const gap = input.gapDays.has(day);
    const written = input.writtenDays.get(day);
    if (written) return { day, origin: written, gap };
    if (!input.requiresRollup) {
      return { day, origin: 'live', gap };
    }
    // Long ranges read unwritten days in the live tail (after frozenThrough or
    // >= recordedFrom) and within the 7-day live window (>= liveFloor7d). Days
    // older than 7 days and prior to recordedFrom stay unrecorded until backfilled.
    const inLiveTail = (frozenThrough !== null && day > frozenThrough)
      || (recordedFrom !== null && day >= recordedFrom)
      || (liveFloor7d !== null && day >= liveFloor7d);
    return { day, origin: inLiveTail ? 'live' : 'unrecorded', gap };
  });
}

function buildWorkSliceSql(
  scope: StatsReadScope,
  filters: WorkStatsFilters,
  alias: string,
  paramOffset: number,
): { sql: string; params: unknown[] } {
  const p = alias ? `${alias}.` : '';
  const parts: string[] = [];
  const params: unknown[] = [];
  const next = (val: unknown): string => { params.push(val); return `$${paramOffset + params.length - 1}`; };
  if (scope.kind === 'account') parts.push(`${p}account_id = ${next(scope.accountId)}::uuid`);
  if (filters.accountIds !== null) parts.push(`${p}account_id = ANY(${next([...filters.accountIds])}::uuid[])`);
  if (filters.connectorId !== null) parts.push(`${p}connector_id = ${next(filters.connectorId)}::uuid`);
  if (filters.projectId !== null) parts.push(`${p}project_id = ${next(filters.projectId)}::uuid`);
  if (filters.action !== null) parts.push(`${p}detail = ${next(filters.action)}::text`);
  if (parts.length === 0) return { sql: 'TRUE', params };
  return { sql: parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`, params };
}

function dimExpr(by: WorkStatsBy, alias: string): string {
  const p = alias ? `${alias}.` : '';
  switch (by) {
    case 'metric': return `${p}metric`;
    case 'account': return `${p}account_id::text`;
    case 'connector': return `${p}connector_id::text`;
    case 'project': return `${p}project_id::text`;
    case 'group':
      return `(SELECT hg.group_id::text FROM account_home_groups hg WHERE hg.account_principal_id = ${p}account_id)`;
  }
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function emptyTotals(openProjects = 0): WorkStatsTotals {
  return {
    tasksCreated: 0,
    tasksCompleted: 0,
    reportsCreated: 0,
    reportsWithHandover: 0,
    comments: 0,
    handovers: 0,
    mcpActions: 0,
    mcpActionErrors: 0,
    knowledgeNotes: 0,
    knowledgeDocuments: 0,
    knowledgeSearches: 0,
    activeProjects: 0,
    openProjects,
  };
}

function assignMetricTotal(totals: WorkStatsTotals, metric: WorkMetric, value: number): void {
  switch (metric) {
    case 'task_created': totals.tasksCreated = value; break;
    case 'task_completed': totals.tasksCompleted = value; break;
    case 'report_created': totals.reportsCreated = value; break;
    case 'report_handover': totals.reportsWithHandover = value; break;
    case 'comment': totals.comments = value; break;
    case 'handover_finish': totals.handovers = value; break;
    case 'mcp_action': totals.mcpActions = value; break;
    case 'mcp_action_error': totals.mcpActionErrors = value; break;
    case 'knowledge_note': totals.knowledgeNotes = value; break;
    case 'knowledge_document': totals.knowledgeDocuments = value; break;
    case 'knowledge_search': totals.knowledgeSearches = value; break;
  }
}

export interface WorkReadOptions {
  range?: WorkStatsRange;
  by?: WorkStatsBy;
  filters?: WorkStatsFilters;
  useCache?: boolean;
  now?: Date;
  readableProjectIds?: (ids: string[]) => Promise<Set<string>>;
}

export interface CompareReadOptions {
  range?: WorkStatsRange;
  useCache?: boolean;
  now?: Date;
}

export class WorkStatsService {
  constructor(private readonly pool: Pool = defaultPool) {}

  private async withReadTx<T>(work: (client: Pick<PoolClient, 'query'>) => Promise<T>): Promise<T> {
    if (typeof (this.pool as unknown as { connect?: unknown }).connect !== 'function') {
      return work(this.pool);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '5s'");
      const res = await work(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async readWorkWindow(
    db: Pick<PoolClient, 'query'>,
    requiresRollup: boolean,
    fromDay: string,
    toDayExclusive: string,
    days: readonly WorkDayInfo[],
  ): Promise<{ rollupDays: string[]; liveDays: string[]; gapDays: string[]; liveFromIso: string; liveToExclIso: string }> {
    void db; void requiresRollup; void fromDay; void toDayExclusive;
    const rollupDays = days.filter((d) => d.origin === 'frozen' || d.origin === 'backfilled').map((d) => d.day);
    const liveDays = days.filter((d) => d.origin === 'live').map((d) => d.day);
    const gapDays = days.filter((d) => d.gap).map((d) => d.day);
    const liveFromIso = liveDays.length > 0 ? `${liveDays[0]}T00:00:00.000Z` : '1970-01-01T00:00:00.000Z';
    const liveToExclIso = liveDays.length > 0 ? `${addDays(liveDays[liveDays.length - 1], 1)}T00:00:00.000Z` : '1970-01-01T00:00:00.000Z';
    return { rollupDays, liveDays, gapDays, liveFromIso, liveToExclIso };
  }

  private async readRollupDaysMeta(
    db: Pick<PoolClient, 'query'>,
    fromDay: string,
    toDayExclusive: string,
  ): Promise<{ state: WorkMetricState | null; writtenDays: Map<string, WorkDayOrigin>; gapDays: Set<string>; installed: boolean }> {
    const reg = await db.query(
      `SELECT to_regclass('work_metric_state')::text AS state_tbl,
              to_regclass('work_metric_days')::text AS days_tbl`,
    );
    if (!reg.rows[0]?.state_tbl || !reg.rows[0]?.days_tbl) {
      return { state: null, writtenDays: new Map(), gapDays: new Set(), installed: false };
    }
    const stateRes = await db.query(
      `SELECT recorded_from::text AS recorded_from, frozen_through::text AS frozen_through,
              backfilled_through::text AS backfilled_through, consecutive_failures
         FROM work_metric_state WHERE id = 1`,
    );
    const sRow = stateRes.rows[0] as Record<string, unknown> | undefined;
    const state: WorkMetricState | null = sRow ? {
      recordedFrom: dayText(sRow.recorded_from),
      frozenThrough: dayText(sRow.frozen_through),
      backfilledThrough: dayText(sRow.backfilled_through),
      consecutiveFailures: num(sRow.consecutive_failures),
    } : null;

    const writtenDays = new Map<string, WorkDayOrigin>();
    const daysRes = await db.query(
      `SELECT usage_day::text AS usage_day, origin
         FROM work_metric_days
        WHERE usage_day >= $1::date AND usage_day < $2::date`,
      [fromDay, toDayExclusive],
    );
    for (const r of daysRes.rows) {
      const d = dayText(r.usage_day);
      if (d && (r.origin === 'frozen' || r.origin === 'backfilled')) {
        writtenDays.set(d, r.origin);
      }
    }

    const gapDays = new Set<string>();
    const gapsRes = await db.query(
      `SELECT usage_day::text AS usage_day
         FROM work_metric_day_gaps
        WHERE usage_day >= $1::date AND usage_day < $2::date`,
      [fromDay, toDayExclusive],
    );
    for (const r of gapsRes.rows) {
      const d = dayText(r.usage_day);
      if (d) gapDays.add(d);
    }

    return { state, writtenDays, gapDays, installed: true };
  }

  private async countOpenProjects(
    db: Pick<PoolClient, 'query'>,
    scope: StatsReadScope,
    filters: { accountIds: readonly string[] | null; groupIds: readonly string[]; projectId: string | null },
    ownerIdsOverride?: readonly string[],
  ): Promise<number> {
    const parts: string[] = ["pr.status = 'active'", 'NOT pr.is_hidden'];
    const params: unknown[] = [];
    const next = (v: unknown): string => { params.push(v); return `$${params.length}`; };
    if (filters.projectId) parts.push(`pr.id = ${next(filters.projectId)}::uuid`);
    if (ownerIdsOverride !== undefined) {
      if (ownerIdsOverride.length === 0) return 0;
      parts.push(`pr.owner_principal_id = ANY(${next([...ownerIdsOverride])}::uuid[])`);
    } else if (scope.kind === 'account') {
      parts.push(`pr.owner_principal_id = ${next(scope.accountId)}::uuid`);
    } else if (filters.accountIds !== null || filters.groupIds.length > 0) {
      const owners = [...new Set([...(filters.accountIds ?? []), ...filters.groupIds])];
      if (owners.length === 0) return 0;
      parts.push(`pr.owner_principal_id = ANY(${next(owners)}::uuid[])`);
    }
    const res = await db.query(`SELECT COUNT(*)::bigint AS cnt FROM projects pr WHERE ${parts.join(' AND ')}`, params);
    return num(res.rows[0]?.cnt);
  }

  async work(scope: StatsReadScope, options: WorkReadOptions = {}): Promise<WorkStatsResult> {
    const range: WorkStatsRange = options.range ?? '30d';
    const by: WorkStatsBy = options.by ?? 'metric';
    if (!isWorkStatsRange(range) || !isWorkStatsBy(by)) {
      throw new WorkInvalidParameterError(`Invalid work stats parameter: range=${String(range)}, by=${String(by)}`);
    }
    if (scope.kind !== 'estate' && WORK_STATS_ESTATE_BY.includes(by)) {
      throw new WorkInvalidParameterError(`by=${by} is an estate read`);
    }
    const filters: WorkStatsFilters = options.filters ?? NO_WORK_FILTERS;
    const requiresRollup = WORK_ROLLUP_REQUIRED_RANGES.includes(range);

    const cacheEnabled = options.useCache ?? (
      process.env.NODE_ENV !== 'test' || process.env.RELAYHALL_TELEMETRY_SERIES_CACHE === 'on'
    );
    const cacheKey = workStatsCacheKey(scope, range, by, filters);
    const generation = cacheGeneration();
    const applyProjectReadMask = async (base: WorkStatsResult): Promise<WorkStatsResult> => {
      if (scope.kind === 'estate' || !options.readableProjectIds) return base;
      const ids = new Set<string>();
      for (const p of base.projects) {
        if (p.projectId && UUID_RE.test(p.projectId)) ids.add(p.projectId);
      }
      if (base.by === 'project') {
        for (const s of base.series) {
          if (!s.folded && s.key && UUID_RE.test(s.key)) ids.add(s.key);
        }
      }
      if (ids.size === 0) return base;
      const allowed = await options.readableProjectIds([...ids]);
      return {
        ...base,
        projects: base.projects.map((p) => (
          p.projectId && !allowed.has(p.projectId) ? { ...p, name: 'Other project' } : p
        )),
        series: base.by === 'project'
          ? base.series.map((s) => (
            !s.folded && s.key && UUID_RE.test(s.key) && !allowed.has(s.key)
              ? { ...s, label: 'Other project' }
              : s
          ))
          : base.series,
      };
    };

    if (cacheEnabled && !options.now) {
      const hit = workCache.get(this.pool)?.get(cacheKey);
      if (hit && hit.expiresAt > Date.now() && hit.generation === generation) {
        cacheCounters.hit += 1;
        return applyProjectReadMask(hit.value);
      }
      cacheCounters.miss += 1;
    }

    const now = options.now ?? new Date();
    const todayDay = formatDay(utcMidnight(now));
    const tomorrowDay = addDays(todayDay, 1);

    const computed = await this.withReadTx(async (db) => {
      // Quick preflight on work_metric_state for >=30d readiness and `all` earliest bound.
      const preMeta = await this.readRollupDaysMeta(db, addDays(todayDay, -SERIES_MAX_DAYS), tomorrowDay);
      if (requiresRollup && (!preMeta.installed || !preMeta.state || (!preMeta.state.recordedFrom && !preMeta.state.backfilledThrough))) {
        throw new WorkRollupsNotReadyError(
          preMeta.state?.recordedFrom ?? null,
          preMeta.state?.frozenThrough ?? null,
          preMeta.state?.backfilledThrough ?? null,
        );
      }

      let grain: 'day' | 'week' | 'month';
      let fromDay: string;
      let toDayExclusive: string = tomorrowDay;
      let buckets: string[] = [];
      let bucketSpans: BucketSpan[] = [];

      if (range === '24h' || range === '7d' || range === '30d' || range === '90d') {
        const numDays = range === '24h' ? 2 : range === '7d' ? 7 : range === '30d' ? 30 : 90;
        grain = 'day';
        fromDay = addDays(todayDay, -(numDays - 1));
        for (const d of dayRange(fromDay, todayDay)) {
          buckets.push(d);
          bucketSpans.push({ bucket: d, days: [d] });
        }
      } else if (range === '365d') {
        grain = 'week';
        const thisMonday = mondayUtc(now);
        fromDay = addDays(thisMonday, -52 * 7);
        toDayExclusive = addDays(thisMonday, 7);
        for (let d = fromDay; d < toDayExclusive; d = addDays(d, 7)) {
          const spanEnd = addDays(d, 6) <= todayDay ? addDays(d, 6) : todayDay;
          buckets.push(d);
          bucketSpans.push({ bucket: d, days: dayRange(d, spanEnd) });
        }
      } else {
        grain = 'month';
        const minBound = addDays(todayDay, -SERIES_MAX_DAYS);
        let earliest: string | null = null;
        if (preMeta.writtenDays.size > 0) {
          earliest = [...preMeta.writtenDays.keys()].sort()[0];
        } else if (preMeta.state?.recordedFrom) {
          earliest = preMeta.state.recordedFrom;
        }
        fromDay = earliest && earliest > minBound ? earliest : (earliest ? minBound : todayDay);
        const liveFloor7d = addDays(todayDay, -6);
        if (fromDay > liveFloor7d) fromDay = liveFloor7d;
        const grid = buildMonthGrid(fromDay, todayDay);
        buckets = grid.buckets;
        bucketSpans = grid.spans;
      }

      const dayList = dayRange(fromDay, todayDay);
      const writtenInRange = new Map<string, WorkDayOrigin>();
      const gapsInRange = new Set<string>();
      for (const d of dayList) {
        const w = preMeta.writtenDays.get(d);
        if (w) writtenInRange.set(d, w);
        if (preMeta.gapDays.has(d)) gapsInRange.add(d);
      }

      const days = classifyWorkDays({
        dayList,
        requiresRollup,
        state: preMeta.state,
        writtenDays: writtenInRange,
        gapDays: gapsInRange,
        todayDay,
      });
      const win = await this.readWorkWindow(db, requiresRollup, fromDay, toDayExclusive, days);

      const slice = buildWorkSliceSql(scope, filters, 'w', 7);
      const rowBound = buckets.length * (by === 'metric' ? 12 : 10);
      const bucketSql = grain === 'week'
        ? "date_trunc('week', w.usage_day::timestamp)::date"
        : grain === 'month'
          ? "date_trunc('month', w.usage_day::timestamp)::date"
          : 'w.usage_day';

      const baseCte = `
        WITH work_rows AS (
          SELECT w.usage_day, w.metric, w.account_id, w.connector_id, w.project_id, w.detail, w.value
            FROM work_metric_daily w
           WHERE w.usage_day = ANY($4::date[])
             AND NOT (w.metric IN ('mcp_action', 'mcp_action_error') AND w.usage_day = ANY($5::date[]))
          UNION ALL
          SELECT c.usage_day::date AS usage_day, c.metric, c.account_id, c.connector_id, c.project_id, c.detail, c.value
            FROM (${WORK_COUNT_SQL}) c
           WHERE c.usage_day::date = ANY($6::date[])
        ),
        filtered AS (
          SELECT w.*
            FROM work_rows w
           WHERE ${slice.sql}
        )`;
      const baseParams = [
        win.liveFromIso,
        win.liveToExclIso,
        DOCUMENT_PROPOSAL_CREATE_MARKER,
        win.rollupDays,
        win.gapDays,
        win.liveDays,
        ...slice.params,
      ];

      // 1. Series query (metric keeps all fixed metrics; entity dimensions fold top-8 + other)
      const seriesSql = by === 'metric'
        ? `${baseCte}
           SELECT to_char(${bucketSql}, 'YYYY-MM-DD') AS bucket_val,
                  w.metric AS series,
                  FALSE AS folded,
                  SUM(w.value)::bigint AS val
             FROM filtered w
            GROUP BY 1, 2
            ORDER BY 1 ASC, 2 ASC
            LIMIT $${baseParams.length + 1}`
        : `${baseCte},
           dimmed AS (
             SELECT ${bucketSql} AS bucket_val,
                    ${dimExpr(by, 'w')} AS series,
                    w.value
               FROM filtered w
           ),
           top AS (
             SELECT series
               FROM dimmed
              WHERE series IS NOT NULL
              GROUP BY series
              ORDER BY SUM(value) DESC, series ASC
              LIMIT 8
           )
           SELECT to_char(d.bucket_val, 'YYYY-MM-DD') AS bucket_val,
                  CASE WHEN d.series IS NOT NULL AND t.series IS NULL THEN NULL ELSE d.series END AS series,
                  (d.series IS NOT NULL AND t.series IS NULL) AS folded,
                  SUM(d.value)::bigint AS val
             FROM dimmed d
             LEFT JOIN top t ON t.series = d.series
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 3 ASC, 2 ASC NULLS FIRST
            LIMIT $${baseParams.length + 1}`;
      const seriesRes = await db.query(seriesSql, [...baseParams, rowBound + 1]);
      if (seriesRes.rows.length > rowBound) {
        throw new WorkStatsRowBoundExceededError(range, by, rowBound);
      }

      // 2. Window totals W1-W11 + unattributed count
      const totalsRes = await db.query(
        `${baseCte}
         SELECT w.metric, SUM(w.value)::bigint AS val
           FROM filtered w
          GROUP BY w.metric`,
        baseParams,
      );
      const activeProjRes = await db.query(
        `${baseCte}
         SELECT COUNT(DISTINCT w.project_id)::bigint AS active_projects,
                COALESCE(SUM(w.value) FILTER (WHERE w.account_id IS NULL), 0)::bigint AS unattributed_count
           FROM filtered w
          WHERE w.metric = ANY($${baseParams.length + 1}::text[]) OR w.account_id IS NULL`,
        [...baseParams, W1_TO_W9_METRICS],
      );
      // Re-run active_projects specifically filtered on W1-W9 + project_id NOT NULL
      const activeOnlyRes = await db.query(
        `${baseCte}
         SELECT COUNT(DISTINCT w.project_id)::bigint AS active_projects
           FROM filtered w
          WHERE w.project_id IS NOT NULL AND w.metric = ANY($${baseParams.length + 1}::text[])`,
        [...baseParams, W1_TO_W9_METRICS],
      );

      // 3. Actions by tool (top 25)
      const actionsRes = await db.query(
        `${baseCte}
         SELECT w.detail AS tool_name,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'mcp_action'), 0)::bigint AS actions,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'mcp_action_error'), 0)::bigint AS errors
           FROM filtered w
          WHERE w.metric IN ('mcp_action', 'mcp_action_error') AND w.detail <> ''
          GROUP BY w.detail
          ORDER BY actions DESC, w.detail ASC
          LIMIT 25`,
        baseParams,
      );

      // 4. Top Projects (W1-W9, top 25)
      const projRes = await db.query(
        `${baseCte}
         SELECT w.project_id::text AS project_id,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'task_created'), 0)::bigint AS task_created,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'task_completed'), 0)::bigint AS task_completed,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'report_created'), 0)::bigint AS report_created,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'report_handover'), 0)::bigint AS report_handover,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'comment'), 0)::bigint AS comment,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'handover_finish'), 0)::bigint AS handover_finish,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'mcp_action'), 0)::bigint AS mcp_action,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'knowledge_note'), 0)::bigint AS knowledge_note,
                COALESCE(SUM(w.value) FILTER (WHERE w.metric = 'knowledge_document'), 0)::bigint AS knowledge_document,
                SUM(w.value)::bigint AS total
           FROM filtered w
          WHERE w.project_id IS NOT NULL AND w.metric = ANY($${baseParams.length + 1}::text[])
          GROUP BY w.project_id
          ORDER BY total DESC, w.project_id ASC
          LIMIT 25`,
        [...baseParams, W1_TO_W9_METRICS],
      );

      const openProjects = await this.countOpenProjects(db, scope, filters);

      // Resolve labels ONLY for authorized non-folded IDs.
      const entityLabels = new Map<string, string>();
      if (by === 'account' || by === 'connector' || by === 'group') {
        const ids = new Set<string>();
        for (const r of seriesRes.rows) {
          if (!r.folded && typeof r.series === 'string' && UUID_RE.test(r.series)) ids.add(r.series);
        }
        if (ids.size > 0) {
          const lRes = await db.query(
            by === 'group'
              ? 'SELECT id::text AS id, NULL::text AS handle, name AS display_name FROM groups WHERE id = ANY($1::uuid[])'
              : 'SELECT id::text AS id, handle, display_name FROM principals WHERE id = ANY($1::uuid[])',
            [[...ids]],
          );
          for (const row of lRes.rows) {
            const id = text(row.id);
            if (id) entityLabels.set(id, text(row.display_name) ?? text(row.handle) ?? id);
          }
        }
      }

      const projectIds = new Set<string>();
      for (const r of projRes.rows) if (typeof r.project_id === 'string') projectIds.add(r.project_id);
      if (by === 'project') {
        for (const r of seriesRes.rows) {
          if (!r.folded && typeof r.series === 'string' && UUID_RE.test(r.series)) projectIds.add(r.series);
        }
      }
      const projectLabels = new Map<string, string>();
      if (projectIds.size > 0) {
        let allowed = projectIds;
        if (!cacheEnabled && scope.kind !== 'estate' && options.readableProjectIds) {
          allowed = await options.readableProjectIds([...projectIds]);
        }
        if (allowed.size > 0) {
          const pRes = await db.query(
            'SELECT id::text AS id, name FROM projects WHERE id = ANY($1::uuid[])',
            [[...allowed]],
          );
          for (const row of pRes.rows) {
            const id = text(row.id);
            if (id) projectLabels.set(id, text(row.name) ?? id);
          }
        }
      }

      // Bucket flags for null-vs-0 fidelity
      const dayMap = new Map(days.map((d) => [d.day, d]));
      const allUnrecordedBuckets = new Set<string>();
      const allMcpGapBuckets = new Set<string>();
      for (const span of bucketSpans) {
        const infos = span.days.map((d) => dayMap.get(d)).filter((x): x is WorkDayInfo => Boolean(x));
        if (infos.length === 0 || infos.every((i) => i.origin === 'unrecorded')) {
          allUnrecordedBuckets.add(span.bucket);
          allMcpGapBuckets.add(span.bucket);
        } else if (infos.every((i) => i.origin === 'unrecorded' || i.gap)) {
          allMcpGapBuckets.add(span.bucket);
        }
      }

      const hasGapDays = days.some((d) => d.gap);
      const hasBackfilledDays = days.some((d) => d.origin === 'backfilled');
      const hasNonGapRecordedMcpDay = days.some((d) => d.origin !== 'unrecorded' && !d.gap);

      const totals = emptyTotals(openProjects);
      for (const r of totalsRes.rows) {
        assignMetricTotal(totals, r.metric as WorkMetric, num(r.val));
      }
      if (!hasNonGapRecordedMcpDay && hasGapDays) {
        totals.mcpActions = null;
        totals.mcpActionErrors = null;
      }
      totals.activeProjects = num(activeOnlyRes.rows[0]?.active_projects);
      const unattributedCount = scope.kind === 'estate' ? num(activeProjRes.rows[0]?.unattributed_count) : 0;

      const labelFor = (rawKey: string | null, unstated: boolean, folded: boolean): string => {
        if (folded) return 'other';
        if (unstated || rawKey === null) {
          if (by === 'account') return 'Unattributed';
          if (by === 'group') return 'No home group';
          if (by === 'project') return 'No project';
          return 'Direct / own';
        }
        if (by === 'metric') return METRIC_LABELS[rawKey as WorkMetric] ?? rawKey;
        if (by === 'project') return projectLabels.get(rawKey) ?? 'Other project';
        return entityLabels.get(rawKey) ?? rawKey;
      };

      const lastBucket = buckets[buckets.length - 1] ?? '';
      type LineAccum = { key: string | null; label: string; unstated: boolean; folded: boolean; total: number; byBucket: Map<string, number> };
      const lineMap = new Map<string, LineAccum>();
      for (const r of seriesRes.rows) {
        const folded = r.folded === true;
        const rawKey = text(r.series);
        const unstated = !folded && rawKey === null;
        const mapId = folded ? '__folded__' : unstated ? '__unstated__' : `s:${rawKey}`;
        let acc = lineMap.get(mapId);
        if (!acc) {
          acc = {
            key: folded ? 'other' : unstated ? null : rawKey,
            label: labelFor(rawKey, unstated, folded),
            unstated,
            folded,
            total: 0,
            byBucket: new Map(),
          };
          lineMap.set(mapId, acc);
        }
        const b = dayText(r.bucket_val) ?? String(r.bucket_val);
        const val = num(r.val);
        acc.total += val;
        acc.byBucket.set(b, val);
      }

      const metricOrder = new Map<string, number>(WORK_METRICS.map((m, i) => [m, i]));
      const sortedLines = [...lineMap.values()].sort((a, b) => {
        if (by === 'metric') {
          return (metricOrder.get(a.key ?? '') ?? 999) - (metricOrder.get(b.key ?? '') ?? 999);
        }
        if (a.folded !== b.folded) return a.folded ? 1 : -1;
        if (a.unstated !== b.unstated) return a.unstated ? 1 : -1;
        if (b.total !== a.total) return b.total - a.total;
        return (a.key ?? '').localeCompare(b.key ?? '');
      });

      const series: WorkStatsSeriesLine[] = sortedLines.map((acc) => {
        const isMcpLine = by === 'metric' && (acc.key === 'mcp_action' || acc.key === 'mcp_action_error');
        return {
          key: acc.key,
          label: acc.label,
          unstated: acc.unstated,
          folded: acc.folded,
          points: buckets.map((bucket) => {
            const isNull = allUnrecordedBuckets.has(bucket) || (isMcpLine && allMcpGapBuckets.has(bucket));
            return {
              bucket,
              partial: bucket === lastBucket,
              value: isNull ? null : (acc.byBucket.get(bucket) ?? 0),
            };
          }),
        };
      });

      const actionsByTool: WorkActionByToolRow[] = actionsRes.rows.map((r) => ({
        toolName: String(r.tool_name),
        actions: num(r.actions),
        errors: num(r.errors),
      }));

      const projects: WorkProjectRow[] = projRes.rows.map((r) => {
        const id = text(r.project_id);
        return {
          projectId: id,
          name: id ? (projectLabels.get(id) ?? 'Other project') : 'No project',
          tasksCreated: num(r.task_created),
          tasksCompleted: num(r.task_completed),
          reportsCreated: num(r.report_created),
          reportsWithHandover: num(r.report_handover),
          comments: num(r.comment),
          handovers: num(r.handover_finish),
          mcpActions: num(r.mcp_action),
          knowledgeNotes: num(r.knowledge_note),
          knowledgeDocuments: num(r.knowledge_document),
          total: num(r.total),
        };
      });

      return {
        range,
        by,
        grain,
        from: fromDay,
        to: toDayExclusive,
        recordedFrom: preMeta.state?.recordedFrom ?? null,
        frozenThrough: preMeta.state?.frozenThrough ?? null,
        backfilledThrough: preMeta.state?.backfilledThrough ?? null,
        hasBackfilledDays,
        hasGapDays,
        buckets,
        days,
        series,
        totals,
        actionsByTool,
        projects,
        unattributedCount,
      };
    });

    if (cacheEnabled && !options.now) {
      storeCache(workCache, this.pool, cacheKey, {
        value: computed,
        expiresAt: Date.now() + workCacheTtlMs(range),
        generation,
      });
    }
    return applyProjectReadMask(computed);
  }

  async compare(
    scope: StatsReadScope,
    resolved: ResolvedCompareSubjects,
    options: CompareReadOptions = {},
  ): Promise<CompareStatsResult> {
    if (scope.kind !== 'estate') {
      throw new WorkInvalidParameterError('Compare is an estate read');
    }
    const range: WorkStatsRange = options.range ?? '30d';
    if (!isWorkStatsRange(range)) {
      throw new WorkInvalidParameterError(`Invalid compare range: ${String(range)}`);
    }

    const cacheEnabled = options.useCache ?? (
      process.env.NODE_ENV !== 'test' || process.env.RELAYHALL_TELEMETRY_SERIES_CACHE === 'on'
    );
    const cacheKey = compareCacheKey(scope, range, resolved.subjects);
    const generation = cacheGeneration();
    if (cacheEnabled && !options.now) {
      const hit = compareCache.get(this.pool)?.get(cacheKey);
      if (hit && hit.expiresAt > Date.now() && hit.generation === generation) {
        cacheCounters.hit += 1;
        return hit.value;
      }
      cacheCounters.miss += 1;
    }

    const requiresRollup = WORK_ROLLUP_REQUIRED_RANGES.includes(range);
    const telemetryState = await telemetryProjectionService.rollupState();
    if (requiresRollup && (
      telemetryState.mode !== 'on'
      || (telemetryState.backfillStatus !== 'complete' && telemetryState.backfillStatus !== 'not_needed')
    )) {
      throw new TelemetryRollupsNotReadyError(telemetryState.mode, telemetryState.backfillStatus);
    }

    const now = options.now ?? new Date();
    const todayDay = formatDay(utcMidnight(now));
    const tomorrowDay = addDays(todayDay, 1);

    const computed = await this.withReadTx(async (db) => {
      const preMeta = await this.readRollupDaysMeta(db, addDays(todayDay, -SERIES_MAX_DAYS), tomorrowDay);
      if (requiresRollup && (!preMeta.installed || !preMeta.state || (!preMeta.state.recordedFrom && !preMeta.state.backfilledThrough))) {
        throw new WorkRollupsNotReadyError(
          preMeta.state?.recordedFrom ?? null,
          preMeta.state?.frozenThrough ?? null,
          preMeta.state?.backfilledThrough ?? null,
        );
      }

      let fromDay: string;
      const toDayExclusive: string = tomorrowDay;
      if (range === '24h') fromDay = addDays(todayDay, -1);
      else if (range === '7d') fromDay = addDays(todayDay, -6);
      else if (range === '30d') fromDay = addDays(todayDay, -29);
      else if (range === '90d') fromDay = addDays(todayDay, -89);
      else if (range === '365d') fromDay = addDays(mondayUtc(now), -52 * 7);
      else {
        const minBound = addDays(todayDay, -SERIES_MAX_DAYS);
        const earliest = preMeta.writtenDays.size > 0
          ? [...preMeta.writtenDays.keys()].sort()[0]
          : (preMeta.state?.recordedFrom ?? todayDay);
        fromDay = earliest > minBound ? earliest : minBound;
        const liveFloor7d = addDays(todayDay, -6);
        if (fromDay > liveFloor7d) fromDay = liveFloor7d;
      }

      const dayList = dayRange(fromDay, todayDay);
      const writtenInRange = new Map<string, WorkDayOrigin>();
      const gapsInRange = new Set<string>();
      for (const d of dayList) {
        const w = preMeta.writtenDays.get(d);
        if (w) writtenInRange.set(d, w);
        if (preMeta.gapDays.has(d)) gapsInRange.add(d);
      }
      const days = classifyWorkDays({
        dayList,
        requiresRollup,
        state: preMeta.state,
        writtenDays: writtenInRange,
        gapDays: gapsInRange,
        todayDay,
      });
      const win = await this.readWorkWindow(db, requiresRollup, fromDay, toDayExclusive, days);
      const hasGapDays = days.some((d) => d.gap);
      const hasBackfilledDays = days.some((d) => d.origin === 'backfilled');
      const hasNonGapRecordedMcpDay = days.some((d) => d.origin !== 'unrecorded' && !d.gap);

      const windowTsStart = range === '24h'
        ? new Date(now.getTime() - DAY_MS)
        : range === '7d'
          ? new Date(now.getTime() - 7 * DAY_MS)
          : new Date(`${fromDay}T00:00:00.000Z`);

      const rows: CompareSubjectRow[] = [];
      for (const subject of resolved.subjects) {
        const openProjects = await this.countOpenProjects(
          db,
          scope,
          { accountIds: null, groupIds: [], projectId: null },
          [subject.id],
        );
        const work = emptyTotals(openProjects);
        const ai: CompareSubjectAiTotals = {
          events: 0,
          errors: 0,
          requests: 0,
          sessions: 0,
          inputTokens: 0,
          outputTokens: 0,
          allTokens: 0,
          allTokensUnknownConvention: 0,
          cost: [],
        };

        if (subject.accountIds.length > 0) {
          const acctArr = [...subject.accountIds];
          // Work W1-W11 for this subject's Accounts
          const baseCte = `
            WITH work_rows AS (
              SELECT w.usage_day, w.metric, w.account_id, w.project_id, w.value
                FROM work_metric_daily w
               WHERE w.account_id = ANY($7::uuid[])
                 AND w.usage_day = ANY($4::date[])
                 AND NOT (w.metric IN ('mcp_action', 'mcp_action_error') AND w.usage_day = ANY($5::date[]))
              UNION ALL
              SELECT c.usage_day::date, c.metric, c.account_id, c.project_id, c.value
                FROM (${WORK_COUNT_SQL}) c
               WHERE c.account_id = ANY($7::uuid[])
                 AND c.usage_day::date = ANY($6::date[])
            )`;
          const wParams = [
            win.liveFromIso,
            win.liveToExclIso,
            DOCUMENT_PROPOSAL_CREATE_MARKER,
            win.rollupDays,
            win.gapDays,
            win.liveDays,
            acctArr,
          ];
          const wRes = await db.query(
            `${baseCte} SELECT metric, SUM(value)::bigint AS val FROM work_rows GROUP BY metric`,
            wParams,
          );
          for (const r of wRes.rows) assignMetricTotal(work, r.metric as WorkMetric, num(r.val));
          if (!hasNonGapRecordedMcpDay && hasGapDays) {
            work.mcpActions = null;
            work.mcpActionErrors = null;
          }
          const actRes = await db.query(
            `${baseCte} SELECT COUNT(DISTINCT project_id)::bigint AS cnt
               FROM work_rows WHERE project_id IS NOT NULL AND metric = ANY($8::text[])`,
            [...wParams, W1_TO_W9_METRICS],
          );
          work.activeProjects = num(actRes.rows[0]?.cnt);

          // AI usage for this subject's Accounts
          if (!requiresRollup && telemetryState.mode !== 'on') {
            const aiRes = await db.query(
              `SELECT COUNT(*)::bigint AS events,
                      COUNT(*) FILTER (WHERE e.payload->'outcome'->>'status' = 'error')::bigint AS errors,
                      COUNT(*) FILTER (WHERE e.event_kind = 'model_call')::bigint AS requests,
                      COUNT(DISTINCT (e.connector_id, e.source_product, e.session_ref)) FILTER (WHERE e.session_ref IS NOT NULL)::bigint AS sessions,
                      COALESCE(SUM(CASE WHEN (e.payload->'usage'->>'input_tokens') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->>'input_tokens')::numeric ELSE 0 END), 0) AS input_tokens,
                      COALESCE(SUM(CASE WHEN (e.payload->'usage'->>'output_tokens') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->>'output_tokens')::numeric ELSE 0 END), 0) AS output_tokens,
                      COALESCE(SUM(CASE WHEN e.payload->'usage' IS NOT NULL THEN COALESCE(
                        CASE WHEN (e.payload->'usage'->>'input_tokens') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->>'input_tokens')::numeric ELSE 0 END, 0
                      ) + COALESCE(
                        CASE WHEN (e.payload->'usage'->>'output_tokens') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->>'output_tokens')::numeric ELSE 0 END, 0
                      ) + CASE WHEN COALESCE(e.payload->'source'->>'adapter', '') NOT IN ('otlp.openinference', 'otlp.genai')
                                AND lower(COALESCE(e.payload->'model'->>'provider', '')) IN ('anthropic', '')
                          THEN COALESCE(CASE WHEN (e.payload->'usage'->>'cache_read_input_tokens') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->>'cache_read_input_tokens')::numeric ELSE 0 END, 0)
                             + COALESCE(CASE WHEN (e.payload->'usage'->>'cache_creation_input_tokens') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->>'cache_creation_input_tokens')::numeric ELSE 0 END, 0)
                          ELSE 0 END ELSE 0 END), 0) AS all_tokens
                 FROM session_events e
                WHERE e.schema_version IS NOT NULL
                  AND e.account_id = ANY($1::uuid[])
                  AND e.observed_at >= $2
                  AND e.observed_at <= $3`,
              [acctArr, windowTsStart, now],
            );
            const a = aiRes.rows[0] ?? {};
            ai.events = num(a.events);
            ai.errors = num(a.errors);
            ai.requests = num(a.requests);
            ai.sessions = num(a.sessions);
            ai.inputTokens = num(a.input_tokens);
            ai.outputTokens = num(a.output_tokens);
            ai.allTokens = num(a.all_tokens);

            const costRes = await db.query(
              `SELECT e.payload->'usage'->'cost'->>'currency' AS currency,
                      COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') AS basis,
                      COALESCE(SUM(CASE WHEN (e.payload->'usage'->'cost'->>'amount') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.payload->'usage'->'cost'->>'amount')::numeric ELSE 0 END), 0)::text AS amount,
                      COUNT(*)::bigint AS events
                 FROM session_events e
                WHERE e.schema_version IS NOT NULL
                  AND e.account_id = ANY($1::uuid[])
                  AND e.observed_at >= $2
                  AND e.observed_at <= $3
                  AND e.payload->'usage'->'cost'->>'amount' IS NOT NULL
                GROUP BY 1, 2
                ORDER BY 2 ASC, 1 ASC`,
              [acctArr, windowTsStart, now],
            );
            ai.cost = costRes.rows.map((c) => ({
              currency: text(c.currency),
              basis: String(c.basis),
              amount: String(c.amount),
              events: num(c.events),
            }));
          } else {
            const useHourly = !requiresRollup;
            const aiRes = useHourly
              ? await db.query(
                  `SELECT COALESCE(SUM(u.events), 0)::bigint AS events,
                          COALESCE(SUM(u.errors), 0)::bigint AS errors,
                          COALESCE(SUM(u.requests), 0)::bigint AS requests,
                          COALESCE(SUM(u.input_tokens), 0)::numeric AS input_tokens,
                          COALESCE(SUM(u.output_tokens), 0)::numeric AS output_tokens,
                          COALESCE(SUM(u.all_tokens), 0)::numeric AS all_tokens,
                          COALESCE(SUM(u.all_tokens_unknown_convention), 0)::numeric AS all_tokens_unknown_convention
                     FROM telemetry_usage_rollups_hourly u
                    WHERE u.account_id = ANY($1::uuid[]) AND u.bucket_hour >= $2 AND u.bucket_hour <= $3`,
                  [acctArr, windowTsStart, now],
                )
              : await db.query(
                  `SELECT COALESCE(SUM(d.events), 0)::bigint AS events,
                          COALESCE(SUM(d.errors), 0)::bigint AS errors,
                          COALESCE(SUM(d.requests), 0)::bigint AS requests,
                          COALESCE(SUM(d.input_tokens), 0)::numeric AS input_tokens,
                          COALESCE(SUM(d.output_tokens), 0)::numeric AS output_tokens,
                          COALESCE(SUM(d.all_tokens), 0)::numeric AS all_tokens,
                          COALESCE(SUM(d.all_tokens_unknown_convention), 0)::numeric AS all_tokens_unknown_convention
                     FROM telemetry_usage_rollups_daily d
                    WHERE d.account_id = ANY($1::uuid[]) AND d.usage_day >= $2::date AND d.usage_day < $3::date`,
                  [acctArr, fromDay, toDayExclusive],
                );
            const a = aiRes.rows[0] ?? {};
            ai.events = num(a.events);
            ai.errors = num(a.errors);
            ai.requests = num(a.requests);
            ai.inputTokens = num(a.input_tokens);
            ai.outputTokens = num(a.output_tokens);
            ai.allTokens = num(a.all_tokens);
            ai.allTokensUnknownConvention = num(a.all_tokens_unknown_convention);

            if (useHourly) {
              const sRes = await db.query(
                `SELECT COUNT(DISTINCT (b.connector_id, b.source_product, b.session_ref))::bigint AS sessions
                   FROM telemetry_session_account_hourly_buckets b
                  WHERE b.account_id = ANY($1::uuid[]) AND b.bucket_hour >= $2 AND b.bucket_hour <= $3`,
                [acctArr, windowTsStart, now],
              );
              ai.sessions = num(sRes.rows[0]?.sessions);
            } else {
              const sRes = await db.query(
                `SELECT COALESCE(SUM(sessions), 0)::bigint AS sessions
                   FROM (
                     SELECT sessions FROM telemetry_session_days
                      WHERE account_id = ANY($1::uuid[]) AND usage_day >= $2::date AND usage_day < $3::date
                     UNION ALL
                     SELECT COUNT(DISTINCT session_ref)::bigint AS sessions
                       FROM telemetry_session_account_hourly_buckets
                      WHERE account_id = ANY($1::uuid[])
                        AND (bucket_hour AT TIME ZONE 'UTC')::date = $4::date
                        AND NOT EXISTS (SELECT 1 FROM telemetry_session_days d2 WHERE d2.usage_day = $4::date)
                   ) x`,
                [acctArr, fromDay, toDayExclusive, todayDay],
              );
              ai.sessions = num(sRes.rows[0]?.sessions);
            }

            const costRes = useHourly
              ? await db.query(
                  `SELECT u.cost_currency AS currency, u.cost_basis AS basis,
                          COALESCE(SUM(u.cost_amount), 0)::text AS amount, SUM(u.events)::bigint AS events
                     FROM telemetry_usage_rollups_hourly u
                    WHERE u.account_id = ANY($1::uuid[]) AND u.bucket_hour >= $2 AND u.bucket_hour <= $3 AND u.cost_basis IS NOT NULL
                    GROUP BY 1, 2 ORDER BY 2 ASC, 1 ASC`,
                  [acctArr, windowTsStart, now],
                )
              : await db.query(
                  `SELECT d.cost_currency AS currency, d.cost_basis AS basis,
                          COALESCE(SUM(d.cost_amount), 0)::text AS amount, SUM(d.events)::bigint AS events
                     FROM telemetry_usage_rollups_daily d
                    WHERE d.account_id = ANY($1::uuid[]) AND d.usage_day >= $2::date AND d.usage_day < $3::date AND d.cost_basis IS NOT NULL
                    GROUP BY 1, 2 ORDER BY 2 ASC, 1 ASC`,
                  [acctArr, fromDay, toDayExclusive],
                );
            ai.cost = costRes.rows.map((c) => ({
              currency: text(c.currency),
              basis: String(c.basis),
              amount: String(c.amount),
              events: num(c.events),
            }));
          }
        }

        rows.push({
          subject: subject.subject,
          kind: subject.kind,
          id: subject.id,
          label: subject.label,
          memberCount: subject.memberCount,
          ai,
          work,
        });
      }

      return {
        range,
        from: fromDay,
        to: toDayExclusive,
        overlap: resolved.overlap,
        overlapNote: resolved.overlapNote,
        membershipNote: 'Group figures use current membership',
        hasBackfilledDays,
        hasGapDays,
        subjects: rows,
      };
    });

    if (cacheEnabled && !options.now) {
      storeCache(compareCache, this.pool, cacheKey, {
        value: computed,
        expiresAt: Date.now() + workCacheTtlMs(range),
        generation,
      });
    }
    return computed;
  }
}

export const workStatsService = new WorkStatsService();
export { TelemetryInvalidSeriesParameterError };
