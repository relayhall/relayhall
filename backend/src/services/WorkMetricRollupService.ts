/**
 * Stats v2 slice S3 (card 529a9c61): the daily work-metric rollup, its nightly
 * freeze and its backfill. Design STATS-V2 v0.2 §4 (attribution), §5 (metric
 * catalogue W1-W10), §5.1 (migration 231) and §5.2 (the frozen-day rule, C4).
 *
 * THE FROZEN-DAY RULE (C4). A written day records what was true when it was
 * written and is never corrected afterwards:
 * - a day is written ONCE: its `work_metric_days` row is inserted with
 *   ON CONFLICT DO NOTHING, and its figures are inserted only for the days that
 *   insert actually created, in the same transaction. Nothing here updates or
 *   deletes a `work_metric_daily` row;
 * - the freeze writes every closed UTC day after `frozen_through` (not only
 *   yesterday: a missed night is caught up), then moves `frozen_through`. Every
 *   day after `frozen_through` is LIVE, today included: it has no row here and
 *   a reader counts it from the source tables;
 * - the backfill writes only days BEFORE `recorded_from` that have no row, marks
 *   them `backfilled`, and can therefore never overwrite a frozen day;
 * - repeat completions are counted: W2 counts the Tasks whose `completed_at`
 *   falls in the day and that are completed (or archived) when the day is
 *   written. A Task reopened later keeps its earlier day;
 * - creations count whatever happens to the object later: a Report
 *   soft-deleted or a comment redacted after the day stays counted, live and
 *   frozen alike (W3, W5 count rows whatever their later soft-delete or redaction state).
 *
 * ATTRIBUTION (§4): the acting principal is walked up its parent chain to the
 * parentless Account (at most ACCOUNT_SUBTREE_DEPTH levels below it, the same
 * bound as `KnowledgeOwnAudience`). The level directly below the Account is the
 * Connector; an Agent's act goes to its Connector and that Connector's Account.
 * An act with no acting principal, or with a chain deeper than the bound, is
 * unattributed (NULL Account). MCP actions carry their own Account and
 * Connector (`mcp_action_log.account_id` / `connector_id`).
 *
 * The freeze runs inside the hourly retention loop (server.ts), before the
 * retention sweep and isolated from it: a failed freeze counts a failure and
 * never stops retention.
 */
import { Pool, PoolClient } from 'pg';
import { pool as defaultPool } from '../db/connection';
import { telemetryEventRetentionDays } from '../utils/telemetryRetention';
import { DOCUMENT_PROPOSAL_CREATE_MARKER } from './KnowledgeWriteAuditService';
import { ACCOUNT_SUBTREE_DEPTH } from './KnowledgeOwnAudience';

export const WORK_METRICS = [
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
  'knowledge_search',
] as const;
export type WorkMetric = (typeof WORK_METRICS)[number];

/** The metrics read from the MCP action log; "not recorded" on a gap day. */
export const WORK_MCP_METRICS: readonly WorkMetric[] = ['mcp_action', 'mcp_action_error'];

export type WorkDayOrigin = 'frozen' | 'backfilled';

/** At most this many days are written by one freeze run; the next hourly run continues. */
export const WORK_FREEZE_MAX_DAYS_PER_RUN = 31;

/** The attribution walk below reads exactly this many parent levels. */
export const WORK_ATTRIBUTION_DEPTH = 2;
if (ACCOUNT_SUBTREE_DEPTH !== WORK_ATTRIBUTION_DEPTH) {
  // The walk is written out level by level; a deeper delegation chain needs a wider walk here.
  throw new Error(`WorkMetricRollupService walks ${WORK_ATTRIBUTION_DEPTH} levels but ACCOUNT_SUBTREE_DEPTH is ${ACCOUNT_SUBTREE_DEPTH}`);
}

export interface WorkMetricRow {
  usageDay: string;
  metric: WorkMetric;
  accountId: string | null;
  connectorId: string | null;
  projectId: string | null;
  detail: string;
  value: number;
}

export interface WorkMetricState {
  recordedFrom: string | null;
  frozenThrough: string | null;
  backfilledThrough: string | null;
  consecutiveFailures: number;
}

export type WorkMetricFreezeStatus = 'frozen' | 'up_to_date' | 'not_installed' | 'failed';

