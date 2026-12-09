/**
 * KNOWLEDGE SOURCE CANDIDATES, ADMITTED BEFORE THE CAP (card bb88d00b, item 5).
 *
 * `POST /knowledge-queries` bounds its candidate set at
 * `KNOWLEDGE_CANDIDATE_ROWS_MAX` (512) rows. The bound used to be taken over
 * EVERY knowledge-capable Service on the board, by slug, and only then were
 * the caller's limbs asked: (a) knowledge-capable, (b) visible under the shared
 * predicate, (c) covered by one of the caller's selectors. Past 512 sources
 * sorting ahead of a source the caller IS covered for, that source was never
 * selected: the answer depended on sources the caller is not admitted to
 * (page-before-hide). Here the bound counts ADMITTED sources: the candidate
 * rows are read in keyset batches (the board pseudo-source first, then by
 * slug, the same order as before) and each batch passes limbs (a)-(c) before
 * anything is counted (`admitThenPage`).
 *
 * Limbs (a)-(c) are the executor's own, asked with the same calls in the same
 * way (`filterAuthorizedResources` for (b); `selectorCoveredIds`, then its
 * project arm, for (c); `root` skips (c)). The executor still asks them again
 * over what this returns, so this can only ever remove rows it would have
 * removed. The returned rows are in slug order, as `loadCandidateRows`
 * returned them.
 *
 * This module is raced as one promise by the executor's request clock
 * (`clock.mustSettle(loadCandidateRows(...))`), exactly as the single query it
 * replaces was.
 */
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { KNOWLEDGE_BOARD_SOURCE_SLUG, isKnowledgeCapable } from './KnowledgeSourcePolicy';
import { KNOWLEDGE_CANDIDATE_ROWS_MAX } from './KnowledgeDeadline';
import { projectCoveredSourceFilter } from './KnowledgeProjectAccess';
import { ROOT_SCOPE } from '../utils/scopeMap';
import { admitThenPage } from '../utils/admitThenPage';

interface CandidateRow {
  id: string;
  slug: string;
  /** Whether this slug sorts before the board's under the database collation. */
  sorts_before_board?: boolean;
  knowledge_query_endpoint: string | null;
  descriptor?: { knowledgeSource?: unknown } | null;
}

/** Candidate rows read per batch: a fixed cost unit (card bb88d00b round 2). */
export const KNOWLEDGE_CANDIDATE_READ_BATCH = KNOWLEDGE_CANDIDATE_ROWS_MAX;
/**
 * The most candidate rows one query READS (card bb88d00b round 2, V-79): eight
 * batches. Past it, sources beyond the first 4,096 knowledge-capable Services
 * by slug are not considered for this caller; the bound is never answered.
 */
export const KNOWLEDGE_CANDIDATE_SCAN_MAX = KNOWLEDGE_CANDIDATE_READ_BATCH * 8;

/** Keyset position: 0 for the board pseudo-source, 1 for every other, then the slug. */
type Position = { rank: number; slug: string };

async function readCandidates(
  columns: string,
  actor: AuthorizationActor,
  projectFilter: { allowBoardSource: boolean; eligibleServiceIds: string[] },
  after: Position | null,
  limit: number,
): Promise<CandidateRow[]> {
  // V-85 [2087407]: evaluate read visibility, selector coverage, and K2
  // project coverage in SQL BEFORE LIMIT and KNOWLEDGE_CANDIDATE_SCAN_MAX so
  // uncovered/hidden sources ahead in slug order never exhaust the scan bound.
  const params: unknown[] = [KNOWLEDGE_BOARD_SOURCE_SLUG, limit, after?.rank ?? null, after?.slug ?? null];
  const readSql = authorizationRepository.admittedConjunct(actor, 'service', 'read', 's.id', params);
  const selectorSql = authorizationRepository.selectorAdmittedConjunct(actor, 'service', 'read', 's.id', params);
  params.push(projectFilter.allowBoardSource);
  const allowBoardParam = params.length;
  params.push(projectFilter.eligibleServiceIds);
  const projectIdsParam = params.length;

  const result = await pool.query(
    `SELECT ${columns}, (s.slug < $1) AS sorts_before_board
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.retired_at IS NULL
        AND s.status <> 'retired'
        AND (s.knowledge_query_endpoint IS NOT NULL OR s.slug = $1)
        AND ${readSql}
        AND (
          ${selectorSql}
          OR (
            s.status IN ('published', 'active')
            AND (($${allowBoardParam}::boolean AND s.slug = $1) OR s.id = ANY($${projectIdsParam}::uuid[]))
          )
        )
        AND ($3::int IS NULL OR ((s.slug <> $1)::int, s.slug) > ($3::int, $4::text))
      ORDER BY (s.slug <> $1), s.slug
      LIMIT $2`,
    params,
  );
  return result.rows as CandidateRow[];
}

