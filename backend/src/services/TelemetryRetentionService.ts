/**
 * TS-9 RETENTION for RH-TW1a candidate C (card `beac9c79`) + E1202 session-day freeze (card `bfdb4229`).
 *
 * The ratification sitting `7e7eeca3` ruled: identity-bound Tier 0/1 metadata
 * is retained at EVENT GRAIN for a 90-day default; aggregates beyond that carry
 * no identity finer than org/key; both bounds are deployment-configurable and
 * documented. Design §6.5.1 adds that "retention receipts cover raw blobs", and
 * §6.3 that deletion "cannot orphan or mutate Tier-0/1 history".
 *
 * EVERY SWEEP IS ONE STATEMENT PER CLASS, and each writes its own receipt in
 * that same statement. A delete followed by a separate receipt insert can leave
 * a deletion with no evidence — the exact failure a retention receipt exists to
 * make impossible. The CTE also gives the receipt something honest to say:
 * `copies_examined` counts the whole population under the policy, computed from
 * the SAME snapshot as the delete, and `copies_removed` counts what went. A
 * receipt whose two numbers are always equal proves only that a delete ran.
 *
 * THE EVIDENCE HASH IS COMPUTED BY THE DATABASE over the sorted identifiers of
 * the rows actually removed. It is reproducible from the rows themselves if
 * they are ever recovered from a backup, which is what makes it evidence rather
 * than a receipt number.
 *
 * ORDER IS LOAD-BEARING: step 0 freezes closed session-days before class 1
 * deletes events (C1/C2); events first, then blobs. `session_events.raw_ref` is
 * `ON DELETE SET NULL`, so a blob outlives its events by design — the metadata
 * must not be mutated by the erasure of a payload. Sweeping events first lets
 * the blob pass its own "nothing references me" test in the same run, so a
 * ninety-day-old event and its payload leave together instead of the payload
 * lingering a further ninety days.
 *
 * WHAT IS NEVER TOUCHED: migration 055's own rows. Every predicate here is
 * restricted to the envelope plane — `schema_version IS NOT NULL` for events,
 * and a non-null `expires_at` for quarantine, which migration 113's CHECK makes
 * exactly equivalent to "written by the envelope plane".
 */
import { Pool } from 'pg';
import { pool as defaultPool } from '../db/connection';
import {
  telemetryEventRetentionDays,
  telemetrySessionFreezeMaxFailures,
} from '../utils/telemetryRetention';

/** Stamped on every receipt this sweep writes. */
export const TELEMETRY_RETENTION_POLICY_VERSION = 'rh.telemetry.ts9/1';

export const TELEMETRY_RETENTION_CLASSES = [
  'telemetry_event_metadata',
  'telemetry_raw_blob',
  'telemetry_quarantine',
  'native_review_session_link',
  'native_execution_session_link',
  'mcp_action_log',
  'session_task_links',
] as const;
export type TelemetryRetentionClass = (typeof TELEMETRY_RETENTION_CLASSES)[number];

export interface TelemetryRetentionReceipt {
  payloadClass: TelemetryRetentionClass;
  receiptId: string;
  examined: number;
  removed: number;
  evidenceHash: string;
}

export type TelemetrySessionFreezeStatus =
  | 'frozen'
  | 'skipped_backfill_pending'
  | 'failed_clamped'
  | 'failed_uncovered'
  | 'forced_expiry'
  | 'forced_expiry_gap_write_failed';

export interface TelemetrySessionFreezeOutcome {
  status: TelemetrySessionFreezeStatus;
  frozenThrough: string | null;
  recordedFrom: string | null;
  consecutiveFailures: number;
  clampedCutoff: boolean;
  gapRange: { from: string; to: string } | null;
}

export interface TelemetryRetentionOutcome {
  cutoff: Date;
  effectiveEventCutoff: Date;
  receipts: TelemetryRetentionReceipt[];
  sessionFreeze: TelemetrySessionFreezeOutcome;
}

export interface TelemetryRetentionOptions {
  emitAlarm?: (line: string) => void;
  /** Test seam for D4/D4b fault-injection drills. */
  freezeHook?: {
    beforeFreeze?: () => Promise<void>;
    beforeCounterUpdate?: () => Promise<void>;
    beforeGapInsert?: () => Promise<void>;
  };
}

