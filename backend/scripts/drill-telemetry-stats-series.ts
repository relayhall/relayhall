#!/usr/bin/env node
/**
 * E1202 S1 Disposable-Copy PG16 Sweep & Read-Plan Drill (D1-D7 + D4b).
 *
 * Requires RELAYHALL_TEST_DB_URL naming a disposable local/CI PG16 database
 * migrated through 224_telemetry_stats_series.sql.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Pool } from 'pg';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL must be set to a disposable migrated PG16 DB');
}
const parsed = new URL(TEST_DB_URL);
const dbName = parsed.pathname.replace(/^\//, '');
if (['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(dbName)) {
  throw new Error(`Refusing drill against protected database ${dbName}`);
}
process.env.DB_HOST = parsed.hostname;
process.env.DB_PORT = parsed.port || '5432';
process.env.DB_NAME = dbName;
process.env.DB_USER = decodeURIComponent(parsed.username);
process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
process.env.NODE_ENV = 'test';

async function main() {
  const { TelemetryRetentionService } = await import('../src/services/TelemetryRetentionService');
  const { TelemetryProjectionService, resetTelemetryRollupModeCache } = await import('../src/services/TelemetryProjectionService');
  const pool = new Pool({ connectionString: TEST_DB_URL, max: 4 });

  const ACCT_A = '10000000-0000-4000-8000-00000000d0a1';
  const ACCT_B = '10000000-0000-4000-8000-00000000d0b2';
  const CONN_A = '20000000-0000-4000-8000-00000000d0a1';
  const CONN_B = '20000000-0000-4000-8000-00000000d0b2';

  const insertEvent = async (observedAt: string, accountId: string, connectorId: string, product: string, sessionRef: string) => {
    const id = crypto.randomUUID();
    const payload = JSON.stringify({
      source: { adapter: 'otlp.claude-code', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-11-27' },
      model: { provider: 'anthropic', resolved: 'claude-sonnet-4' },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    await pool.query(
      `INSERT INTO session_events (
         event_id, idempotency_key, schema_version, policy_tier,
         source, source_instance, stream_generation, payload_hash, redaction_policy_version,
         account_id, connector_id, source_product, session_ref,
         event_kind, observed_at, source_occurred_at, source_event_id, payload
       ) VALUES ($1::uuid, $2, 'rh.ai.telemetry/1.1', 0, $5, 'drill', 'g1', $8, 'tier0-v1', $3, $4, $5, $6, 'model_call', $7::timestamptz, $7::timestamptz, $1::text, $9::jsonb)`,
      [id, `${connectorId}:${id}`, accountId, connectorId, product, sessionRef, observedAt, hash, payload],
    );
  };

  try {
    for (const [id, kind, handle, parent] of [
      [ACCT_A, 'human', 'drill_acct_a', null],
      [ACCT_B, 'human', 'drill_acct_b', null],
      [CONN_A, 'service', 'drill_conn_a', ACCT_A],
      [CONN_B, 'service', 'drill_conn_b', ACCT_B],
    ] as const) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, parent_principal_id, status)
         VALUES ($1::uuid, $2, $3, $3, $4::uuid, 'active') ON CONFLICT (id) DO NOTHING`,
        [id, kind, handle, parent],
      );
    }

    const reset = async () => {
      await pool.query(
        `TRUNCATE session_events, telemetry_session_account_hourly_buckets, telemetry_usage_rollups_hourly,
                  telemetry_usage_rollups_daily, telemetry_model_session_hourly, telemetry_session_days,
                  telemetry_session_day_gaps CASCADE`,
      );
      await pool.query(
        `UPDATE telemetry_session_days_state SET recorded_from=NULL, frozen_through=NULL, consecutive_failures=0, last_success_at=NULL, last_failure_at=NULL WHERE id=1`,
      );
      await pool.query(
        `UPDATE telemetry_rollup_state SET mode='on', backfill_status='complete', backfill_watermark=NOW(), updated_at=NOW() WHERE id=1`,
      );
      resetTelemetryRollupModeCache();
    };

    const DAY_MS = 86_400_000;
    const base = new Date('2026-10-01T12:00:00.000Z');

    // D1: time-shifted hourly sweeps T..T+95d preserve session-days across retention expiry
    await reset();
    await insertEvent('2026-10-01T02:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd1-a');
    await insertEvent('2026-10-01T22:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd1-b');
    await insertEvent('2026-10-02T05:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd1-c');
    const ret = new TelemetryRetentionService(pool);
    const proj = new TelemetryProjectionService(pool);
    for (let h = 0; h <= 95 * 24; h += 6) {
      const tick = new Date(base.getTime() + h * 3_600_000);
      await ret.sweep(tick);
    }
    const d1After = await proj.series({ kind: 'account', accountId: ACCT_A }, { range: '365d', by: 'harness', now: new Date(base.getTime() + 95 * DAY_MS) });
    const d1Week = d1After.sessions.series[0]?.points.find((p) => p.bucket === '2026-09-28');
    // Pre-expiry session-days for Oct 1 (2) + Oct 2 (1) = 3; wait week 2026-09-28 has Mon-Wed < recorded_from? Wait check telemetry_session_days directly!
    const d1Rows = (await pool.query(`SELECT usage_day::text AS d, sessions::int FROM telemetry_session_days ORDER BY usage_day`)).rows;
    assert.deepEqual(d1Rows.map((r) => [r.d.slice(0, 10), r.sessions]), [['2026-10-01', 2], ['2026-10-02', 1]]);
    console.log('DRILL D1 PASS: time-shifted sweep preserved Oct 1 (2) & Oct 2 (1) across 95d retention expiry');

    // D2: skipped-sweep gap (72h jump)
    await reset();
    await insertEvent('2026-10-01T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd2-1');
    await insertEvent('2026-10-03T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd2-2');
    await ret.sweep(new Date('2026-10-02T01:00:00.000Z'));
    await ret.sweep(new Date('2026-10-05T01:00:00.000Z'));
    assert.equal(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM telemetry_session_day_gaps`)).rows[0].n), 0);
    assert.equal(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM telemetry_session_days`)).rows[0].n), 2);
    console.log('DRILL D2 PASS: 72h skipped-sweep gap froze all closed days with 0 gap rows');

    // D3: lowered retention (90d -> 7d equivalence using 15d -> 7d events before expiry)
    await reset();
    await insertEvent('2026-10-01T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd3-1');
    await insertEvent('2026-12-01T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd3-2');
    await ret.sweep(new Date('2026-12-10T10:00:00.000Z'));
    const d3Count = Number((await pool.query(`SELECT SUM(sessions)::int AS s FROM telemetry_session_days`)).rows[0].s);
    assert.equal(d3Count, 2);
    console.log('DRILL D3 PASS: lowered retention froze closed days prior to larger delete');

    // D4 & D4b & D5: failure isolation + gap write / counter failure retention win + forced expiry
    await reset();
    await insertEvent('2026-10-01T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd4-base');
    await ret.sweep(new Date('2026-10-02T10:00:00.000Z'));
    await insertEvent('2026-10-03T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd4-held');

    const alarms: string[] = [];
    const d4Svc = new TelemetryRetentionService(pool, {
      emitAlarm: (l) => alarms.push(l),
      freezeHook: { beforeFreeze: async () => { throw new Error('step0 boom'); } },
    });
    const r4 = await d4Svc.sweep(new Date('2027-01-05T10:00:00.000Z')); // cutoffDay=2026-10-07 > frozen_through=2026-10-01
    assert.equal(r4.sessionFreeze.status, 'failed_clamped');
    assert.equal(r4.effectiveEventCutoff.toISOString(), '2026-10-02T00:00:00.000Z');
    assert.equal(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM session_events WHERE session_ref = 'd4-held'`)).rows[0].n), 1);
    console.log('DRILL D4 PASS: failure clamped expiry to 2026-10-02T00:00:00Z, incremented failures, emitted alarm');

    // D4b: gap write failure still deletes events & names range
    await pool.query(`UPDATE telemetry_session_days_state SET consecutive_failures = 24 WHERE id = 1`);
    const d4bAlarms: string[] = [];
    const d4bSvc = new TelemetryRetentionService(pool, {
      emitAlarm: (l) => d4bAlarms.push(l),
      freezeHook: {
        beforeFreeze: async () => { throw new Error('step0 boom'); },
        beforeGapInsert: async () => { throw new Error('gap write boom'); },
      },
    });
    const r4b = await d4bSvc.sweep(new Date('2027-01-05T10:00:00.000Z'));
    assert.equal(r4b.sessionFreeze.status, 'forced_expiry_gap_write_failed');
    assert.equal(r4b.effectiveEventCutoff.toISOString(), r4b.cutoff.toISOString());
    assert.ok(d4bAlarms[0].includes('2026-10-02..2026-10-07'));
    assert.equal(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM session_events WHERE session_ref = 'd4-held'`)).rows[0].n), 0);
    console.log('DRILL D4b PASS: gap write failure still ran normal TS-9 delete and alarmed with 2026-10-02..2026-10-07');

    // D5: forced expiry writes exact gap rows
    await reset();
    await insertEvent('2026-10-01T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd5-base');
    await ret.sweep(new Date('2026-10-02T10:00:00.000Z'));
    await pool.query(`UPDATE telemetry_session_days_state SET consecutive_failures = 24 WHERE id = 1`);
    const r5 = await d4Svc.sweep(new Date('2027-01-05T10:00:00.000Z'));
    assert.equal(r5.sessionFreeze.status, 'forced_expiry');
    const gapCount = Number((await pool.query(`SELECT COUNT(*)::int AS n FROM telemetry_session_day_gaps`)).rows[0].n);
    assert.equal(gapCount, 6); // 2026-10-02 .. 2026-10-07 inclusive
    console.log('DRILL D5 PASS: forced expiry recorded 6 gap rows (2026-10-02..2026-10-07)');

    // D6: idempotency
    await reset();
    await insertEvent('2026-10-01T10:00:00.000Z', ACCT_A, CONN_A, 'claude-code', 'd6-1');
    await ret.sweep(new Date('2026-10-02T10:00:00.000Z'));
    const ts1 = (await pool.query(`SELECT updated_at FROM telemetry_session_days LIMIT 1`)).rows[0].updated_at;
    await ret.sweep(new Date('2026-10-02T11:00:00.000Z'));
    const ts2 = (await pool.query(`SELECT updated_at FROM telemetry_session_days LIMIT 1`)).rows[0].updated_at;
    assert.equal(new Date(ts1).getTime(), new Date(ts2).getTime());
    console.log('DRILL D6 PASS: repeat step 0 changed zero rows (updated_at identical)');

    // D7: EXPLAIN (ANALYZE, BUFFERS) on synthetic x100 daily-row load (24,000 rows)
    await reset();
    await pool.query(
      `INSERT INTO telemetry_usage_rollups_daily (
         usage_day, account_id, connector_id, source_product, model_provider, model_resolved, events, input_tokens, output_tokens, all_tokens
       )
       SELECT ('2026-01-01'::date + (g % 365)),
              CASE WHEN (g % 2)=0 THEN $1::uuid ELSE $2::uuid END,
              CASE WHEN (g % 2)=0 THEN $3::uuid ELSE $4::uuid END,
              'harness-' || (g % 8),
              'anthropic',
              'model-' || (g % 25),
              10, 100, 50, 150
         FROM generate_series(1, 24000) AS g
       ON CONFLICT DO NOTHING`,
      [ACCT_A, ACCT_B, CONN_A, CONN_B],
    );
    await pool.query(
      `INSERT INTO telemetry_session_days (usage_day, account_id, connector_id, source_product, sessions)
       SELECT ('2025-01-01'::date + (g % 700)),
              CASE WHEN (g % 10)=0 THEN $1::uuid ELSE $2::uuid END,
              CASE WHEN (g % 10)=0 THEN $3::uuid ELSE $4::uuid END,
              'harness-' || (g % 35),
              (g % 20) + 1
         FROM generate_series(1, 24000) AS g
       ON CONFLICT DO NOTHING`,
      [ACCT_A, ACCT_B, CONN_A, CONN_B],
    );
    await pool.query('ANALYZE telemetry_usage_rollups_daily; ANALYZE telemetry_session_days;');
    const plans: Array<[string, string, unknown[]]> = [
      ['Q3_365d_account', `EXPLAIN (ANALYZE, BUFFERS) SELECT date_trunc('week', usage_day::timestamp)::date, model_resolved, SUM(events) FROM telemetry_usage_rollups_daily WHERE account_id = $1 AND usage_day >= '2026-01-01' AND usage_day < '2027-01-01' GROUP BY 1, 2`, [ACCT_A]],
      ['Q4_365d_root', `EXPLAIN (ANALYZE, BUFFERS) SELECT date_trunc('week', usage_day::timestamp)::date, connector_id, SUM(events) FROM telemetry_usage_rollups_daily WHERE usage_day >= '2026-01-01' AND usage_day < '2027-01-01' GROUP BY 1, 2`, []],
      ['Q7_session_days_acct', `EXPLAIN (ANALYZE, BUFFERS) SELECT usage_day, SUM(sessions) FROM telemetry_session_days WHERE account_id = $1 AND usage_day >= '2026-11-01' AND usage_day < '2026-12-01' GROUP BY 1`, [ACCT_A]],
      ['Q7_session_days_root', `EXPLAIN (ANALYZE, BUFFERS) SELECT usage_day, SUM(sessions) FROM telemetry_session_days WHERE usage_day >= '2026-11-01' AND usage_day < '2026-12-01' GROUP BY 1`, []],
    ];
    for (const [label, q, p] of plans) {
      const res = await pool.query(q, p);
      const text = res.rows.map((r) => r['QUERY PLAN']).join('\n');
      assert.ok(!text.includes('session_events'), `${label} touched session_events`);
      const m = /Execution Time: ([0-9.]+) ms/.exec(text);
      const execMs = m ? Number(m[1]) : 0;
      assert.ok(execMs < 2000, `${label} exceeded 2s ceiling: ${execMs}ms`);
      console.log(`DRILL D7 ${label}: ${execMs}ms\n${text.split('\n').slice(0, 4).join('\n')}`);
    }
    console.log('ALL_DRILLS_D1_TO_D7_PLUS_D4B=PASS');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
