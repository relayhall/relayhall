/**
 * WHICH REPORTS THIS CALLER MAY SEE — one definition, every consumer.
 *
 * Three narrowings stand between the reports table and a response, and until
 * card 72258a60 only ONE surface ran all three. `GET /reports` composed them
 * inline; `GET /dashboard/summary` answered `reportCount` from
 * `SELECT COUNT(*) FROM reports`, over every Account's Reports, for every
 * caller. A count is a disclosure, so the two surfaces were not merely
 * inconsistent — the cheaper one was wrong.
 *
 * The repair is not a second copy of the three narrowings for the count. It is
 * this module: the list and the count call the SAME function, so they cannot
 * drift, and a fourth consumer gets the whole rule by importing one name.
 *
 * The three narrowings, in order:
 *
 *   1. the shared authorization predicate over `report` rows — the same
 *      `sqlCondition` `GET /reports/:id` runs;
 *   2. auto-promoted Reports whose SOURCE TASK the caller may not read (a
 *      promotion must not carry Task content across the boundary that
 *      conceals the Task);
 *   3. the `assigned-only` outpost tier, which additionally demands
 *      assignment membership (`TaskElementService.filterPromotedReports`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { authorizedListScope, filterAuthorizedResources } from '../middleware/sharedAuthorization';
import type { AuthorizationQueryable } from '../middleware/sharedAuthorization';
import type { AuthorizationListScope } from './AuthorizationRepository';
import { scopesSatisfy } from '../utils/scopeMap';
import { taskElementService } from './TaskElementService';
import { reportManager } from './ReportManager';
import type { ReportListVisibility } from './ReportManager';

/** The columns every narrowing above reads. Deliberately the SMALLEST shape
 * that answers the question, so the count can ask for it without paying for
 * report content. */
export interface ReportVisibilityRow {
  id: string;
  auto_promoted?: boolean;
  source_task_id?: string | null;
  source_outpost_visibility_tier?: string | null;
}

/** The actor shape the promoted-report tier check takes. An unresolved caller
 * gets a principal id that matches no row rather than a wildcard. */
export function promotedReportActor(req: AuthRequest): { principalId: string; handle: string; root: boolean } {
  if (!req.principal) {
    return {
      principalId: '00000000-0000-4000-8000-000000000000',
      handle: 'unresolved',
      root: false,
    };
  }
  return {
    principalId: req.principal.id,
    handle: req.principal.handle,
    root: scopesSatisfy(req.scopes, 'root'),
  };
}

/**
 * Row 2086773: THE REPORT NARROWING NEVER JIT-COMPILES.
 *
 * Narrowing 1 is one statement over every candidate Report, carrying the whole
 * shared predicate (the restricted-link guard included). Its ESTIMATED cost
 * grows with the Reports and the board, and on a seeded board it passes
 * PostgreSQL's default JIT thresholds: a non-administrator's list, search and
 * count then spent about 8 s compiling for a statement that runs in 0.1-0.4 s.
 * A database configured with `jit = off` never saw it; a default PostgreSQL (a
 * fresh or public install, CI) did. So the statement runs in its own READ ONLY
 * transaction with JIT off, transaction-scoped and never pool-global state, as
 * the Timeline, the board and product metrics, the Access Explorer and the
 * authority preview already do. The statement itself is unchanged.
 *
 * Only this read: a Task point decision still runs at the server's JIT posture
 * and keeps its estimate under `jit_above_cost` by its plan
 * (`authorizationPlannerCostLive`). `db` is a parameter so a test can run the
 * same executor on a connection that compiles everything
 * (`reportReadJitLive`).
 */
export function reportReadDatabase(db: { connect(): Promise<PoolClient> } = pool): AuthorizationQueryable {
  return {
    async query(text: string, params?: any[]): Promise<{ rows: any[] }> {
      const client = await db.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN READ ONLY');
        await client.query('SET LOCAL jit = off');
        const result = await client.query(text, params);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollback) {
          broken = rollback instanceof Error ? rollback : new Error('REPORT_READ_CONNECTION_BROKEN');
        }
        throw error;
      } finally {
        client.release(broken);
      }
    },
  };
}

/** The executor narrowing 1 runs on. */
export const reportRead: AuthorizationQueryable = reportReadDatabase();

/** Narrowing 2: a promotion is only as visible as the Task it was promoted
 * from. */
async function filterTaskScopedPromotions<T extends ReportVisibilityRow>(
  req: AuthRequest,
  reports: T[],
): Promise<T[]> {
  const sourceTaskIds = [...new Set(
    reports
      .filter((report) => report.auto_promoted && report.source_task_id)
      .map((report) => report.source_task_id as string),
  )];
  if (sourceTaskIds.length === 0) return reports;
  const visibleTaskIds = new Set(await filterAuthorizedResources(
    req,
    'read',
    sourceTaskIds,
    (taskId) => ({ type: 'task', id: taskId }),
  ));
  return reports.filter((report) =>
    !report.auto_promoted
    || (report.source_task_id ? visibleTaskIds.has(report.source_task_id) : false),
  );
}

/** Narrowings 2 and 3, for a caller whose POINT authorization the shared
 * middleware has already decided (`GET /reports/:id`). */
export async function filterVisiblePromotions<T extends ReportVisibilityRow>(
  req: AuthRequest,
  reports: T[],
): Promise<T[]> {
  const taskScoped = await filterTaskScopedPromotions(req, reports);
  return taskElementService.filterPromotedReports(taskScoped, promotedReportActor(req));
}

/** All three narrowings, for a collection. */
export async function filterVisibleReports<T extends ReportVisibilityRow>(
  req: AuthRequest,
  reports: T[],
): Promise<T[]> {
  const authorized = await filterAuthorizedResources(
    req,
    'read',
    reports,
    (report) => ({ type: 'report', id: report.id }),
    reportRead,
  );
  return filterVisiblePromotions(req, authorized);
}