export interface WorkMetricFreezeOutcome {
  status: WorkMetricFreezeStatus;
  /** Days this run wrote (ascending). */
  writtenDays: string[];
  /** Written days recorded as MCP-action gaps. */
  gapDays: string[];
  frozenThrough: string | null;
  recordedFrom: string | null;
  consecutiveFailures: number;
}

export interface WorkMetricBackfillOutcome {
  from: string;
  to: string | null;
  writtenDays: string[];
  /** Days in the range that already had a row (frozen or backfilled) and were left untouched. */
  skippedDays: string[];
  gapDays: string[];
  backfilledThrough: string | null;
}

export const WORK_BACKFILL_REFUSAL_CODES = ['FREEZE_NOT_STARTED', 'INVALID_RANGE', 'NOT_INSTALLED'] as const;
export type WorkBackfillRefusalCode = typeof WORK_BACKFILL_REFUSAL_CODES[number];

export class WorkMetricBackfillRefused extends Error {
  constructor(readonly code: WorkBackfillRefusalCode, message: string) {
    super(message);
    this.name = 'WorkMetricBackfillRefused';
  }
}

export interface WorkMetricRollupOptions {
  emitAlarm?: (line: string) => void;
  /** Test seam for failure drills: runs inside the freeze transaction before any write. */
  freezeHook?: { beforeWrite?: () => Promise<void> };
}

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function utcDay(date: Date): string {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function isUtcDay(value: unknown): value is string {
  return typeof value === 'string' && DAY_RE.test(value) && addDays(value, 0) === value;
}

/** Every day from `from` to `to`, both included; empty when `from` is after `to`. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * The days one freeze run writes: every closed UTC day after `frozenThrough`
 * (yesterday alone on the first run), capped at `maxDays`. Today is never in it.
 */
export function planFreezeDays(frozenThrough: string | null, now: Date, maxDays = WORK_FREEZE_MAX_DAYS_PER_RUN): string[] {
  const yesterday = addDays(utcDay(now), -1);
  const first = frozenThrough ? addDays(frozenThrough, 1) : yesterday;
  return dayRange(first, yesterday).slice(0, Math.max(0, maxDays));
}

/** True when part of `day` lies before the MCP action log's retention cutoff, so its MCP actions are incomplete. */
export function mcpActionGapDay(day: string, now: Date, retentionDays = telemetryEventRetentionDays()): boolean {
  const cutoff = now.getTime() - retentionDays * DAY_MS;
  return Date.parse(`${day}T00:00:00.000Z`) < cutoff;
}

function dayText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : utcDay(value);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  return m ? m[1] : null;
}

/**
 * The counting statement: one row per (day, metric, Account, Connector,
 * Project, detail) for acts in [$1, $2). $3 is the document create marker of
 * `knowledge_write_audit.ref_sha256`.
 *
 * W8/W9: a committed commit is a DOCUMENT when its own intent row, or the intent
 * or outcome row of the propose that made its proposal, carries the create
 * marker (the binary upload path marks the propose intent row only), a NOTE when
 * none of them carries a marker, and neither when the marker is another one
 * (retire or review-release: those commits remove or release; they add nothing).
 */
