/**
 * KnowledgeSourceStatus.ts — a knowledge source's REACHABILITY, as the core
 * itself recorded it (F14 Knowledge pages, design ratified as E497, slice
 * F14-3a; design section 3.1 and choice C8).
 *
 * The producer is the core's own search and get audit, never a probe of the
 * source and never a view inside the source (a content-derived view is the
 * source's own, through its Guardian). It reads `knowledge_search_audit.fanout`
 * and `knowledge_get_audit` over the last seven days and returns AGGREGATES
 * ONLY: counts per outcome class and the time of the newest row of each class.
 * Not one row field leaves this module: never `query_text`, `audit_ref`, a
 * caller or credential id, a compartment, `ref_sha256` or `resultCount`. The
 * SQL below selects only the class, a count and a maximum time, so there is
 * nothing for a caller to widen.
 *
 * OUTCOME CLASSES (section 3.1):
 *   reached          search `answered` without `invalidResults`; get `ok`,
 *                    `not_modified`, `content_changed`
 *   sourceFailure    search `timedOut`, `unavailable`, `answered` WITH
 *                    `invalidResults`; get `transport`, `source_response_invalid`
 *   refusedForCaller search `refusedBySource`; get `source_refused`; a separate
 *                    count, never read as an outage
 *   (not dialled)    search `skipped`, `refusedByPolicy`; get `not_authorized`
 *                    are not counted and not shown
 *
 * THREE ARMS, chosen by the SERVER (routes/knowledgeSourcePages.ts) and never
 * by a request parameter; the answer names the first `estate` and the other
 * two `own`:
 *   estate     every row of the source (root and administrator login sessions)
 *   account    a login session of a parentless Account (owner ruling E574,
 *              following E563): rows whose `caller_principal_id` is the Account
 *              itself or one of its own Connectors and Agents, past ones
 *              included (E575)
 *   principal  a session that resolved to a parented principal: only the rows
 *              its own principal wrote
 * The two own arms and their subtree walk are the ONE definition in
 * services/KnowledgeOwnAudience.ts, shared with the recorded figures.
 *
 * COST, STATED: the search arm scans the seven-day window by
 * `idx_knowledge_search_audit_order` (occurred_at DESC) and unpacks `fanout`;
 * the get arm uses `idx_knowledge_get_audit_source` (source_id, occurred_at
 * DESC) plus, for the own arms, a filter on `caller_principal_id` (the account
 * arm's subtree is a bounded walk of `principals` by primary key and parent, at
 * most three levels). No migration
 * and no new index (a GIN index on `fanout` would need a named, reserved
 * migration and is not chosen).
 *
 * The figures are "as recorded by the core": a search whose audit write failed
 * is not counted (KnowledgeAuditService, "WHY A FAILED AUDIT WRITE DOES NOT
 * FAIL THE REQUEST").
 */
import { pool } from '../db/connection';
import { readLifecyclePinStatusView, type LifecyclePinStatusView } from './KnowledgeLifecycleExporter';
import { callerFilterSql, ownAudienceParam, type CallerArm, type OwnAudience } from './KnowledgeOwnAudience';

export const STATUS_SCHEMA = 'rh.knowledge-source.status/1';
export const STATUS_WINDOW_DAYS = 7;
export const STATUS_RECORDED_NOTE = 'As recorded by the core; a search whose audit write failed is not counted.';

export type StatusClass = 'reached' | 'sourceFailure' | 'refusedForCaller';
export const STATUS_CLASSES: readonly StatusClass[] = ['reached', 'sourceFailure', 'refusedForCaller'];

export type StatusAudience = { kind: 'estate' } | OwnAudience;

export interface ClassFigures {
  searches: number;
  gets: number;
  /** The time of the newest recorded row of this class inside the window, or null. */
  lastAt: string | null;
}

export interface SourceStatus {
  schemaVersion: typeof STATUS_SCHEMA;
  sourceId: string;
  /** `estate`: every caller's rows. `own`: the viewer's own searches (an Account's with its own Connectors' and Agents'). */
  audience: 'estate' | 'own';
  windowDays: typeof STATUS_WINDOW_DAYS;
  windowStart: string;
  recordedBy: string;
  reached: ClassFigures;
  sourceFailure: ClassFigures;
  refusedForCaller: ClassFigures;
  lifecyclePin: LifecyclePinStatusView;
}

