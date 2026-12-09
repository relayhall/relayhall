/**
 * ADMIT, THEN PAGE (card bb88d00b, the page-before-hide class).
 *
 * The binding rule: no count, total, flag, cursor, ordering or bound a list
 * answers with may depend on rows the caller is not admitted to. A list that
 * cuts its window (`LIMIT n`) FIRST and narrows by authorization AFTERWARDS
 * breaks it twice: hidden rows that sort first use up the window, so the page
 * comes back short (and an agent misses rows it CAN read), and whatever the
 * list derives from the window (`truncated`, `nextCursor`, `hasMore`) is a
 * statement about the hidden rows.
 *
 * Two shapes repair it, and every list in the class uses one of them:
 *
 *   1. The read predicate IN THE QUERY, before ORDER BY / LIMIT, where the
 *      admission is the shared SQL predicate: `admittedBy` in
 *      `AuthorizationRepository` (the `AuthorizationListScope` the board and
 *      `GET /tasks` already page with), or `reportListVisibility` for Reports.
 *   2. THIS helper, where the admission is not one SQL predicate (a per-row
 *      point check, the feed's two-tier rule, a selector arm): read the list
 *      in its own order in keyset batches, admit each batch with the list's
 *      own admission function, and stop once `limit + 1` rows are ADMITTED.
 *      The window, the "more" flag and any cursor are then computed over
 *      admitted rows only. Hidden rows cost reads, never answers.
 *
 * ROUND 2 (V-79 B1/B2): the read is BOUNDED. `batchSize` is a fixed cost
 * unit that callers must not derive from the page size, and `maxRows` caps the
 * rows read per call. Hitting the bound ends the read with `bounded: true`; a
 * caller must never answer that fact, the rows read or a position derived from
 * them (the bound is a cost limit, not a statement the caller may receive).
 * Prefer shape 1: a list whose admission is in SQL never reaches the bound.
 *
 * `fetch(after, n)` must return up to `n` rows strictly after the key `after`
 * (or from the start when `after` is null) in the list's order; `key` must be
 * unique and monotone in that order; `admit` must return a subset of its input
 * in the same order. The helper never reorders and never invents a row.
 */
export interface AdmitThenPageInput<R, K> {
  /** How many admitted rows the page holds. */
  limit: number;
  /** Rows read per batch: a FIXED cost unit, never derived from `limit`. */
  batchSize: number;
  /** The most rows read in one call (a cost bound; at least one batch). */
  maxRows: number;
  /** Start strictly after this key; null = from the first row. */
  after: K | null;
  fetch(after: K | null, batchSize: number): Promise<R[]>;
  key(row: R): K;
  admit(rows: R[]): Promise<R[]>;
}

export interface AdmitThenPageResult<R, K> {
  /** At most `limit` admitted rows, in the list's order. */
  rows: R[];
  /** Whether at least one more ADMITTED row exists after `rows`. */
  more: boolean;
  /** Whether the read reached the end of the list. */
  exhausted: boolean;
  /** The key of the last row READ (admitted or not); null if none was read.
   * It is a statement about hidden rows: never answer it to a caller. */
  lastRead: K | null;
  /** Whether the read stopped at `maxRows`. Never answer it to a caller. */
  bounded: boolean;
  /** Rows read (admitted or not), for cost drills only. */
  rowsRead: number;
}

export async function admitThenPage<R, K>(input: AdmitThenPageInput<R, K>): Promise<AdmitThenPageResult<R, K>> {
  const limit = Math.max(0, Math.floor(input.limit));
  const batchSize = Math.max(1, Math.floor(input.batchSize));
  const maxRows = Math.max(batchSize, Math.floor(input.maxRows));
  const admitted: R[] = [];
  let after = input.after;
  let lastRead: K | null = null;
  let exhausted = false;
  let bounded = false;
  let rowsRead = 0;
  while (admitted.length <= limit) {
    if (rowsRead >= maxRows) { bounded = true; break; }
    const batch = await input.fetch(after, Math.min(batchSize, maxRows - rowsRead));
    if (batch.length === 0) { exhausted = true; break; }
    rowsRead += batch.length;
    lastRead = input.key(batch[batch.length - 1]);
    after = lastRead;
    const kept = await input.admit(batch);
    for (const row of kept) {
      admitted.push(row);
      if (admitted.length > limit) break;
    }
    if (batch.length < Math.min(batchSize, maxRows - (rowsRead - batch.length))) { exhausted = true; break; }
  }
  return { rows: admitted.slice(0, limit), more: admitted.length > limit, exhausted, lastRead, bounded, rowsRead };
}