const DAY_MS = 86_400_000;

function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addUtcDays(utcMidnight: Date, days: number): Date {
  return new Date(utcMidnight.getTime() + days * DAY_MS);
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseUtcDate(yyyyMmDd: string): Date {
  return new Date(`${yyyyMmDd}T00:00:00.000Z`);
}

function normalizeDateText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : formatUtcDate(value);
  const str = String(value).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(str);
  return m ? m[1] : null;
}

/**
 * `sha256` over the sorted identifiers of the removed rows, hex-encoded.
 * `coalesce` to the empty string so a sweep that removed nothing still writes
 * a receipt with a well-formed hash — "nothing expired today" is evidence too,
 * and a NULL here would violate the ledger's own CHECK.
 */
const EVIDENCE = (idColumn: string): string =>
  `encode(sha256(coalesce(string_agg(${idColumn}::text, ',' ORDER BY ${idColumn}), '')::bytea), 'hex')`;

const RECEIPT_COLUMNS = `
  (policy_version, attempt_id, payload_class, source_event_id, action,
   copies_examined, copies_removed, evidence_hash)`;

export class TelemetryRetentionService {
  private readonly emitAlarm: (line: string) => void;
  private readonly freezeHook?: TelemetryRetentionOptions['freezeHook'];

  constructor(
    private readonly pool: Pool = defaultPool,
    options: TelemetryRetentionOptions = {},
  ) {
    this.emitAlarm = options.emitAlarm ?? ((line: string) => { console.warn(line); });
    this.freezeHook = options.freezeHook;
  }