export const WORK_COUNT_SQL = `
WITH src AS (
  SELECT (t.created_at AT TIME ZONE 'UTC')::date AS usage_day, 'task_created'::text AS metric,
         t.creator_principal_id AS actor_id, NULL::uuid AS direct_account, NULL::uuid AS direct_connector,
         t.project_id, ''::text AS detail
    FROM tasks t
   WHERE t.created_at >= $1 AND t.created_at < $2
  UNION ALL
  SELECT (t.completed_at AT TIME ZONE 'UTC')::date, 'task_completed',
         COALESCE(t.owner_principal_id, t.account_owner_principal_id), NULL, NULL, t.project_id, ''
    FROM tasks t
   WHERE t.completed_at >= $1 AND t.completed_at < $2 AND t.status IN ('completed', 'archived')
  UNION ALL
  SELECT (r.created_at AT TIME ZONE 'UTC')::date, 'report_created', r.author_principal_id, NULL, NULL, r.project_id, ''
    FROM reports r
   WHERE r.created_at >= $1 AND r.created_at < $2
  UNION ALL
  SELECT (r.created_at AT TIME ZONE 'UTC')::date, 'report_handover', r.author_principal_id, NULL, NULL, r.project_id, ''
    FROM reports r
   WHERE r.created_at >= $1 AND r.created_at < $2 AND r.handover IS NOT NULL
  UNION ALL
  SELECT (e.created_at AT TIME ZONE 'UTC')::date,
         CASE WHEN e.event_type = 'handover.finish' THEN 'handover_finish' ELSE 'comment' END,
         e.author_principal_id, NULL, NULL, t.project_id, ''
    FROM task_stream_entries e
    LEFT JOIN tasks t ON t.id = e.task_id
   WHERE e.created_at >= $1 AND e.created_at < $2
     AND (e.event_type = 'handover.finish' OR e.provenance = 'authored')
  UNION ALL
  SELECT (m.observed_at AT TIME ZONE 'UTC')::date, x.metric, NULL, m.account_id, m.connector_id,
         CASE m.target_type
           WHEN 'project' THEN m.target_id
           WHEN 'task' THEN (SELECT tt.project_id FROM tasks tt WHERE tt.id = m.target_id)
           WHEN 'phase' THEN (SELECT ph.project_id FROM phases ph WHERE ph.id = m.target_id)
           WHEN 'report' THEN (SELECT rr.project_id FROM reports rr WHERE rr.id = m.target_id)
         END,
         m.tool_name
    FROM mcp_action_log m
    CROSS JOIN LATERAL (
      SELECT 'mcp_action'::text AS metric
      UNION ALL
      SELECT 'mcp_action_error' WHERE m.outcome = 'error'
    ) x
   WHERE m.observed_at >= $1 AND m.observed_at < $2
  UNION ALL
  SELECT (k.occurred_at AT TIME ZONE 'UTC')::date,
         CASE WHEN k.marker IS NULL THEN 'knowledge_note' ELSE 'knowledge_document' END,
         k.acting_principal_id,
         CASE WHEN k.acting_principal_id IS NULL THEN k.account_principal_id END, NULL,
         k.project_id, ''
    FROM (
      SELECT c.occurred_at, c.acting_principal_id, c.account_principal_id, c.project_id,
             COALESCE(ci.ref_sha256, pi.ref_sha256, po.ref_sha256) AS marker
        FROM knowledge_write_audit c
        LEFT JOIN knowledge_write_audit ci
          ON ci.audit_ref = c.audit_ref AND ci.phase = 'intent'
        LEFT JOIN LATERAL (
          SELECT p.audit_ref, p.ref_sha256
            FROM knowledge_write_audit p
           WHERE c.proposal_id IS NOT NULL
             AND p.proposal_id = c.proposal_id
             AND p.op = 'propose' AND p.phase = 'outcome' AND p.outcome = 'proposed'
           ORDER BY p.occurred_at, p.id
           LIMIT 1
        ) po ON TRUE
        LEFT JOIN knowledge_write_audit pi
          ON pi.audit_ref = po.audit_ref AND pi.phase = 'intent'
       WHERE c.op = 'commit' AND c.phase = 'outcome' AND c.outcome = 'committed'
         AND c.occurred_at >= $1 AND c.occurred_at < $2
    ) k
   WHERE k.marker IS NULL OR k.marker = $3
  UNION ALL
  SELECT (s.occurred_at AT TIME ZONE 'UTC')::date, 'knowledge_search', s.caller_principal_id, NULL, NULL, NULL::uuid, ''
    FROM knowledge_search_audit s
   WHERE s.occurred_at >= $1 AND s.occurred_at < $2
)
SELECT s.usage_day::text AS usage_day, s.metric,
       CASE
         WHEN s.direct_account IS NOT NULL OR s.direct_connector IS NOT NULL THEN da.id
         WHEN p0.id IS NULL THEN NULL
         WHEN p0.parent_principal_id IS NULL THEN p0.id
         WHEN p1.id IS NOT NULL AND p1.parent_principal_id IS NULL THEN p1.id
         WHEN p2.id IS NOT NULL AND p2.parent_principal_id IS NULL THEN p2.id
       END AS account_id,
       CASE
         WHEN s.direct_account IS NOT NULL OR s.direct_connector IS NOT NULL THEN CASE WHEN da.id IS NULL THEN NULL ELSE dc.id END
         WHEN p0.id IS NULL OR p0.parent_principal_id IS NULL THEN NULL
         WHEN p1.id IS NOT NULL AND p1.parent_principal_id IS NULL THEN p0.id
         WHEN p2.id IS NOT NULL AND p2.parent_principal_id IS NULL THEN p1.id
       END AS connector_id,
       s.project_id, s.detail, COUNT(*)::bigint AS value
  FROM src s
  LEFT JOIN principals p0 ON p0.id = s.actor_id
  LEFT JOIN principals p1 ON p1.id = p0.parent_principal_id
  LEFT JOIN principals p2 ON p2.id = p1.parent_principal_id
  LEFT JOIN principals da ON da.id = s.direct_account
  LEFT JOIN principals dc ON dc.id = s.direct_connector
 GROUP BY 1, 2, 3, 4, 5, 6`;