/** Limbs (a)-(c), for one batch, in the batch's order. */
async function admitCandidates(req: AuthRequest, actor: AuthorizationActor, rows: CandidateRow[]): Promise<CandidateRow[]> {
  const capable = rows.filter((row) => isKnowledgeCapable(
    { slug: row.slug, knowledgeQueryEndpoint: row.knowledge_query_endpoint },
    (row.descriptor?.knowledgeSource ?? null) as never,
  ));
  if (capable.length === 0) return [];
  const visible = new Set((await filterAuthorizedResources(
    req, 'read', capable, (row) => ({ type: 'service', id: row.id }),
  )).map((row) => row.id));
  if (visible.size === 0) return [];
  let covered: Set<string>;
  if ((actor.scopes ?? []).includes(ROOT_SCOPE)) {
    covered = visible;
  } else {
    covered = await authorizationRepository.selectorCoveredIds(actor, 'service', [...visible]);
    const uncovered = [...visible].filter((id) => !covered.has(id));
    if (uncovered.length > 0) {
      const withProject = await authorizationRepository.selectorCoveredIds(
        actor, 'service', uncovered, 'read', undefined, { projectArm: true },
      );
      covered = new Set([...covered, ...withProject]);
    }
  }
  return capable.filter((row) => visible.has(row.id) && covered.has(row.id));
}

/**
 * Up to `KNOWLEDGE_CANDIDATE_ROWS_MAX` candidate rows THIS caller is admitted
 * to, in slug order. `columns` is the caller's SELECT list over `services s`
 * and its current descriptor version `v` (the executor names the dial trust
 * columns it needs; it must include `s.id`, `s.slug`,
 * `s.knowledge_query_endpoint` and `v.descriptor`).
 */
export async function loadAdmittedKnowledgeCandidates<R>(req: AuthRequest, actor: AuthorizationActor, columns: string): Promise<R[]> {
  const holdsRoot = (actor.scopes ?? []).includes(ROOT_SCOPE);
  const projectFilter = holdsRoot
    ? { allowBoardSource: false, eligibleServiceIds: [] }
    : await projectCoveredSourceFilter(actor);
  const page = await admitThenPage<CandidateRow, Position>({
    limit: KNOWLEDGE_CANDIDATE_ROWS_MAX,
    batchSize: KNOWLEDGE_CANDIDATE_READ_BATCH,
    maxRows: KNOWLEDGE_CANDIDATE_SCAN_MAX,
    after: null,
    fetch: (after, limit) => readCandidates(columns, actor, projectFilter, after, limit),
    key: (row) => ({ rank: row.slug === KNOWLEDGE_BOARD_SOURCE_SLUG ? 0 : 1, slug: row.slug }),
    admit: (rows) => admitCandidates(req, actor, rows),
  });
  // Slug order, as the single query's outer `ORDER BY c.slug` had it: the
  // rows after the board's are already in the database's slug order, so only
  // the board row moves, to after every slug the database sorts before it.
  const board = page.rows.filter((row) => row.slug === KNOWLEDGE_BOARD_SOURCE_SLUG);
  const rest = page.rows.filter((row) => row.slug !== KNOWLEDGE_BOARD_SOURCE_SLUG);
  const before = rest.filter((row) => row.sorts_before_board === true);
  const after = rest.filter((row) => row.sorts_before_board !== true);
  return [...before, ...board, ...after].map(({ sorts_before_board: _ignored, ...row }) => row) as unknown as R[];
}