  /**
   * Freeze closed UTC session-days (step 0) under C1/C2, then expire everything
   * past its bound and write one receipt per governed class.
   *
   * Returns one receipt per class, always — including for a class that removed
   * nothing, because an unbroken receipt series is what lets an auditor tell
   * "nothing was due" from "the sweep did not run".
   */
  async sweep(now: Date = new Date()): Promise<TelemetryRetentionOutcome> {
    const cutoff = new Date(now.getTime() - telemetryEventRetentionDays() * DAY_MS);
    const { eventCutoff, sessionFreeze } = await this.freezeSessionDays(now, cutoff);
    const receipts: TelemetryRetentionReceipt[] = [];

    // 1 — EVENT-GRAIN METADATA (TS-9). Envelope rows only; 055's own rows have
    // no `schema_version` and are not this policy's to expire.
    receipts.push(await this.run('telemetry_event_metadata', `
      WITH examined AS (
        SELECT COUNT(*)::int AS n FROM session_events WHERE schema_version IS NOT NULL
      ), removed AS (
        DELETE FROM session_events
              WHERE schema_version IS NOT NULL AND observed_at < $1
          RETURNING event_id
      ), evidence AS (
        SELECT COUNT(*)::int AS n, ${EVIDENCE('event_id')} AS hash FROM removed
      )
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2, NULL, 'telemetry_event_metadata', NULL, 'expired',
             examined.n, evidence.n, evidence.hash
        FROM examined, evidence
      RETURNING receipt_id, copies_examined, copies_removed, evidence_hash`, [eventCutoff]));

    // 2 — THE GOVERNED RAW BLOBS (§6.5.1: "retention receipts cover raw
    // blobs"). Past its own expiry AND unreferenced: a blob a surviving event
    // still points at is not expired evidence, it is live evidence.
    receipts.push(await this.run('telemetry_raw_blob', `
      WITH examined AS (
        SELECT COUNT(*)::int AS n FROM telemetry_raw_blobs
      ), removed AS (
        DELETE FROM telemetry_raw_blobs b
              WHERE b.expires_at < $1
                AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.raw_ref = b.blob_key)
          RETURNING b.blob_key
      ), evidence AS (
        SELECT COUNT(*)::int AS n, ${EVIDENCE('blob_key')} AS hash FROM removed
      )
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2, NULL, 'telemetry_raw_blob', NULL, 'erased',
             examined.n, evidence.n, evidence.hash
        FROM examined, evidence
      RETURNING receipt_id, copies_examined, copies_removed, evidence_hash`, [now]));

    // 3 — QUARANTINE (§6.5.2's "mandatory short retention"). A non-null
    // `expires_at` IS the envelope-plane discriminator: migration 113's CHECK
    // admits a quarantine row without one only when it also has no owner and no
    // tier, which is exactly a pre-envelope 055 row.
    receipts.push(await this.run('telemetry_quarantine', `
      WITH examined AS (
        SELECT COUNT(*)::int AS n FROM session_quarantine WHERE expires_at IS NOT NULL
      ), removed AS (
        DELETE FROM session_quarantine
              WHERE expires_at IS NOT NULL AND expires_at < $1
          RETURNING quarantine_id
      ), evidence AS (
        SELECT COUNT(*)::int AS n, ${EVIDENCE('quarantine_id')} AS hash FROM removed
      )
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2, NULL, 'telemetry_quarantine', NULL, 'expired',
             examined.n, evidence.n, evidence.hash
        FROM examined, evidence
      RETURNING receipt_id, copies_examined, copies_removed, evidence_hash`, [now]));

    receipts.push(await this.run('native_review_session_link', `
      WITH examined AS (SELECT COUNT(*)::int AS n FROM task_native_review_sessions),
      removed AS (DELETE FROM task_native_review_sessions WHERE expires_at < $1 RETURNING review_id, pepper_id),
      evidence AS (SELECT COUNT(*)::int AS n,
        encode(sha256(coalesce(string_agg(review_id::text || ':' || pepper_id, ',' ORDER BY review_id, pepper_id), '')::bytea), 'hex') AS hash FROM removed)
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2,NULL,'native_review_session_link',NULL,'expired',examined.n,evidence.n,evidence.hash
      FROM examined,evidence RETURNING receipt_id,copies_examined,copies_removed,evidence_hash`, [now]));
    receipts.push(await this.run('native_execution_session_link', `
      WITH examined AS (SELECT COUNT(*)::int AS n FROM task_native_execution_sessions),
      removed AS (DELETE FROM task_native_execution_sessions WHERE expires_at < $1 RETURNING id),
      evidence AS (SELECT COUNT(*)::int AS n, ${EVIDENCE('id')} AS hash FROM removed)
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2,NULL,'native_execution_session_link',NULL,'expired',examined.n,evidence.n,evidence.hash
      FROM examined,evidence RETURNING receipt_id,copies_examined,copies_removed,evidence_hash`, [now]));

    // 6 — THE MCP ACTION LOG (card ab8f78e9; E89 (c), E91). The SAME bound as
    // the event metadata above (`cutoff`), so a session's action log never
    // outlives the session rows it belongs to and is never kept longer than
    // the deployment told telemetry to keep identity-bound metadata.
    receipts.push(await this.run('mcp_action_log', `
      WITH examined AS (
        SELECT COUNT(*)::int AS n FROM mcp_action_log
      ), removed AS (
        DELETE FROM mcp_action_log
              WHERE observed_at < $1
          RETURNING id
      ), evidence AS (
        SELECT COUNT(*)::int AS n, ${EVIDENCE('id')} AS hash FROM removed
      )
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2, NULL, 'mcp_action_log', NULL, 'expired',
             examined.n, evidence.n, evidence.hash
        FROM examined, evidence
      RETURNING receipt_id, copies_examined, copies_removed, evidence_hash`, [cutoff]));

    // 7 — THE SESSION-TO-TASK LINKS (migration 201; telemetry design v3
    // section 4.2). The SAME bound as the event metadata, keyed on the newest
    // event time seen for the pair, so a link never outlives every event that
    // could have made it.
    receipts.push(await this.run('session_task_links', `
      WITH examined AS (
        SELECT COUNT(*)::int AS n FROM session_task_links
      ), removed AS (
        DELETE FROM session_task_links
              WHERE last_event_at < $1
          RETURNING id
      ), evidence AS (
        SELECT COUNT(*)::int AS n, ${EVIDENCE('id')} AS hash FROM removed
      )
      INSERT INTO session_retention_receipts ${RECEIPT_COLUMNS}
      SELECT $2, NULL, 'session_task_links', NULL, 'expired',
             examined.n, evidence.n, evidence.hash
        FROM examined, evidence
      RETURNING receipt_id, copies_examined, copies_removed, evidence_hash`, [cutoff]));
    return { cutoff, effectiveEventCutoff: eventCutoff, receipts, sessionFreeze };
  }

