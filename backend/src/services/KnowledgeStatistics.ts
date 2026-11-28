/**
 * KnowledgeStatistics.ts — the status panel's RECORDED FIGURES (F14 Knowledge
 * pages, design ratified as E497, slice F14-3c; design sections 3.1 and 3.4,
 * choice C8): queries per day, and the share of requests each source answered.
 *
 * The producer is the core's own search and get audit, exactly as the
 * reachability read of slice F14-3a (`KnowledgeSourceStatus.ts`), and the
 * outcome classes are THAT module's SQL, imported, never restated:
 *
 *   reached          search `answered` without `invalidResults`; get `ok`,
 *                    `not_modified`, `content_changed`
 *   sourceFailure    search `timedOut`, `unavailable`, `answered` WITH
 *                    `invalidResults`; get `transport`, `source_response_invalid`
 *   refusedForCaller search `refusedBySource`; get `source_refused`: counted on
 *                    its own and NEVER in the share, so a refusal is not read as
 *                    an outage
 *   (not dialled)    search `skipped`, `refusedByPolicy`; get `not_authorized`
 *                    are not counted at all
 *
 * SHARE REACHED = reached / (reached + sourceFailure), over searches and gets
 * together, inside the window; `null` when the source was not dialled at all
 * (never a zero, which would read as an outage).
 *
 * QUERIES PER DAY = the number of searches recorded per UTC day (one audit row
 * is one search, whatever it fanned out to), for each of the seven UTC days
 * ending today, today included and zero-filled.
 *
 * AGGREGATES ONLY. The SQL selects a day, a source id the caller may already
 * address, a class and a count: never `query_text`, `audit_ref`, a caller or
 * credential id, a compartment, `ref_sha256` or `resultCount`, and no time finer
 * than a day.
 *
 * THREE ARMS, chosen by the SERVER (routes/knowledgeStatistics.ts), never by a
 * request parameter; the answer names the first `estate` and the other two `own`.
 * The two own arms, their subtree walk and their caller filter are the ONE
 * definition in services/KnowledgeOwnAudience.ts, which the Sources tab's
 * per-source status read shares (owner ruling E574):
 *   estate     every row (root and administrator LOGIN sessions only)
 *   account    a login session's parentless Account (owner ruling E563): rows
 *              whose `caller_principal_id` is the Account itself or one of its
 *              own Connectors and Agents, read from the stored principal chain
 *              (`accountSubtreeSql`): the Account, the principals whose parent
 *              it is, and theirs, to the chain's depth bound. Never a principal
 *              under another Account, never one it does not parent.
 *   principal  only rows whose `caller_principal_id` is the caller's OWN
 *              principal (every rh_ bearer's own Connector or Agent, never its
 *              Account's, parent's or siblings')
 *
 * COST, STATED: both search statements scan the window by
 * `idx_knowledge_search_audit_order` (occurred_at DESC), the own arms narrowed by
 * `idx_knowledge_search_audit_caller`; the get statement uses
 * `idx_knowledge_get_audit_order` or `idx_knowledge_get_audit_source`. The
 * account arm's subtree is a bounded walk of `principals` by primary key and
 * parent (at most three levels). No migration and no new index.
 *
 * The figures are "as recorded by the core": a search whose audit write failed
 * is not counted (KnowledgeAuditService, "WHY A FAILED AUDIT WRITE DOES NOT FAIL
 * THE REQUEST").
 */
import { pool } from '../db/connection';
import { GET_CLASS_SQL, SEARCH_CLASS_SQL, STATUS_RECORDED_NOTE, type StatusClass } from './KnowledgeSourceStatus';
import { callerFilterSql, ownAudienceParam, type CallerArm, type OwnAudience } from './KnowledgeOwnAudience';

export { ACCOUNT_SUBTREE_DEPTH, accountSubtreeSql, callerFilterSql } from './KnowledgeOwnAudience';

export const STATISTICS_SCHEMA = 'rh.knowledge.statistics/1';
export const STATISTICS_WINDOW_DAYS = 7;
export const STATISTICS_TIME_ZONE = 'UTC';

export type StatisticsAudience = { kind: 'estate' } | OwnAudience;
export type StatisticsArm = CallerArm;

/** One source the caller may already address, as its own list read named it. */
export interface StatisticsSource {
  id: string;
  name: string;
  inProcess: boolean;
}

export interface ClassCounts {
  searches: number;
  gets: number;
}

export interface SourceStatistics {
  sourceId: string;
  name: string;
  inProcess: boolean;
  reached: ClassCounts;
  sourceFailure: ClassCounts;
  refusedForCaller: ClassCounts;
  /** reached / (reached + sourceFailure), rounded to four places; null when nothing was dialled. */
  shareReached: number | null;
}

