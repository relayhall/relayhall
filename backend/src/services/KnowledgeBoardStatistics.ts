/**
 * RelayHall Board-Source Overview Statistics (E1549 Slice 2, Q8, E537).
 *
 * Computes reader-scoped board overview KPIs, real `created_at` growth time series
 * (`day` | `week`, `30` | `90` | `365`), `Project` / `Type` / `Author` breakdowns,
 * and `pg_trgm` board search-index coverage (`213_knowledge_board_search_indexes.sql`).
 *
 * Security invariants (Q8 & KnowledgeBoardAdapter F2/F3 parity):
 *   - Every count and growth bucket composes `authorizedListScope` IN-QUERY,
 *     never reading estate rows and post-filtering in JS.
 *   - Reports additionally enforce `filterTaskScopedPromotions` and
 *     `filterPromotedReports` (`assigned-only` outpost visibility + root scope).
 *   - Non-admin (`own`) callers NEVER receive estate totals or `pg_index` / catalog rows.
 *   - Forged filters (`?project=<unreadable>`, `?kind=<unknown>`, `?author=<unknown>`)
 *     naturally produce zero-filled series and empty breakdowns (no 403 oracle).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest, authorizedListScope } from '../middleware/sharedAuthorization';
import { ROOT_SCOPE, scopesSatisfy } from '../utils/scopeMap';
import { boardCompartmentPermitted } from './KnowledgeBoardAdapter';
import type {
  ContentStatisticsAudienceKind,
  GrowthBucket,
  GrowthFacets,
  KnowledgeGrowthFilterQuery,
  KnowledgeGrowthSeries,
} from './KnowledgeContentStatistics';

type KnowledgeGrowthBucket = GrowthBucket & { bucketStart?: string };
type CompartmentFacetItem = GrowthFacets['compartments'][number];
type NoteTypeFacetItem = GrowthFacets['noteTypes'][number];
type AuthorFacetItem = GrowthFacets['authors'][number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_RE = /[\x00-\x1f\x7f]/g;
const MD_RE = /\.md/i;

export const BOARD_SEARCH_INDEX_DEFS = [
  { name: 'idx_reports_active_updated', table: 'reports' },
  { name: 'idx_reports_title_trgm', table: 'reports' },
  { name: 'idx_reports_summary_trgm', table: 'reports' },
  { name: 'idx_reports_content_trgm', table: 'reports' },
  { name: 'idx_tasks_active_updated', table: 'tasks' },
  { name: 'idx_tasks_title_trgm', table: 'tasks' },
  { name: 'idx_tasks_description_trgm', table: 'tasks' },
  { name: 'idx_skills_updated', table: 'skills' },
  { name: 'idx_skills_name_trgm', table: 'skills' },
  { name: 'idx_skill_versions_description_trgm', table: 'skill_versions' },
] as const;

export interface BoardSearchCoverageCompartment {
  compartment: 'reports' | 'tasks' | 'skills';
  readableCount: number;
  indexedCount: number | null;
  totalActiveCount?: number;
  coverageRatio?: number | null;
}

export interface BoardSearchCoverage {
  engine: 'pg_trgm';
  extensionInstalled: boolean;
  compartments: BoardSearchCoverageCompartment[];
  indexes?: Array<{ name: string; table: string; valid: boolean }>;
  overallCoverageRatio?: number | null;
}

export interface BoardOverviewKpis {
  reports: { active: number; archived?: number; pinned: number };
  tasks: { active: number; todo: number; inProgress: number; review: number; completed: number; stuck: number };
  projects: { active: number; archived?: number };
  skills: { total: number };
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
  kpis: BoardOverviewKpis;
  searchCoverage: BoardSearchCoverage;
  boardPublication: BoardPublicationStatus;
  growth: KnowledgeGrowthSeries;
}

export interface BoardGrowthFilterQuery extends KnowledgeGrowthFilterQuery {
  project?: string;
  kind?: string;
}

function safeBoardLabel(raw: unknown, fallback = 'Undisclosed'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(CONTROL_RE, ' ').replace(/[/\\]/g, ' ').trim();
  if (!cleaned || MD_RE.test(cleaned) || UUID_RE.test(cleaned)) return fallback;
  return cleaned.length > 120 ? cleaned.slice(0, 120).trim() : cleaned;
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcWeekStart(date: Date): Date {
  const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  // Match PostgreSQL DATE_TRUNC('week', ...): Monday = 1 .. Sunday = 0 -> 7
  const dow = copy.getUTCDay() === 0 ? 7 : copy.getUTCDay();
  copy.setUTCDate(copy.getUTCDate() - (dow - 1));
  return copy;
}

export function buildBucketKeys(windowDays: 30 | 90 | 365, granularity: 'day' | 'week', now: Date): {
  windowStartIso: string;
  bucketDates: string[];
} {
  const endDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const rawStart = new Date(endDay.getTime() - (windowDays - 1) * 86_400_000);
  const bucketDates: string[] = [];

  if (granularity === 'day') {
    for (let d = new Date(rawStart); d.getTime() <= endDay.getTime(); d.setUTCDate(d.getUTCDate() + 1)) {
      bucketDates.push(utcDayKey(d));
    }
    return { windowStartIso: rawStart.toISOString(), bucketDates };
  }

  const firstWeek = utcWeekStart(rawStart);
  const lastWeek = utcWeekStart(endDay);
  for (let d = new Date(firstWeek); d.getTime() <= lastWeek.getTime(); d.setUTCDate(d.getUTCDate() + 7)) {
    bucketDates.push(utcDayKey(d));
  }
  return { windowStartIso: firstWeek.toISOString(), bucketDates };
}

async function withBoardReadClient<T>(
  fn: (db: { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> }) => Promise<T>,
): Promise<T> {
  const client: PoolClient | undefined = typeof pool.connect === 'function' ? await pool.connect() : undefined;
  if (!client || typeof client.query !== 'function') {
    return fn(pool);
  }
  let broken: Error | undefined;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL jit = off');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollback) {
      broken = rollback instanceof Error ? rollback : new Error('BOARD_STATS_CONNECTION_BROKEN');
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

function reportVisibilityClause(
  req: AuthRequest,
  params: unknown[],
  preRenderedTaskScope?: { from: string; sql: string },
): {
  ctes: string[];
  from: string;
  whereSql: string;
  searchableActiveSql: string;
} {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const holdsRoot = scopesSatisfy(actor.scopes ?? null, ROOT_SCOPE);
  const reportScope = authorizedListScope(req, 'report', 'read');
  const reportCondition = reportScope.render(params.length + 1);
  params.push(...reportCondition.params);

  let taskCtes: string[] = [];
  let taskFrom: string;
  let taskSql: string;
  if (preRenderedTaskScope) {
    taskFrom = preRenderedTaskScope.from;
    taskSql = preRenderedTaskScope.sql;
  } else {
    const taskScope = authorizedListScope(req, 'task', 'read');
    if (taskScope.renderWithCtes) {
      const rendered = taskScope.renderWithCtes(params.length + 1);
      taskCtes = rendered.ctes;
      taskFrom = rendered.from;
      taskSql = rendered.sql;
      params.push(...rendered.params);
    } else {
      const rendered = taskScope.render(params.length + 1);
      taskFrom = taskScope.from;
      taskSql = rendered.sql;
      params.push(...rendered.params);
    }
  }

  let assignedOnlySql = 'TRUE';
  if (!holdsRoot) {
    params.push(actor.principalId ?? null);
    const principalParam = `$${params.length}`;
    assignedOnlySql = `(
      NOT COALESCE(r.auto_promoted, FALSE)
      OR COALESCE(r.source_outpost_visibility_tier, '') <> 'assigned-only'
      OR (r.source_task_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM task_assignments ta
             WHERE ta.task_id = r.source_task_id
               AND ${principalParam}::uuid IN (ta.claimant_principal_id, ta.shepherd_principal_id, ta.verifier_principal_id)))
    )`;
  }

  const whereSql = `
    r.deleted_at IS NULL
    AND r.status <> 'deleted'
    AND ${reportCondition.sql}
    AND (
      NOT COALESCE(r.auto_promoted, FALSE)
      OR (r.source_task_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${taskFrom}
             WHERE t.id = r.source_task_id AND ${taskSql}))
    )
    AND ${assignedOnlySql}
  `;

  const searchableActiveSql = `
    ${whereSql}
    AND (r.project_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM projects archived_proj
       WHERE archived_proj.id = r.project_id AND archived_proj.status = 'archived'
    ))
  `;

  return { ctes: taskCtes, from: reportScope.from, whereSql, searchableActiveSql };
}

export async function readBoardContentStatistics(
  req: AuthRequest,
  input: { audience: ContentStatisticsAudienceKind; growth?: BoardGrowthFilterQuery; now?: Date },
): Promise<BoardOverviewStats> {
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const scopes = actor.scopes ?? null;

  const canReports = boardCompartmentPermitted(scopes, 'reports');
  const canTasks = boardCompartmentPermitted(scopes, 'tasks');
  const canSkills = boardCompartmentPermitted(scopes, 'skills');
  const canProjects = scopesSatisfy(scopes, 'projects:read');

  const growthQuery: Partial<BoardGrowthFilterQuery> = input.growth ?? {};
  const windowDays: 30 | 90 | 365 =
    growthQuery.windowDays === 30 || growthQuery.windowDays === 365 ? growthQuery.windowDays : 90;
  const granularity: 'day' | 'week' = growthQuery.granularity === 'day' || growthQuery.granularity === 'week'
    ? growthQuery.granularity
    : (windowDays === 30 ? 'day' : 'week');
  const now = input.now ?? new Date();
  const { windowStartIso, bucketDates } = buildBucketKeys(windowDays, granularity, now);

  return withBoardReadClient(async (db) => {
  // 1. Report KPIs + searchable active count
  let reportsActive = 0;
  let reportsArchived = 0;
  let reportsPinned = 0;
  let reportsSearchable = 0;
  if (canReports) {
    const rParams: unknown[] = [];
    const vis = reportVisibilityClause(req, rParams);
    const rWith = vis.ctes.length > 0 ? `WITH ${vis.ctes.join(',\n')}\n` : '';
    const rRes = await db.query(
      `${rWith}SELECT
         COUNT(*) FILTER (WHERE r.status = 'active')::int AS active_count,
         COUNT(*) FILTER (WHERE r.status = 'archived')::int AS archived_count,
         COUNT(*) FILTER (WHERE r.status = 'active' AND COALESCE(r.pinned, FALSE))::int AS pinned_count,
         COUNT(*) FILTER (
           WHERE (r.project_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM projects archived_proj
              WHERE archived_proj.id = r.project_id AND archived_proj.status = 'archived'
           ))
         )::int AS searchable_count
         FROM ${vis.from}
        WHERE ${vis.whereSql}`,
      rParams,
    );
    const rr = rRes.rows?.[0] ?? {};
    reportsActive = num(rr.active_count);
    reportsArchived = num(rr.archived_count);
    reportsPinned = num(rr.pinned_count);
    reportsSearchable = num(rr.searchable_count);
  }

  // 2. Task KPIs + searchable active count
  let tasksActive = 0;
  let tasksTodo = 0;
  let tasksInProgress = 0;
  let tasksReview = 0;
  let tasksCompleted = 0;
  let tasksStuck = 0;
  let tasksSearchable = 0;
  if (canTasks) {
    const tScope = authorizedListScope(req, 'task', 'read');
    const tParams: unknown[] = [];
    let tWith = '';
    let tFrom = tScope.from;
    let tSql = '';
    if (tScope.renderWithCtes) {
      const cte = tScope.renderWithCtes(1);
      tWith = cte.ctes.length > 0 ? `WITH ${cte.ctes.join(',\n')}\n` : '';
      tFrom = cte.from;
      tSql = cte.sql;
      tParams.push(...cte.params);
    } else {
      const rendered = tScope.render(1);
      tSql = rendered.sql;
      tParams.push(...rendered.params);
    }
    const tRes = await db.query(
      `${tWith}SELECT
         COUNT(*) FILTER (WHERE t.archived_at IS NULL AND t.status <> 'archived')::int AS active_count,
         COUNT(*) FILTER (WHERE t.archived_at IS NULL AND t.status IN ('todo', 'ideas'))::int AS todo_count,
         COUNT(*) FILTER (WHERE t.archived_at IS NULL AND t.status = 'in-progress')::int AS in_progress_count,
         COUNT(*) FILTER (WHERE t.archived_at IS NULL AND t.status = 'review')::int AS review_count,
         COUNT(*) FILTER (WHERE t.archived_at IS NULL AND t.status = 'completed')::int AS completed_count,
         COUNT(*) FILTER (WHERE t.archived_at IS NULL AND t.status = 'stuck')::int AS stuck_count,
         COUNT(*) FILTER (
           WHERE t.archived_at IS NULL
             AND (t.project_id IS NULL OR NOT EXISTS (
               SELECT 1 FROM projects archived_proj
                WHERE archived_proj.id = t.project_id AND archived_proj.status = 'archived'
             ))
         )::int AS searchable_count
         FROM ${tFrom}
        WHERE ${tSql}`,
      tParams,
    );
    const tr = tRes.rows?.[0] ?? {};
    tasksActive = num(tr.active_count);
    tasksTodo = num(tr.todo_count);
    tasksInProgress = num(tr.in_progress_count);
    tasksReview = num(tr.review_count);
    tasksCompleted = num(tr.completed_count);
    tasksStuck = num(tr.stuck_count);
    tasksSearchable = num(tr.searchable_count);
  }

  // 3. Project KPIs
  let projectsActive = 0;
  let projectsArchived = 0;
  if (canProjects) {
    const pScope = authorizedListScope(req, 'project', 'read');
    const pParams: unknown[] = [];
    const pCond = pScope.render(1);
    pParams.push(...pCond.params);
    const pRes = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE p.status = 'active')::int AS active_count,
         COUNT(*) FILTER (WHERE p.status = 'archived')::int AS archived_count
         FROM ${pScope.from}
        WHERE ${pCond.sql}`,
      pParams,
    );
    const pr = pRes.rows?.[0] ?? {};
    projectsActive = num(pr.active_count);
    projectsArchived = num(pr.archived_count);
  }

  // 4. Skill KPIs + searchable published skills
  let skillsTotal = 0;
  let skillsSearchable = 0;
  if (canSkills) {
    const sScope = authorizedListScope(req, 'skill', 'read');
    const sParams: unknown[] = [];
    const sCond = sScope.render(1);
    sParams.push(...sCond.params);
    const sRes = await db.query(
      `SELECT
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE s.current_published_version_id IS NOT NULL)::int AS searchable_count
         FROM ${sScope.from}
        WHERE ${sCond.sql}`,
      sParams,
    );
    const sr = sRes.rows?.[0] ?? {};
    skillsTotal = num(sr.total_count);
    skillsSearchable = num(sr.searchable_count);
  }

  // 5. Search-index coverage (pg_trgm + 213_knowledge_board_search_indexes, Q8 split)
  const extRes = await db.query(
    `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS has_trgm`,
  );
  const extensionInstalled = Boolean(extRes.rows?.[0]?.has_trgm);

  let searchCoverage: BoardSearchCoverage;
  if (input.audience === 'estate') {
    const idxNames = BOARD_SEARCH_INDEX_DEFS.map((d) => d.name);
    const idxRes = await db.query(
      `SELECT c.relname AS name, i.indisvalid AS valid
         FROM pg_class c
         JOIN pg_index i ON i.indexrelid = c.oid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = ANY($1::text[])`,
      [idxNames],
    );
    const validByName = new Map<string, boolean>();
    for (const row of idxRes.rows ?? []) {
      validByName.set(String(row.name), Boolean(row.valid));
    }
    const indexes = BOARD_SEARCH_INDEX_DEFS.map((def) => ({
      name: def.name,
      table: def.table,
      valid: validByName.get(def.name) === true,
    }));

    const reportsAllValid = extensionInstalled && indexes.filter((i) => i.table === 'reports').every((i) => i.valid);
    const tasksAllValid = extensionInstalled && indexes.filter((i) => i.table === 'tasks').every((i) => i.valid);
    const skillsAllValid = extensionInstalled && indexes
      .filter((i) => i.table === 'skills' || i.table === 'skill_versions')
      .every((i) => i.valid);

    const activeTotalsRes = await db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM reports r
           WHERE r.deleted_at IS NULL AND r.status <> 'deleted'
             AND (r.project_id IS NULL OR NOT EXISTS (
               SELECT 1 FROM projects ap WHERE ap.id = r.project_id AND ap.status = 'archived'
             ))) AS total_reports,
         (SELECT COUNT(*)::int FROM tasks t
           WHERE t.archived_at IS NULL
             AND (t.project_id IS NULL OR NOT EXISTS (
               SELECT 1 FROM projects ap WHERE ap.id = t.project_id AND ap.status = 'archived'
             ))) AS total_tasks,
         (SELECT COUNT(*)::int FROM skills sk
           WHERE sk.current_published_version_id IS NOT NULL) AS total_skills`,
    );
    const tot = activeTotalsRes.rows?.[0] ?? {};
    const totalReports = num(tot.total_reports);
    const totalTasks = num(tot.total_tasks);
    const totalSkills = num(tot.total_skills);

    const indexedReports = reportsAllValid ? totalReports : 0;
    const indexedTasks = tasksAllValid ? totalTasks : 0;
    const indexedSkills = skillsAllValid ? totalSkills : 0;
    const totalActiveAll = totalReports + totalTasks + totalSkills;
    const totalIndexedAll = indexedReports + indexedTasks + indexedSkills;

    searchCoverage = {
      engine: 'pg_trgm',
      extensionInstalled,
      compartments: [
        {
          compartment: 'reports',
          readableCount: reportsSearchable,
          indexedCount: indexedReports,
          totalActiveCount: totalReports,
          coverageRatio: totalReports > 0 ? indexedReports / totalReports : (reportsAllValid ? 1 : 0),
        },
        {
          compartment: 'tasks',
          readableCount: tasksSearchable,
          indexedCount: indexedTasks,
          totalActiveCount: totalTasks,
          coverageRatio: totalTasks > 0 ? indexedTasks / totalTasks : (tasksAllValid ? 1 : 0),
        },
        {
          compartment: 'skills',
          readableCount: skillsSearchable,
          indexedCount: indexedSkills,
          totalActiveCount: totalSkills,
          coverageRatio: totalSkills > 0 ? indexedSkills / totalSkills : (skillsAllValid ? 1 : 0),
        },
      ],
      indexes,
      overallCoverageRatio: totalActiveAll > 0
        ? totalIndexedAll / totalActiveAll
        : (reportsAllValid && tasksAllValid && skillsAllValid ? 1 : 0),
    };
  } else {
    // Non-admin (`own`) view: strictly readable counts, ZERO pg_index or estate totals.
    searchCoverage = {
      engine: 'pg_trgm',
      extensionInstalled,
      compartments: [
        { compartment: 'reports', readableCount: reportsSearchable, indexedCount: extensionInstalled ? reportsSearchable : 0 },
        { compartment: 'tasks', readableCount: tasksSearchable, indexedCount: extensionInstalled ? tasksSearchable : 0 },
        { compartment: 'skills', readableCount: skillsSearchable, indexedCount: extensionInstalled ? skillsSearchable : 0 },
      ],
    };
  }

  // 6. Growth series & faceted breakdowns (Project | Type | Author) across readable Reports, Tasks, Projects
  const filterProject = growthQuery.project ?? growthQuery.compartment;
  const filterKind = growthQuery.kind ?? (
    growthQuery.noteType === 'report' || growthQuery.noteType === 'task' || growthQuery.noteType === 'project'
      ? growthQuery.noteType
      : growthQuery.noteType
        ? 'other_unknown'
        : undefined
  );
  const filterAuthor = growthQuery.author;

  const armSqls: string[] = [];
  const cteDefs: string[] = [];
  const gParams: unknown[] = [windowStartIso];

  let sharedTaskScope: { from: string; sql: string } | undefined;
  if (canReports || canTasks) {
    const tScope = authorizedListScope(req, 'task', 'read');
    if (tScope.renderWithCtes) {
      const cte = tScope.renderWithCtes(gParams.length + 1);
      cteDefs.push(...cte.ctes);
      gParams.push(...cte.params);
      sharedTaskScope = { from: cte.from, sql: cte.sql };
    } else {
      const rendered = tScope.render(gParams.length + 1);
      gParams.push(...rendered.params);
      sharedTaskScope = { from: tScope.from, sql: rendered.sql };
    }
  }

  if (canReports) {
    const rVis = reportVisibilityClause(req, gParams, sharedTaskScope);
    armSqls.push(`
      SELECT 'report'::text AS kind_key,
             r.created_at AS created_at,
             r.project_id::text AS project_key,
             COALESCE(rp.name, 'Unassigned') AS project_label,
             r.author_principal_id::text AS author_id,
             COALESCE(NULLIF(BTRIM(ap.display_name), ''), ap.handle, NULLIF(BTRIM(r.author), ''), 'Undisclosed') AS author_label
        FROM ${rVis.from}
        LEFT JOIN projects rp ON rp.id = r.project_id
        LEFT JOIN principals ap ON ap.id = r.author_principal_id
       WHERE ${rVis.whereSql}
         AND r.created_at IS NOT NULL
    `);
  }

  if (canTasks && sharedTaskScope) {
    armSqls.push(`
      SELECT 'task'::text AS kind_key,
             t.created_at AS created_at,
             t.project_id::text AS project_key,
             COALESCE(tp.name, 'Unassigned') AS project_label,
             t.creator_principal_id::text AS author_id,
             COALESCE(NULLIF(BTRIM(cp.display_name), ''), cp.handle, 'Undisclosed') AS author_label
        FROM ${sharedTaskScope.from}
        LEFT JOIN projects tp ON tp.id = t.project_id
        LEFT JOIN principals cp ON cp.id = t.creator_principal_id
       WHERE t.archived_at IS NULL
         AND ${sharedTaskScope.sql}
         AND t.created_at IS NOT NULL
    `);
  }

  if (canProjects) {
    const pScope = authorizedListScope(req, 'project', 'read');
    const pCond = pScope.render(gParams.length + 1);
    gParams.push(...pCond.params);
    armSqls.push(`
      SELECT 'project'::text AS kind_key,
             p.created_at AS created_at,
             p.id::text AS project_key,
             p.name AS project_label,
             p.owner_principal_id::text AS author_id,
             COALESCE(NULLIF(BTRIM(op.display_name), ''), op.handle, 'Undisclosed') AS author_label
        FROM ${pScope.from}
        LEFT JOIN principals op ON op.id = p.owner_principal_id
       WHERE ${pCond.sql}
         AND p.created_at IS NOT NULL
    `);
  }

  let priorBaselineTotal = 0;
  const bucketCounts = new Map<string, number>();
  const projectMap = new Map<string, { id?: string; label: string; count: number; windowNewCount: number }>();
  const kindMap = new Map<string, { label: string; count: number; windowNewCount: number }>();
  const authorMap = new Map<string, { id?: string; label: string; count: number; windowNewCount: number }>();

  if (armSqls.length > 0 && filterKind !== 'other_unknown') {
    const truncUnit = granularity === 'day' ? 'day' : 'week';
    const filterClauses: string[] = ['1=1'];
    if (filterKind) {
      gParams.push(filterKind);
      filterClauses.push(`u.kind_key = $${gParams.length}`);
    }
    if (filterProject) {
      if (filterProject === '__unassigned__') {
        filterClauses.push(`u.project_key IS NULL`);
      } else {
        gParams.push(filterProject.toLowerCase());
        filterClauses.push(`LOWER(COALESCE(u.project_key, '')) = $${gParams.length}`);
      }
    }
    if (filterAuthor) {
      if (filterAuthor === '__undisclosed__') {
        filterClauses.push(`u.author_id IS NULL AND u.author_label = 'Undisclosed'`);
      } else if (UUID_RE.test(filterAuthor)) {
        gParams.push(filterAuthor.toLowerCase());
        filterClauses.push(`LOWER(COALESCE(u.author_id, '')) = $${gParams.length}`);
      } else {
        gParams.push(filterAuthor);
        filterClauses.push(`(u.author_label = $${gParams.length} OR COALESCE(u.author_id, '') = $${gParams.length})`);
      }
    }

    const filterSql = filterClauses.join(' AND ');
    cteDefs.push(`readable_board AS MATERIALIZED (${armSqls.join(' UNION ALL ')})`);
    const unionCte = `WITH ${cteDefs.join(',\n')}`;

    const groupedRes = await db.query(
      `${unionCte}
       SELECT
         CASE
           WHEN GROUPING(gs.project_key) = 0 THEN 'project'
           WHEN GROUPING(gs.kind_key) = 0 THEN 'kind'
           WHEN GROUPING(gs.author_key) = 0 THEN 'author'
           WHEN GROUPING(gs.bucket_date) = 0 THEN 'bucket'
           ELSE 'baseline'
         END AS result_kind,
         gs.project_key,
         CASE WHEN GROUPING(gs.project_key) = 0 THEN MAX(u.project_label) ELSE NULL END AS project_label,
         gs.kind_key,
         gs.author_key,
         CASE WHEN GROUPING(gs.author_key) = 0 THEN MAX(u.author_id) ELSE NULL END AS author_id,
         CASE WHEN GROUPING(gs.author_key) = 0 THEN MAX(u.author_label) ELSE NULL END AS author_label,
         gs.bucket_date,
         COUNT(*) FILTER (WHERE (${filterSql}) AND u.created_at < $1::timestamptz)::int AS prior_baseline,
         COUNT(*) FILTER (WHERE (${filterSql}) AND u.created_at >= $1::timestamptz)::int AS new_count,
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE u.created_at >= $1::timestamptz)::int AS window_count
         FROM readable_board u
         CROSS JOIN LATERAL (
           SELECT
             COALESCE(LOWER(u.project_key), '__unassigned__') AS project_key,
             u.kind_key AS kind_key,
             COALESCE(LOWER(u.author_id), CASE WHEN u.author_label = 'Undisclosed' THEN '__undisclosed__' ELSE u.author_label END) AS author_key,
             CASE WHEN u.created_at >= $1::timestamptz
               THEN TO_CHAR(DATE_TRUNC('${truncUnit}', u.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')
               ELSE NULL
             END AS bucket_date
         ) gs
        GROUP BY GROUPING SETS (
          (gs.project_key),
          (gs.kind_key),
          (gs.author_key),
          (gs.bucket_date),
          ()
        )`,
      gParams,
    );

    const kindLabelMap: Record<string, string> = {
      report: 'Report',
      task: 'Task',
      project: 'Project',
    };
    const projectRows: Array<{ key: string; id?: string; label: string; count: number; windowNewCount: number }> = [];
    const kindRows: Array<{ key: string; label: string; count: number; windowNewCount: number }> = [];
    const authorRows: Array<{ key: string; id?: string; label: string; count: number; windowNewCount: number }> = [];

    for (const row of groupedRes.rows ?? []) {
      if (row.result_kind === 'baseline') {
        priorBaselineTotal += num(row.prior_baseline);
      } else if (row.result_kind === 'bucket' && row.bucket_date !== null && row.bucket_date !== undefined) {
        const key = String(row.bucket_date);
        bucketCounts.set(key, (bucketCounts.get(key) ?? 0) + num(row.new_count));
      } else if (row.result_kind === 'project') {
        const key = String(row.project_key ?? '__unassigned__');
        const label = key === '__unassigned__' ? 'Unassigned' : safeBoardLabel(row.project_label, 'Project');
        projectRows.push({
          key,
          ...(key !== '__unassigned__' && UUID_RE.test(key) ? { id: key } : {}),
          label,
          count: num(row.total_count),
          windowNewCount: num(row.window_count),
        });
      } else if (row.result_kind === 'kind') {
        const key = String(row.kind_key ?? '');
        if (!key) continue;
        kindRows.push({
          key,
          label: kindLabelMap[key] ?? safeBoardLabel(key, 'Object'),
          count: num(row.total_count),
          windowNewCount: num(row.window_count),
        });
      } else if (row.result_kind === 'author') {
        const key = String(row.author_key ?? '__undisclosed__');
        const label = key === '__undisclosed__' ? 'Undisclosed' : safeBoardLabel(row.author_label, 'Undisclosed');
        authorRows.push({
          key,
          ...(row.author_id && UUID_RE.test(String(row.author_id)) ? { id: String(row.author_id).toLowerCase() } : {}),
          label,
          count: num(row.total_count),
          windowNewCount: num(row.window_count),
        });
      }
    }

    for (const r of projectRows.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))) {
      projectMap.set(r.key, { ...(r.id ? { id: r.id } : {}), label: r.label, count: r.count, windowNewCount: r.windowNewCount });
    }
    for (const r of kindRows.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))) {
      kindMap.set(r.key, { label: r.label, count: r.count, windowNewCount: r.windowNewCount });
    }
    for (const r of authorRows.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))) {
      authorMap.set(r.key, { ...(r.id ? { id: r.id } : {}), label: r.label, count: r.count, windowNewCount: r.windowNewCount });
    }
  }

  let running = priorBaselineTotal;
  const buckets: KnowledgeGrowthBucket[] = bucketDates.map((dateStr) => {
    const added = bucketCounts.get(dateStr) ?? 0;
    running += added;
    return {
      bucketStart: dateStr,
      bucketDate: dateStr,
      newNotes: added,
      newDocuments: 0,
      newTotal: added,
      cumulativeNotes: running,
      cumulativeDocuments: 0,
      cumulativeTotal: running,
    };
  });

  const compartments: CompartmentFacetItem[] = [...projectMap.entries()].map(([key, item]) => ({
    id: item.id ?? key,
    key,
    label: item.label,
    count: item.count,
    windowNewCount: item.windowNewCount,
    kind: 'base',
  }));
  const noteTypes: NoteTypeFacetItem[] = [...kindMap.entries()].map(([key, item]) => ({
    key,
    label: item.label,
    count: item.count,
    windowNewCount: item.windowNewCount,
  }));
  const authors: AuthorFacetItem[] = [...authorMap.entries()].map(([key, item]) => ({
    key,
    ...(item.id ? { id: item.id } : {}),
    label: item.label,
    displayName: item.label,
    count: item.count,
    windowNewCount: item.windowNewCount,
  }));

  return {
    available: true,
    kpis: {
      reports: {
        active: reportsActive,
        ...(input.audience === 'estate' ? { archived: reportsArchived } : {}),
        pinned: reportsPinned,
      },
      tasks: {
        active: tasksActive,
        todo: tasksTodo,
        inProgress: tasksInProgress,
        review: tasksReview,
        completed: tasksCompleted,
        stuck: tasksStuck,
      },
      projects: {
        active: projectsActive,
        ...(input.audience === 'estate' ? { archived: projectsArchived } : {}),
      },
      skills: {
        total: skillsTotal,
      },
    },
    searchCoverage,
    boardPublication: {
      enabled: false,
      state: 'off',
      contractTaskId: '778bb8e5-31af-48f7-a036-081325fed4af',
      designReportId: '21e3ecbe-cf28-4eeb-b437-44ce3db5ce49',
      lastSuccessfulSyncAt: null,
      pendingChanges: null,
      exclusionReasons: [
        'Board-to-RelayBrain v2 publication capability is off until Task 778bb8e5 authorization and isolated boundary rehearsal (Report 21e3ecbe) complete.',
        'Private, assignment-only, and ambiguously linked Board records remain excluded from shared project publication.',
      ],
      lastError: null,
      nextStep: 'Keep Board-to-RelayBrain publication off; authorize and rehearse the isolated project-inherited pilot in Task 778bb8e5.',
    },
    growth: {
      granularity,
      windowDays,
      priorBaselineTotal,
      buckets,
      facets: {
        compartments,
        noteTypes,
        authors,
      },
    },
  };
  });
}