/** The search-side class of one fan-out entry, in SQL; NULL = not counted. */
export const SEARCH_CLASS_SQL = `CASE
         WHEN e->>'outcome' = 'answered' AND COALESCE(e->>'invalidResults', 'false') <> 'true' THEN 'reached'
         WHEN e->>'outcome' = 'answered' THEN 'sourceFailure'
         WHEN e->>'outcome' IN ('timedOut', 'unavailable') THEN 'sourceFailure'
         WHEN e->>'outcome' = 'refusedBySource' THEN 'refusedForCaller'
       END`;

/** The get-side class of one audit row's outcome, in SQL; NULL = not counted. */
export const GET_CLASS_SQL = `CASE
         WHEN outcome IN ('ok', 'not_modified', 'content_changed') THEN 'reached'
         WHEN outcome IN ('transport', 'source_response_invalid') THEN 'sourceFailure'
         WHEN outcome = 'source_refused' THEN 'refusedForCaller'
       END`;

/** The search figures of one source. $1 = source id; $2 = window start; $3 = the own arm's principal. */
export function searchStatusSql(arm: CallerArm): string {
  return `SELECT ${SEARCH_CLASS_SQL} AS class, count(*)::int AS n, max(a.occurred_at) AS last_at
  FROM knowledge_search_audit a
  CROSS JOIN LATERAL jsonb_array_elements(a.fanout) AS e
 WHERE a.occurred_at >= $2
   AND e->>'sourceId' = $1${callerFilterSql(arm, 'a.caller_principal_id', '$3')}
 GROUP BY 1`;
}

/** The get figures of one source. $1 = source id; $2 = window start; $3 = the own arm's principal. */
export function getStatusSql(arm: CallerArm): string {
  return `SELECT ${GET_CLASS_SQL} AS class, count(*)::int AS n, max(occurred_at) AS last_at
  FROM knowledge_get_audit
 WHERE source_id = $1
   AND occurred_at >= $2${callerFilterSql(arm, 'caller_principal_id', '$3')}
 GROUP BY 1`;
}

const empty = (): ClassFigures => ({ searches: 0, gets: 0, lastAt: null });

function fold(figures: ClassFigures, kind: 'searches' | 'gets', rows: Array<{ class: unknown; n: unknown; last_at: unknown }>,
  cls: StatusClass): void {
  for (const row of rows) {
    if (row.class !== cls) continue;
    figures[kind] += Number(row.n) || 0;
    if (row.last_at) {
      const at = new Date(row.last_at as string | Date).toISOString();
      if (figures.lastAt === null || at > figures.lastAt) figures.lastAt = at;
    }
  }
}

export async function readSourceStatus(
  sourceId: string,
  audience: StatusAudience,
  now: Date = new Date(),
): Promise<SourceStatus> {
  const since = new Date(now.getTime() - STATUS_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const own = audience.kind !== 'estate';
  const params = audience.kind === 'estate' ? [sourceId, since] : [sourceId, since, ownAudienceParam(audience)];
  const [search, gets] = await Promise.all([
    pool.query(searchStatusSql(audience.kind), params),
    pool.query(getStatusSql(audience.kind), params),
  ]);
  const status: SourceStatus = {
    schemaVersion: STATUS_SCHEMA,
    sourceId,
    audience: own ? 'own' : 'estate',
    windowDays: STATUS_WINDOW_DAYS,
    windowStart: since.toISOString(),
    recordedBy: STATUS_RECORDED_NOTE,
    reached: empty(),
    sourceFailure: empty(),
    refusedForCaller: empty(),
    lifecyclePin: readLifecyclePinStatusView(sourceId, now),
  };
  for (const cls of STATUS_CLASSES) {
    fold(status[cls], 'searches', search.rows, cls);
    fold(status[cls], 'gets', gets.rows, cls);
  }
  return status;
}