export interface KnowledgeStatistics {
  schemaVersion: typeof STATISTICS_SCHEMA;
  audience: 'estate' | 'own';
  windowDays: typeof STATISTICS_WINDOW_DAYS;
  timeZone: typeof STATISTICS_TIME_ZONE;
  /** Midnight UTC of the first day of the window. */
  windowStart: string;
  recordedBy: string;
  days: Array<{ date: string; queries: number }>;
  sources: SourceStatistics[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of the window's first day: today and the six days before it. */
export function statisticsWindowStart(now: Date): Date {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(today - (STATISTICS_WINDOW_DAYS - 1) * DAY_MS);
}

/*
 * Every statement is bounded on BOTH sides: from midnight UTC of the window's
 * first day ($1) up to the moment of the read ($2), so a row dated in the
 * future is counted nowhere (not per source while it is absent per day).
 */

/** Searches per UTC day. $1 = window start; $2 = now; $3 = the caller's own principal (own arms). */
export function queriesPerDaySql(arm: StatisticsArm): string {
  return `SELECT to_char(a.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS n
  FROM knowledge_search_audit a
 WHERE a.occurred_at >= $1
   AND a.occurred_at <= $2${callerFilterSql(arm, 'a.caller_principal_id', '$3')}
 GROUP BY 1`;
}

/** Search fan-out entries per addressable source and class. $1 = window start; $2 = now; $3 = source ids; $4 = own principal. */
export function sourceSearchSql(arm: StatisticsArm): string {
  return `SELECT lower(e->>'sourceId') AS source_id, ${SEARCH_CLASS_SQL} AS class, count(*)::int AS n
  FROM knowledge_search_audit a
  CROSS JOIN LATERAL jsonb_array_elements(a.fanout) AS e
 WHERE a.occurred_at >= $1
   AND a.occurred_at <= $2
   AND lower(e->>'sourceId') = ANY($3::text[])${callerFilterSql(arm, 'a.caller_principal_id', '$4')}
 GROUP BY 1, 2`;
}

/** Gets per addressable source and class. $1 = window start; $2 = now; $3 = source ids; $4 = own principal. */
export function sourceGetSql(arm: StatisticsArm): string {
  return `SELECT source_id::text AS source_id, ${GET_CLASS_SQL} AS class, count(*)::int AS n
  FROM knowledge_get_audit
 WHERE occurred_at >= $1
   AND occurred_at <= $2
   AND source_id = ANY($3::uuid[])${callerFilterSql(arm, 'caller_principal_id', '$4')}
 GROUP BY 1, 2`;
}

const CLASSES: readonly StatusClass[] = ['reached', 'sourceFailure', 'refusedForCaller'];

/** reached / (reached + sourceFailure); a refusal is never in the denominator. */
export function shareReached(reached: ClassCounts, failure: ClassCounts): number | null {
  const ok = reached.searches + reached.gets;
  const dialled = ok + failure.searches + failure.gets;
  if (dialled === 0) return null;
  return Math.round((ok / dialled) * 10_000) / 10_000;
}

type Row = { source_id?: unknown; class?: unknown; n?: unknown; day?: unknown };

export async function readKnowledgeStatistics(
  sources: readonly StatisticsSource[],
  audience: StatisticsAudience,
  now: Date = new Date(),
): Promise<KnowledgeStatistics> {
  const since = statisticsWindowStart(now);
  const arm = audience.kind;
  const own = arm !== 'estate';
  const ownParam = audience.kind === 'estate' ? [] : [ownAudienceParam(audience)];
  const ids = [...new Set(sources.map((source) => source.id.toLowerCase()))];
  const [perDay, searches, gets] = await Promise.all([
    pool.query(queriesPerDaySql(arm), [since, now, ...ownParam]),
    ids.length ? pool.query(sourceSearchSql(arm), [since, now, ids, ...ownParam]) : Promise.resolve({ rows: [] as Row[] }),
    ids.length ? pool.query(sourceGetSql(arm), [since, now, ids, ...ownParam]) : Promise.resolve({ rows: [] as Row[] }),
  ]);

  const byDay = new Map<string, number>();
  for (const row of perDay.rows as Row[]) byDay.set(String(row.day), Number(row.n) || 0);
  const days = Array.from({ length: STATISTICS_WINDOW_DAYS }, (_, i) => {
    const date = new Date(since.getTime() + i * DAY_MS).toISOString().slice(0, 10);
    return { date, queries: byDay.get(date) ?? 0 };
  });

  const counts = new Map<string, Record<StatusClass, ClassCounts>>();
  for (const id of ids) {
    counts.set(id, { reached: { searches: 0, gets: 0 }, sourceFailure: { searches: 0, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 } });
  }
  const fold = (rows: Row[], kind: keyof ClassCounts) => {
    for (const row of rows) {
      const figures = counts.get(String(row.source_id ?? '').toLowerCase());
      if (!figures || !CLASSES.includes(row.class as StatusClass)) continue;
      figures[row.class as StatusClass][kind] += Number(row.n) || 0;
    }
  };
  fold(searches.rows as Row[], 'searches');
  fold(gets.rows as Row[], 'gets');

  const seen = new Set<string>();
  const perSource: SourceStatistics[] = [];
  for (const source of sources) {
    const id = source.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const figures = counts.get(id)!;
    perSource.push({
      sourceId: source.id,
      name: source.name,
      inProcess: source.inProcess === true,
      reached: figures.reached,
      sourceFailure: figures.sourceFailure,
      refusedForCaller: figures.refusedForCaller,
      shareReached: shareReached(figures.reached, figures.sourceFailure),
    });
  }

  return {
    schemaVersion: STATISTICS_SCHEMA,
    audience: own ? 'own' : 'estate',
    windowDays: STATISTICS_WINDOW_DAYS,
    timeZone: STATISTICS_TIME_ZONE,
    windowStart: since.toISOString(),
    recordedBy: STATUS_RECORDED_NOTE,
    days,
    sources: perSource,
  };
}