function countParams(fromDay: string, toDayExclusive: string): unknown[] {
  return [
    `${fromDay}T00:00:00.000Z`,
    `${toDayExclusive}T00:00:00.000Z`,
    DOCUMENT_PROPOSAL_CREATE_MARKER,
  ];
}

function toRow(r: Record<string, unknown>): WorkMetricRow {
  return {
    usageDay: dayText(r.usage_day) as string,
    metric: r.metric as WorkMetric,
    accountId: r.account_id === null || r.account_id === undefined ? null : String(r.account_id),
    connectorId: r.connector_id === null || r.connector_id === undefined ? null : String(r.connector_id),
    projectId: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
    detail: String(r.detail ?? ''),
    value: Number(r.value),
  };
}

interface Queryable {
  query: PoolClient['query'];
}

export class WorkMetricRollupService {
  private readonly emitAlarm: (line: string) => void;
  private readonly freezeHook?: WorkMetricRollupOptions['freezeHook'];

  constructor(private readonly pool: Pool = defaultPool, options: WorkMetricRollupOptions = {}) {
    this.emitAlarm = options.emitAlarm ?? ((line: string) => { console.warn(line); });
    this.freezeHook = options.freezeHook;
  }

  /** The live count of [fromDay, toDayExclusive), straight from the source tables. */
  async liveRows(fromDay: string, toDayExclusive: string, q: Queryable = this.pool): Promise<WorkMetricRow[]> {
    if (!isUtcDay(fromDay) || !isUtcDay(toDayExclusive)) throw new RangeError('work metric days are YYYY-MM-DD');
    const res = await q.query(WORK_COUNT_SQL, countParams(fromDay, toDayExclusive));
    return (res.rows as Record<string, unknown>[]).map(toRow);
  }

  async state(q: Queryable = this.pool): Promise<WorkMetricState | null> {
    const res = await q.query(
      `SELECT recorded_from::text AS recorded_from, frozen_through::text AS frozen_through,
              backfilled_through::text AS backfilled_through, consecutive_failures
         FROM work_metric_state WHERE id = 1`,
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      recordedFrom: dayText(row.recorded_from),
      frozenThrough: dayText(row.frozen_through),
      backfilledThrough: dayText(row.backfilled_through),
      consecutiveFailures: Number(row.consecutive_failures ?? 0) || 0,
    };
  }

  /**
   * The written rows of one day as stored (no live fallback). `null` when the
   * day has not been written: a reader counts such a day live.
   */
  async writtenDay(day: string, q: Queryable = this.pool): Promise<{
    origin: WorkDayOrigin;
    gap: boolean;
    rows: WorkMetricRow[];
    /** Per-metric totals over every subject; null for the MCP metrics of a gap day. */
    totals: Record<WorkMetric, number | null>;
  } | null> {
    if (!isUtcDay(day)) throw new RangeError('work metric days are YYYY-MM-DD');
    const dayRes = await q.query(
      `SELECT d.origin, (g.usage_day IS NOT NULL) AS gap
         FROM work_metric_days d LEFT JOIN work_metric_day_gaps g ON g.usage_day = d.usage_day
        WHERE d.usage_day = $1::date`,
      [day],
    );
    const head = dayRes.rows[0] as { origin: WorkDayOrigin; gap: boolean } | undefined;
    if (!head) return null;
    const rowsRes = await q.query(
      `SELECT usage_day::text AS usage_day, metric, account_id, connector_id, project_id, detail, value
         FROM work_metric_daily WHERE usage_day = $1::date
        ORDER BY metric, account_id NULLS FIRST, connector_id NULLS FIRST, project_id NULLS FIRST, detail`,
      [day],
    );
    const rows = (rowsRes.rows as Record<string, unknown>[]).map(toRow);
    const totals = Object.fromEntries(WORK_METRICS.map((m) => [m, 0])) as Record<WorkMetric, number | null>;
    for (const r of rows) totals[r.metric] = (totals[r.metric] ?? 0) + r.value;
    if (head.gap) for (const m of WORK_MCP_METRICS) totals[m] = null;
    return { origin: head.origin, gap: Boolean(head.gap), rows, totals };
  }