/**
 * Narrowings 2 and 3 (plus the soft-delete exclusion) as SQL conjuncts over the
 * Report row aliased `report`, for a read that must narrow IN THE QUERY: the
 * Timeline's report arm (card 5854f0d6, Notifications and Timeline design
 * section 4.5) pages with LIMIT, so a post-filter would return short pages.
 * Narrowing 1 is the shared predicate the caller renders beside this, from
 * `authorizedListScope(req, 'report', 'read')`.
 *
 * ONE builder, the same rule as `filterVisiblePromotions`:
 *   - `r.deleted_at IS NULL` (the list and the point read both hide a
 *     soft-deleted Report);
 *   - narrowing 2: an auto-promoted Report only where its SOURCE TASK passes
 *     the shared task predicate (the task list scope, correlated);
 *   - narrowing 3: an auto-promoted `assigned-only` outpost Report only where
 *     the caller is the claimant, shepherd or verifier of its source Task's
 *     assignment; root is exempt, as `filterPromotedReports` is.
 * A live parity test (notificationsTimelineLive) proves this builder and
 * `filterVisibleReports` return the same id set for two Accounts over seeded
 * promoted, outpost and deleted Reports. `params` is the statement's parameter
 * list; the builder appends what it binds and never interpolates data.
 */
export function reportVisibilitySql(
  report: string,
  input: { taskScope: AuthorizationListScope<'task'>; principalId: string; root: boolean },
  params: unknown[],
  options: { lifecycle?: 'live-only' | 'caller-decides' } = {},
): string {
  const taskNarrowing = input.taskScope.render(params.length + 1);
  params.push(...taskNarrowing.params);
  params.push(input.principalId);
  const me = `$${params.length}`;
  const sourceTaskVisible = `EXISTS (SELECT 1 FROM ${input.taskScope.from}
             WHERE ${input.taskScope.id} = ${report}.source_task_id AND ${taskNarrowing.sql})`;
  const assigned = `EXISTS (SELECT 1 FROM task_assignments report_assignment
             WHERE report_assignment.task_id = ${report}.source_task_id
               AND ${me}::uuid IN (report_assignment.claimant_principal_id,
                 report_assignment.shepherd_principal_id, report_assignment.verifier_principal_id))`;
  const promotions = `
      AND (NOT COALESCE(${report}.auto_promoted, FALSE) OR ${sourceTaskVisible})
      AND (${input.root ? 'TRUE' : 'FALSE'}
        OR NOT (COALESCE(${report}.auto_promoted, FALSE)
          AND ${report}.source_outpost_visibility_tier IS NOT DISTINCT FROM 'assigned-only')
        OR ${assigned}))`;
  // `caller-decides` (E1191): the Reports list applies its own lifecycle
  // filter (`include_deleted`), exactly as it did before this conjunct; every
  // other reader keeps the soft-delete exclusion below.
  if (options.lifecycle === 'caller-decides') return `(TRUE${promotions}`;
  return `(${report}.deleted_at IS NULL${promotions}`;
}

/** `reportVisibilitySql`'s input for one request: the task list scope and the
 * promoted-report actor `filterVisiblePromotions` uses, never a second copy. */
export function reportVisibilityInput(req: AuthRequest): { taskScope: AuthorizationListScope<'task'>; principalId: string; root: boolean } {
  const promoted = promotedReportActor(req);
  return { taskScope: authorizedListScope(req, 'task', 'read'), principalId: promoted.principalId, root: promoted.root };
}

/**
 * ALL THREE NARROWINGS AS ONE CONJUNCT OF THE REPORTS LIST (E1191,
 * S-PERF-REPORTS), for `ReportManager.list` over `reports r`.
 *
 * Narrowing 1 is the shared report list scope (`authorizedListScope`, the
 * same `sqlCondition` that `filterAuthorizedResources` runs over candidate
 * ids), as an uncorrelated `r.id IN (SELECT …)`; narrowings 2 and 3 are
 * `reportVisibilitySql`, the builder the Timeline already pages with. The
 * list's own lifecycle filter (`include_deleted`) stays the list's.
 * `reportsListInQueryLive` proves, on a real PostgreSQL, that the list this
 * conjunct produces is the list `filterVisibleReports` produced, for six
 * principals and four filter shapes, and that concealment holds on every page.
 * The COUNT and the page run on `reportRead` (read only, JIT off).
 */
export function reportListVisibility(req: AuthRequest): ReportListVisibility {
  const scope = authorizedListScope(req, 'report', 'read');
  const input = reportVisibilityInput(req);
  return {
    executor: reportRead,
    conjunct(params: unknown[]): string {
      const narrowing = scope.render(params.length + 1);
      params.push(...narrowing.params);
      const promotions = reportVisibilitySql('r', input, params, { lifecycle: 'caller-decides' });
      return `(r.id IN (SELECT ${scope.id} FROM ${scope.from} WHERE ${narrowing.sql}) AND ${promotions})`;
    },
  };
}

/**
 * How many Reports this caller may see.
 *
 * It reads the id-and-provenance columns of every live Report and runs the
 * SAME three narrowings the list runs, rather than a COUNT with a predicate
 * hand-written to mean the same thing. Narrowings 2 and 3 are not expressible
 * as one conjunct without restating them in SQL, and a restatement is the
 * defect this module exists to prevent — so the count pays one bounded read
 * for the guarantee that it can never claim a Report the list would withhold.
 */
export async function countVisibleReports(req: AuthRequest): Promise<number> {
  const rows = await reportManager.listVisibilityRows();
  const visible = await filterVisibleReports(req, rows);
  return visible.length;
}
