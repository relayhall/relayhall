/**
 * Operator CLI for the Stats v2 work-metric backfill (card 529a9c61, design
 * STATS-V2 v0.2 §5.1 and §5.2; migration 231).
 *
 * Usage (inside the backend container, from its working directory):
 *   node dist/scripts/workMetricBackfill.js --status
 *   node dist/scripts/workMetricBackfill.js --run --from YYYY-MM-DD [--to YYYY-MM-DD] [--chunk-days N]
 *
 * --run writes only days before `recorded_from` (the first frozen day) that have
 * no row yet, marks them `backfilled`, and never touches a frozen or already
 * backfilled day. It is refused until the nightly freeze has run once. Days whose
 * MCP actions are past the action log's retention are written as gaps ("not
 * recorded"). Re-running a range writes nothing new.
 *
 * Output is counts and days only. A failure prints its class and code, never
 * a message, so a connection string can never reach the terminal.
 */
import { pool } from '../db/connection';
import { identifyCaughtFailure } from '../utils/failureClassification';
import { WORK_BACKFILL_REFUSAL_CODES, WorkMetricBackfillRefused, workMetricRollupService } from '../services/WorkMetricRollupService';

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes('--status')) {
    const state = await workMetricRollupService.state();
    const days = await pool.query(
      `SELECT origin, COUNT(*)::int AS n, MIN(usage_day)::text AS first, MAX(usage_day)::text AS last
         FROM work_metric_days GROUP BY origin ORDER BY origin`,
    );
    const gaps = await pool.query('SELECT COUNT(*)::int AS n FROM work_metric_day_gaps');
    console.log(JSON.stringify({ mode: 'status', state, days: days.rows, gapDays: gaps.rows[0]?.n ?? 0 }, null, 2));
    return 0;
  }
  if (args.includes('--run')) {
    const from = argValue(args, '--from');
    if (!from) {
      console.error('--run needs --from YYYY-MM-DD');
      return 64;
    }
    const chunkRaw = argValue(args, '--chunk-days');
    const chunkDays = chunkRaw === undefined ? undefined : Number(chunkRaw);
    if (chunkDays !== undefined && (!Number.isInteger(chunkDays) || chunkDays < 1)) {
      console.error('--chunk-days is a whole number of days, at least 1');
      return 64;
    }
    const outcome = await workMetricRollupService.backfill({ from, to: argValue(args, '--to') ?? null, chunkDays });
    console.log(JSON.stringify({
      mode: 'run',
      from: outcome.from,
      to: outcome.to,
      written: outcome.writtenDays.length,
      skipped: outcome.skippedDays.length,
      gapDays: outcome.gapDays,
      backfilledThrough: outcome.backfilledThrough,
    }, null, 2));
    return 0;
  }
  console.error('usage: workMetricBackfill --status | --run --from YYYY-MM-DD [--to YYYY-MM-DD] [--chunk-days N]');
  return 64;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((caught: unknown) => {
    if (caught instanceof WorkMetricBackfillRefused) {
      // Bounded category only: the code is mapped onto the closed list, never echoed from the caught object.
      const refusal = WORK_BACKFILL_REFUSAL_CODES.find((known) => known === caught.code) ?? 'UNKNOWN';
      console.error(`refused: ${refusal}`);
      process.exitCode = 2;
      return;
    }
    const { errorClass, code } = identifyCaughtFailure(caught);
    console.error(`work-metric backfill failed [class=${errorClass} code=${code}]`);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}));