  private async freezeSessionDays(
    now: Date,
    cutoff: Date,
  ): Promise<{ eventCutoff: Date; sessionFreeze: TelemetrySessionFreezeOutcome }> {
    const todayStart = utcDayStart(now);
    const cutoffDay = utcDayStart(cutoff);
    const cutoffDayStr = formatUtcDate(cutoffDay);

    let priorFrozenThrough: string | null = null;
    let priorRecordedFrom: string | null = null;
    let priorFailures = 0;

    // C1 (binding): freeze runs ONLY when telemetry_rollup_state.backfill_status
    // is 'complete' or 'not_needed'. Use to_regclass() first so pre-224 schema
    // probes (e.g., 113 governance drill running inside an open tx) never abort.
    try {
      const regRes = await this.pool.query(
        "SELECT to_regclass('telemetry_rollup_state')::text AS rollup_tbl, to_regclass('telemetry_session_days_state')::text AS state_tbl",
      );
      const regRow = regRes.rows?.[0] as Record<string, unknown> | undefined;
      if (!regRow?.rollup_tbl || !regRow?.state_tbl) {
        return {
          eventCutoff: cutoff,
          sessionFreeze: {
            status: 'skipped_backfill_pending',
            frozenThrough: null,
            recordedFrom: null,
            consecutiveFailures: 0,
            clampedCutoff: false,
            gapRange: null,
          },
        };
      }

      const rollupRes = await this.pool.query(
        'SELECT backfill_status FROM telemetry_rollup_state WHERE id = 1 LIMIT 1',
      );
      const backfillStatus = rollupRes.rows?.[0]?.backfill_status as string | undefined;

      const stateRes = await this.pool.query(
        `SELECT frozen_through::text AS frozen_through,
                recorded_from::text AS recorded_from,
                consecutive_failures
           FROM telemetry_session_days_state
          WHERE id = 1 LIMIT 1`,
      );
      const stateRow = stateRes.rows?.[0] as Record<string, unknown> | undefined;
      priorFrozenThrough = normalizeDateText(stateRow?.frozen_through);
      priorRecordedFrom = normalizeDateText(stateRow?.recorded_from);
      priorFailures = Number(stateRow?.consecutive_failures ?? 0) || 0;

      if (backfillStatus !== 'complete' && backfillStatus !== 'not_needed') {
        return {
          eventCutoff: cutoff,
          sessionFreeze: {
            status: 'skipped_backfill_pending',
            frozenThrough: priorFrozenThrough,
            recordedFrom: priorRecordedFrom,
            consecutiveFailures: priorFailures,
            clampedCutoff: false,
            gapRange: null,
          },
        };
      }
    } catch {
      // Fall into failure isolation below so retention still wins if pre-check failed.
      return this.handleFreezeFailure(cutoff, cutoffDay, cutoffDayStr, priorFrozenThrough, priorRecordedFrom, priorFailures);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '30s'");
      if (this.freezeHook?.beforeFreeze) {
        await this.freezeHook.beforeFreeze();
      }
      // High-water mark with a 1-day boundary overlap so already-frozen older
      // closed days are skipped while boundary/recent closed days capture any
      // late-committing midnight events without ever shrinking frozen counts.
      const freezeFrom = priorFrozenThrough
        ? addUtcDays(parseUtcDate(priorFrozenThrough), -1)
        : null;
      if (freezeFrom) {
        await client.query(
          `INSERT INTO telemetry_session_days (usage_day, account_id, connector_id, source_product, sessions)
           SELECT (b.bucket_hour AT TIME ZONE 'UTC')::date, b.account_id, b.connector_id, b.source_product,
                  COUNT(DISTINCT b.session_ref)
             FROM telemetry_session_account_hourly_buckets b
            WHERE b.bucket_hour >= $1
              AND b.bucket_hour < $2
            GROUP BY 1, 2, 3, 4
           ON CONFLICT (usage_day, account_id, connector_id, source_product)
           DO UPDATE SET sessions = EXCLUDED.sessions, updated_at = NOW()
            WHERE EXCLUDED.sessions > telemetry_session_days.sessions`,
          [freezeFrom, todayStart],
        );
      } else {
        await client.query(
          `INSERT INTO telemetry_session_days (usage_day, account_id, connector_id, source_product, sessions)
           SELECT (b.bucket_hour AT TIME ZONE 'UTC')::date, b.account_id, b.connector_id, b.source_product,
                  COUNT(DISTINCT b.session_ref)
             FROM telemetry_session_account_hourly_buckets b
            WHERE b.bucket_hour < $1
            GROUP BY 1, 2, 3, 4
           ON CONFLICT (usage_day, account_id, connector_id, source_product)
           DO UPDATE SET sessions = EXCLUDED.sessions, updated_at = NOW()
            WHERE EXCLUDED.sessions > telemetry_session_days.sessions`,
          [todayStart],
        );
      }

      const updated = await client.query(
        `UPDATE telemetry_session_days_state
            SET recorded_from        = COALESCE(recorded_from, ($2::timestamptz AT TIME ZONE 'UTC')::date + 1),
                frozen_through       = ($1::timestamptz AT TIME ZONE 'UTC')::date - 1,
                consecutive_failures = 0,
                last_success_at      = NOW()
          WHERE id = 1
         RETURNING recorded_from::text AS recorded_from, frozen_through::text AS frozen_through`,
        [todayStart, cutoff],
      );
      await client.query('COMMIT');
      const row = updated.rows?.[0] as Record<string, unknown> | undefined;
      return {
        eventCutoff: cutoff,
        sessionFreeze: {
          status: 'frozen',
          frozenThrough: normalizeDateText(row?.frozen_through),
          recordedFrom: normalizeDateText(row?.recorded_from),
          consecutiveFailures: 0,
          clampedCutoff: false,
          gapRange: null,
        },
      };
    } catch {
      await client.query('ROLLBACK').catch(() => {});
      return this.handleFreezeFailure(cutoff, cutoffDay, cutoffDayStr, priorFrozenThrough, priorRecordedFrom, priorFailures);
    } finally {
      client.release();
    }
  }