  /**
   * Write `days` once each with `origin`, inside the caller's transaction.
   * Returns the days this call wrote; a day that already has a row (frozen or
   * backfilled) is skipped and its figures are not touched. Public only so the
   * frozen-day tests can drive it directly; callers use freeze() and backfill().
   */
  async writeDays(client: PoolClient, days: string[], origin: WorkDayOrigin, now: Date): Promise<{ written: string[]; gaps: string[] }> {
    if (days.length === 0) return { written: [], gaps: [] };
    const ins = await client.query(
      `INSERT INTO work_metric_days (usage_day, origin, frozen_at)
       SELECT d, $2, $3::timestamptz FROM unnest($1::date[]) AS d
       ON CONFLICT (usage_day) DO NOTHING
       RETURNING usage_day::text AS usage_day`,
      [days, origin, now.toISOString()],
    );
    const written = (ins.rows as Array<{ usage_day: unknown }>).map((r) => dayText(r.usage_day) as string).sort();
    if (written.length === 0) return { written, gaps: [] };
    const gaps = written.filter((d) => mcpActionGapDay(d, now));
    if (gaps.length > 0) {
      await client.query(
        `INSERT INTO work_metric_day_gaps (usage_day, reason, recorded_at)
         SELECT d, 'mcp_action_log_expired', $2::timestamptz FROM unnest($1::date[]) AS d
         ON CONFLICT (usage_day) DO NOTHING`,
        [gaps, now.toISOString()],
      );
    }
    const from = written[0];
    const toExclusive = addDays(written[written.length - 1], 1);
    await client.query(
      `INSERT INTO work_metric_daily (usage_day, metric, account_id, connector_id, project_id, detail, value, updated_at)
       SELECT c.usage_day::date, c.metric, c.account_id, c.connector_id, c.project_id, c.detail, c.value, $6::timestamptz
         FROM (${WORK_COUNT_SQL}) c
        WHERE c.usage_day::date = ANY($4::date[])
          AND NOT (c.metric IN ('mcp_action', 'mcp_action_error') AND c.usage_day::date = ANY($5::date[]))`,
      [...countParams(from, toExclusive), written, gaps, now.toISOString()],
    );
    return { written, gaps };
  }