  private async handleFreezeFailure(
    cutoff: Date,
    cutoffDay: Date,
    cutoffDayStr: string,
    priorFrozenThrough: string | null,
    priorRecordedFrom: string | null,
    priorFailures: number,
  ): Promise<{ eventCutoff: Date; sessionFreeze: TelemetrySessionFreezeOutcome }> {
    const maxFailures = telemetrySessionFreezeMaxFailures();

    // C2 (binding — retention wins): increment failure counter independently.
    let failures = priorFailures + 1;
    let frozenThrough = priorFrozenThrough;
    let recordedFrom = priorRecordedFrom;
    try {
      if (this.freezeHook?.beforeCounterUpdate) {
        await this.freezeHook.beforeCounterUpdate();
      }
      const res = await this.pool.query(
        `UPDATE telemetry_session_days_state
            SET consecutive_failures = consecutive_failures + 1,
                last_failure_at      = NOW()
          WHERE id = 1
         RETURNING consecutive_failures,
                   frozen_through::text AS frozen_through,
                   recorded_from::text AS recorded_from`,
      );
      const row = res.rows?.[0] as Record<string, unknown> | undefined;
      if (row) {
        failures = Number(row.consecutive_failures);
        frozenThrough = normalizeDateText(row.frozen_through) ?? priorFrozenThrough;
        recordedFrom = normalizeDateText(row.recorded_from) ?? priorRecordedFrom;
      }
    } catch {
      // Counter write failed (D4b): TS-9 event delete MUST still proceed with normal cutoff!
      if (frozenThrough && parseUtcDate(frozenThrough).getTime() < cutoffDay.getTime()) {
        const gapFromStr = formatUtcDate(addUtcDays(parseUtcDate(frozenThrough), 1));
        this.emitAlarm(
          `[Telemetry] session-day freeze and failure counter FAILED; forced expiry, unrecorded days ${gapFromStr}..${cutoffDayStr}`,
        );
        return {
          eventCutoff: cutoff,
          sessionFreeze: {
            status: 'forced_expiry_gap_write_failed',
            frozenThrough,
            recordedFrom,
            consecutiveFailures: failures,
            clampedCutoff: false,
            gapRange: { from: gapFromStr, to: cutoffDayStr },
          },
        };
      }
      this.emitAlarm(
        `[Telemetry] session-day freeze and failure counter FAILED; forced expiry, unrecorded days unknown..${cutoffDayStr}`,
      );
      return {
        eventCutoff: cutoff,
        sessionFreeze: {
          status: 'failed_uncovered',
          frozenThrough,
          recordedFrom,
          consecutiveFailures: failures,
          clampedCutoff: false,
          gapRange: null,
        },
      };
    }

    // N-failure hold & gap rows apply ONLY when frozen_through is older than cutoffDay.
    if (frozenThrough !== null && parseUtcDate(frozenThrough).getTime() < cutoffDay.getTime()) {
      const clampTarget = addUtcDays(parseUtcDate(frozenThrough), 1);
      const gapFromStr = formatUtcDate(clampTarget);
      if (failures >= maxFailures) {
        try {
          if (this.freezeHook?.beforeGapInsert) {
            await this.freezeHook.beforeGapInsert();
          }
          await this.pool.query(
            `INSERT INTO telemetry_session_day_gaps (usage_day, reason)
             SELECT d::date, 'forced_expiry'
               FROM generate_series($1::date + 1, $2::date, INTERVAL '1 day') AS d
             ON CONFLICT (usage_day) DO NOTHING`,
            [frozenThrough, cutoffDayStr],
          );
          this.emitAlarm(
            `[Telemetry] session-day freeze FAILED ${failures} times; forced expiry, days ${gapFromStr}..${cutoffDayStr} marked not recorded`,
          );
          return {
            eventCutoff: cutoff,
            sessionFreeze: {
              status: 'forced_expiry',
              frozenThrough,
              recordedFrom,
              consecutiveFailures: failures,
              clampedCutoff: false,
              gapRange: { from: gapFromStr, to: cutoffDayStr },
            },
          };
        } catch {
          // Gap insert failed (D4b): TS-9 retention wins; event delete proceeds at normal cutoff!
          this.emitAlarm(
            `[Telemetry] session-day freeze FAILED ${failures} times and gap write FAILED; forced expiry without gap rows, unrecorded days ${gapFromStr}..${cutoffDayStr}`,
          );
          return {
            eventCutoff: cutoff,
            sessionFreeze: {
              status: 'forced_expiry_gap_write_failed',
              frozenThrough,
              recordedFrom,
              consecutiveFailures: failures,
              clampedCutoff: false,
              gapRange: { from: gapFromStr, to: cutoffDayStr },
            },
          };
        }
      }

      const eventCutoff = cutoff.getTime() <= clampTarget.getTime() ? cutoff : clampTarget;
      this.emitAlarm(
        `[Telemetry] session-day freeze FAILED (consecutive=${failures} of max ${maxFailures}); event expiry clamped to ${gapFromStr}T00:00:00Z`,
      );
      return {
        eventCutoff,
        sessionFreeze: {
          status: 'failed_clamped',
          frozenThrough,
          recordedFrom,
          consecutiveFailures: failures,
          clampedCutoff: eventCutoff.getTime() < cutoff.getTime(),
          gapRange: null,
        },
      };
    }

    // frozen_through is NULL or >= cutoffDay: no hold and no gap rows apply; normal cutoff runs.
    this.emitAlarm(
      `[Telemetry] session-day freeze FAILED (consecutive=${failures} of max ${maxFailures}); retention cutoff unaffected`,
    );
    return {
      eventCutoff: cutoff,
      sessionFreeze: {
        status: 'failed_uncovered',
        frozenThrough,
        recordedFrom,
        consecutiveFailures: failures,
        clampedCutoff: false,
        gapRange: null,
      },
    };
  }

  private async run(
    payloadClass: TelemetryRetentionClass,
    text: string,
    params: unknown[],
  ): Promise<TelemetryRetentionReceipt> {
    const row = (await this.pool.query(text, [...params, TELEMETRY_RETENTION_POLICY_VERSION]))
      .rows[0] as {
        receipt_id: string; copies_examined: number;
        copies_removed: number; evidence_hash: string;
      };
    return {
      payloadClass,
      receiptId: row.receipt_id,
      examined: Number(row.copies_examined),
      removed: Number(row.copies_removed),
      evidenceHash: row.evidence_hash,
    };
  }
}

export const telemetryRetentionService = new TelemetryRetentionService();