  /**
   * The nightly freeze: write every closed UTC day after `frozen_through`
   * (capped per run), then move `frozen_through` to the last day written.
   * Idempotent: a second run on the same day writes nothing.
   */
  async freeze(now: Date = new Date()): Promise<WorkMetricFreezeOutcome> {
    let prior: WorkMetricState | null = null;
    let client: PoolClient | null = null;
    try {
      const reg = await this.pool.query(
        `SELECT to_regclass('work_metric_state')::text AS state_tbl, to_regclass('work_metric_days')::text AS days_tbl`,
      );
      if (!reg.rows[0]?.state_tbl || !reg.rows[0]?.days_tbl) {
        return { status: 'not_installed', writtenDays: [], gapDays: [], frozenThrough: null, recordedFrom: null, consecutiveFailures: 0 };
      }
      client = await this.pool.connect();
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '120s'");
      const locked = await client.query(
        `SELECT recorded_from::text AS recorded_from, frozen_through::text AS frozen_through,
                backfilled_through::text AS backfilled_through, consecutive_failures
           FROM work_metric_state WHERE id = 1 FOR UPDATE`,
      );
      const row = locked.rows[0] as Record<string, unknown> | undefined;
      if (!row) throw new Error('work_metric_state has no control row');
      prior = {
        recordedFrom: dayText(row.recorded_from),
        frozenThrough: dayText(row.frozen_through),
        backfilledThrough: dayText(row.backfilled_through),
        consecutiveFailures: Number(row.consecutive_failures ?? 0) || 0,
      };
      const days = planFreezeDays(prior.frozenThrough, now);
      if (days.length === 0) {
        await client.query('COMMIT');
        return {
          status: 'up_to_date', writtenDays: [], gapDays: [],
          frozenThrough: prior.frozenThrough, recordedFrom: prior.recordedFrom, consecutiveFailures: prior.consecutiveFailures,
        };
      }
      if (this.freezeHook?.beforeWrite) await this.freezeHook.beforeWrite();
      const { written, gaps } = await this.writeDays(client, days, 'frozen', now);
      const updated = await client.query(
        `UPDATE work_metric_state
            SET recorded_from = COALESCE(recorded_from, $1::date),
                frozen_through = $2::date,
                consecutive_failures = 0,
                last_success_at = $3::timestamptz
          WHERE id = 1
         RETURNING recorded_from::text AS recorded_from, frozen_through::text AS frozen_through`,
        [days[0], days[days.length - 1], now.toISOString()],
      );
      await client.query('COMMIT');
      const u = updated.rows[0] as Record<string, unknown>;
      return {
        status: 'frozen',
        writtenDays: written,
        gapDays: gaps,
        frozenThrough: dayText(u.frozen_through),
        recordedFrom: dayText(u.recorded_from),
        consecutiveFailures: 0,
      };
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => {});
      let failures = (prior?.consecutiveFailures ?? 0) + 1;
      try {
        const res = await this.pool.query(
          `UPDATE work_metric_state
              SET consecutive_failures = consecutive_failures + 1, last_failure_at = $1::timestamptz
            WHERE id = 1 RETURNING consecutive_failures`,
          [now.toISOString()],
        );
        failures = Number(res.rows[0]?.consecutive_failures ?? failures);
      } catch {
        // The counter is best effort; the alarm below still fires.
      }
      this.emitAlarm(`[Stats] work-metric freeze FAILED (consecutive=${failures}); days after ${prior?.frozenThrough ?? 'none'} stay live`);
      return {
        status: 'failed', writtenDays: [], gapDays: [],
        frozenThrough: prior?.frozenThrough ?? null, recordedFrom: prior?.recordedFrom ?? null, consecutiveFailures: failures,
      };
    } finally {
      client?.release();
    }
  }

  /**
   * Backfill the days in [from, to] that are before `recorded_from` and have no
   * row, in chunks of `chunkDays`, each chunk one transaction. `to` defaults to
   * the day before `recorded_from` and is clamped to it. Refused until the
   * first freeze has set `recorded_from`.
   */
  async backfill(input: { from: string; to?: string | null; chunkDays?: number; now?: Date }): Promise<WorkMetricBackfillOutcome> {
    const now = input.now ?? new Date();
    const chunkDays = Math.max(1, Math.min(366, Math.floor(input.chunkDays ?? 7)));
    if (!isUtcDay(input.from) || (input.to !== undefined && input.to !== null && !isUtcDay(input.to))) {
      throw new WorkMetricBackfillRefused('INVALID_RANGE', 'from and to are UTC days written YYYY-MM-DD');
    }
    const reg = await this.pool.query(`SELECT to_regclass('work_metric_state')::text AS state_tbl`);
    if (!reg.rows[0]?.state_tbl) throw new WorkMetricBackfillRefused('NOT_INSTALLED', 'migration 231 has not been applied');
    const state = await this.state();
    if (!state?.recordedFrom) {
      throw new WorkMetricBackfillRefused('FREEZE_NOT_STARTED', 'the backfill runs after the first freeze has set recorded_from');
    }
    const limit = addDays(state.recordedFrom, -1);
    const to = input.to && input.to < limit ? input.to : limit;
    const days = dayRange(input.from, to);
    const out: WorkMetricBackfillOutcome = {
      from: input.from, to: days.length ? to : null, writtenDays: [], skippedDays: [], gapDays: [], backfilledThrough: state.backfilledThrough,
    };
    for (let i = 0; i < days.length; i += chunkDays) {
      const chunk = days.slice(i, i + chunkDays);
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL statement_timeout = '300s'");
        const { written, gaps } = await this.writeDays(client, chunk, 'backfilled', now);
        if (written.length > 0) {
          const res = await client.query(
            `UPDATE work_metric_state
                SET backfilled_through = GREATEST(COALESCE(backfilled_through, $1::date), $1::date)
              WHERE id = 1 RETURNING backfilled_through::text AS backfilled_through`,
            [written[written.length - 1]],
          );
          out.backfilledThrough = dayText(res.rows[0]?.backfilled_through);
        }
        await client.query('COMMIT');
        out.writtenDays.push(...written);
        out.gapDays.push(...gaps);
        out.skippedDays.push(...chunk.filter((d) => !written.includes(d)));
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    }
    return out;
  }
}

export const workMetricRollupService = new WorkMetricRollupService();
