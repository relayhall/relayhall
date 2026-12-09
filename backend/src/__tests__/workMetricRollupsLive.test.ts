/**
 * Stats v2 slice S3 (card 529a9c61): migration 231, the work-metric freeze and
 * the backfill, on a disposable migrated PostgreSQL 16 database.
 *
 * Design STATS-V2 v0.2 §5.1, §5.2 (the frozen-day rule, C4) and the Verifier's
 * build note: every day after frozen_through is live, not only today.
 *
 * Connects to `RELAYHALL_TEST_DB_URL` and refuses to skip when unset. Every act
 * it seeds is dated in a week drawn at random between 2037 and 2075, so no
 * other suite's rows (nor an earlier run's append-only rows) fall in its days,
 * and it resets only the four work_metric_* objects it owns.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Pool, PoolClient } from 'pg';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is not set. Run against a disposable migrated PG16 database.');
}
const parsedUrl = new URL(TEST_DB_URL);
const DB_NAME = parsedUrl.pathname.replace(/^\//, '');
if (['relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'relayhall'].includes(DB_NAME)) {
  throw new Error(`Refusing destructive live test on deployment database ${DB_NAME}`);
}
process.env.DB_HOST = parsedUrl.hostname;
process.env.DB_PORT = parsedUrl.port || '5432';
process.env.DB_NAME = DB_NAME;
process.env.DB_USER = decodeURIComponent(parsedUrl.username);
process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password);
process.env.NODE_ENV = 'test';

/* eslint-disable @typescript-eslint/no-var-requires */
import { replayInRolledBackTransaction } from './support/migrationReplay';
import type {
  WorkMetricRollupService as WorkMetricRollupServiceType,
  WorkMetricRow,
  WorkMetric,
} from '../services/WorkMetricRollupService';

const { pool: defaultPool } = require('../db/connection');
const { WorkMetricRollupService, WORK_METRICS } = require('../services/WorkMetricRollupService');
const {
  DOCUMENT_PROPOSAL_CREATE_MARKER,
  DOCUMENT_PROPOSAL_RETIRE_MARKER,
  DOCUMENT_PROPOSAL_RELEASE_MARKER,
} = require('../services/KnowledgeWriteAuditService');

jest.setTimeout(120_000);

const MIGRATION = '231_work_metric_rollups.sql';

// Principals: Account A -> Connector A -> Agent A; Connector A2 under A; Account B -> Connector B -> Agent B.
// (A chain deeper than Agent cannot be stored: the principals chain-shape trigger refuses agent-under-agent.)
const ACCT_A = '31000000-0000-4000-8000-0000000000a1';
const CONN_A = '31000000-0000-4000-8000-0000000000c1';
const CONN_A2 = '31000000-0000-4000-8000-0000000000c2';
const AGENT_A = '31000000-0000-4000-8000-0000000000e1';
const ACCT_B = '31000000-0000-4000-8000-0000000000b1';
const CONN_B = '31000000-0000-4000-8000-0000000000d1';
const AGENT_B = '31000000-0000-4000-8000-0000000000e2';
const PROJ_1 = '31000000-0000-4000-8000-0000000001b1';
const PHASE_1 = '31000000-0000-4000-8000-0000000001c1';
const BINDING_TASK = '31000000-0000-4000-8000-0000000001d1'; // the Task the seeded Agents are bound to (principals_agent_shape)

// The seeded week (UTC). D = a Monday drawn at random (2037-03-09 + 7k days).
const D = new Date(Date.parse('2037-03-09T00:00:00.000Z') + 7 * crypto.randomInt(0, 2000) * 86_400_000)
  .toISOString().slice(0, 10);
const day = (offset: number): string =>
  new Date(Date.parse(`${D}T00:00:00.000Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const at = (offset: number, hhmm = '12:00'): string => `${day(offset)}T${hhmm}:00.000Z`;
/** A moment early on day `offset` (when the hourly freeze would run). */
const nightOf = (offset: number): Date => new Date(at(offset, '00:30'));

type Totals = Record<WorkMetric, number | null>;
const zeroTotals = (): Totals => Object.fromEntries((WORK_METRICS as WorkMetric[]).map((m) => [m, 0])) as Totals;

function sumLive(rows: WorkMetricRow[], usageDay: string): Totals {
  const t = zeroTotals();
  for (const r of rows) if (r.usageDay === usageDay) t[r.metric] = (t[r.metric] ?? 0) + r.value;
  return t;
}

const sortRows = (rows: WorkMetricRow[]): WorkMetricRow[] => [...rows].sort((a, b) =>
  JSON.stringify([a.usageDay, a.metric, a.accountId, a.connectorId, a.projectId, a.detail])
    .localeCompare(JSON.stringify([b.usageDay, b.metric, b.accountId, b.connectorId, b.projectId, b.detail])));

describe('Stats v2 S3: work-metric rollups, freeze and backfill (migration 231, live PG16)', () => {
  let pool: Pool;
  let service: WorkMetricRollupServiceType;
  const alarms: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL, max: 6 });
    service = new WorkMetricRollupService(pool, { emitAlarm: (line: string) => alarms.push(line) });
    await seedPrincipals();
  });

  afterAll(async () => {
    await resetRollups();
    await pool.end();
    await defaultPool.end().catch(() => {});
  });

  beforeEach(async () => {
    await resetRollups();
    await clearSeed();
    alarms.length = 0;
  });

  async function seedPrincipals() {
    await pool.query(
      `INSERT INTO tasks (id, title, status) VALUES ($1::uuid, 'wm231-binding', 'todo') ON CONFLICT (id) DO NOTHING`,
      [BINDING_TASK],
    );
    const rows: Array<[string, string, string, string | null]> = [
      [ACCT_A, 'human', 'wm231_acct_a', null],
      [CONN_A, 'service', 'wm231_conn_a', ACCT_A],
      [CONN_A2, 'service', 'wm231_conn_a2', ACCT_A],
      [AGENT_A, 'agent', 'wm231_agent_a', CONN_A],
      [ACCT_B, 'human', 'wm231_acct_b', null],
      [CONN_B, 'service', 'wm231_conn_b', ACCT_B],
      [AGENT_B, 'agent', 'wm231_agent_b', CONN_B],
    ];
    for (const [id, kind, handle, parent] of rows) {
      await pool.query(
        `INSERT INTO principals (id, kind, handle, display_name, parent_principal_id, status, bound_task_id)
         VALUES ($1::uuid, $2, $3, $3, $4::uuid, 'active', $5::uuid)
         ON CONFLICT (id) DO UPDATE SET parent_principal_id = EXCLUDED.parent_principal_id`,
        [id, kind, handle, parent, kind === 'agent' ? BINDING_TASK : null],
      );
    }
    await pool.query(
      `INSERT INTO projects (id, name) VALUES ($1::uuid, 'wm231 project') ON CONFLICT (id) DO NOTHING`,
      [PROJ_1],
    );
    await pool.query(
      `INSERT INTO phases (id, project_id, name) VALUES ($1::uuid, $2::uuid, 'wm231 phase') ON CONFLICT (id) DO NOTHING`,
      [PHASE_1, PROJ_1],
    );
  }

  async function resetRollups() {
    await pool.query('TRUNCATE work_metric_daily, work_metric_days, work_metric_day_gaps');
    await pool.query(
      `UPDATE work_metric_state
          SET recorded_from = NULL, frozen_through = NULL, backfilled_through = NULL,
              consecutive_failures = 0, last_success_at = NULL, last_failure_at = NULL
        WHERE id = 1`,
    );
    // Agent A back under Connector A (one test re-parents it).
    await pool.query('UPDATE principals SET parent_principal_id = $2 WHERE id = $1', [AGENT_A, CONN_A]);
  }

  /**
   * Remove the seeded acts that can be removed. The stream and the knowledge
   * audits are append-only by trigger, so their 2037 rows stay; every test
   * therefore uses its own days (see `week`), and never counts another test's.
   */
  async function clearSeed() {
    await pool.query(`DELETE FROM reports WHERE title LIKE 'wm231 %'`);
    await pool.query(`DELETE FROM mcp_action_log WHERE observed_at >= $1::timestamptz AND observed_at < $2::timestamptz`, [at(-200), at(200)]);
    await pool.query(
      `DELETE FROM tasks t WHERE t.title LIKE 'wm231 %'
          AND NOT EXISTS (SELECT 1 FROM task_stream_entries e WHERE e.task_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM knowledge_write_audit k WHERE k.task_id = t.id)`,
    );
  }

  // ── seeding helpers ─────────────────────────────────────────────────────────
  async function task(o: {
    createdAt: string; creator?: string | null; owner?: string | null; accountOwner?: string | null;
    status?: string; completedAt?: string | null; project?: string | null;
  }): Promise<string> {
    const res = await pool.query(
      `INSERT INTO tasks (title, status, project_id, created_at, completed_at,
                          creator_principal_id, owner_principal_id, account_owner_principal_id)
       VALUES ($1, $2, $3::uuid, $4::timestamptz, $5::timestamptz, $6::uuid, $7::uuid, $8::uuid)
       RETURNING id`,
      [`wm231 ${crypto.randomUUID()}`, o.status ?? 'todo', o.project ?? null, o.createdAt, o.completedAt ?? null,
        o.creator ?? null, o.owner ?? null, o.accountOwner ?? null],
    );
    return res.rows[0].id;
  }

  async function report(o: { createdAt: string; author: string | null; project?: string | null; handover?: boolean }): Promise<string> {
    const res = await pool.query(
      `INSERT INTO reports (title, content, created_at, author_principal_id, project_id, handover)
       VALUES ($1, 'x', $2::timestamptz, $3::uuid, $4::uuid, $5::jsonb) RETURNING id`,
      [`wm231 ${crypto.randomUUID()}`, o.createdAt, o.author, o.project ?? null,
        o.handover ? JSON.stringify({ summary: 'h' }) : null],
    );
    return res.rows[0].id;
  }

  async function stream(o: { taskId: string; createdAt: string; author: string | null; provenance?: string; eventType?: string }): Promise<string> {
    const res = await pool.query(
      `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, metadata, author_principal_id, created_at)
       VALUES ($1::uuid, $2, $3, 'x', '{}'::jsonb, $4::uuid, $5::timestamptz) RETURNING id`,
      [o.taskId, o.provenance ?? 'authored', o.eventType ?? 'handover.note', o.author, o.createdAt],
    );
    return res.rows[0].id;
  }

  async function mcp(o: { observedAt: string; account: string; connector: string; tool: string; outcome?: 'ok' | 'error'; targetType?: string; targetId?: string }) {
    const sessionRef = `rhp_${crypto.randomBytes(20).toString('base64url').slice(0, 27)}`;
    await pool.query(
      `INSERT INTO mcp_action_log (session_ref, connector_id, account_id, tool_name, target_type, target_id,
                                   outcome, error_code, duration_ms, observed_at)
       VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7, $8, 5, $9::timestamptz)`,
      [sessionRef, o.connector, o.account, o.tool, o.targetType ?? null, o.targetId ?? null,
        o.outcome ?? 'ok', (o.outcome ?? 'ok') === 'error' ? 'not_found' : null, o.observedAt],
    );
  }

  const auditRef = () => `ka_${crypto.randomBytes(16).toString('hex')}`;
  async function audit(o: {
    ref: string; phase: 'intent' | 'outcome'; op: 'propose' | 'preview' | 'commit'; outcome: string; at: string;
    acting: string | null; account: string | null; proposalId?: string | null; marker?: string | null;
    taskId?: string | null; projectId?: string | null;
  }) {
    await pool.query(
      `INSERT INTO knowledge_write_audit (audit_ref, phase, op, outcome, occurred_at, acting_principal_id,
                                          account_principal_id, proposal_id, ref_sha256, task_id, project_id)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $6::uuid, $7::uuid, $8::uuid, $9, $10::uuid, $11::uuid)`,
      [o.ref, o.phase, o.op, o.outcome, o.at, o.acting, o.account, o.proposalId ?? null, o.marker ?? null,
        o.taskId ?? null, o.projectId ?? null],
    );
  }

  /**
   * One knowledge write as the door records it (KnowledgeWriteExecutor):
   * propose intent + outcome 'proposed', then commit intent + outcome.
   * `path` picks where the document marker sits:
   * - 'note': nowhere;
   * - 'json-document': on every propose and commit row (markerExtra, :1510; outcome 'proposed', :1712-1718);
   * - 'upload': on the propose INTENT row only (:2188; the 'proposed' outcome row has none, :2333-2337),
   *   with the commit sent without a kind, so its intent row carries none either. A media upload
   *   (uploadClass 'media') takes the same path and the same create marker.
   * - 'retire' / 'release': the retire / review-release marker on every row.
   */
  async function knowledgeWrite(o: {
    path: 'note' | 'json-document' | 'upload' | 'retire' | 'release'; at: string; acting: string | null; account: string | null;
    commitOutcome?: string; taskId?: string | null; projectId?: string | null;
  }) {
    const proposalId = crypto.randomUUID();
    const marker = o.path === 'json-document' ? DOCUMENT_PROPOSAL_CREATE_MARKER
      : o.path === 'retire' ? DOCUMENT_PROPOSAL_RETIRE_MARKER
        : o.path === 'release' ? DOCUMENT_PROPOSAL_RELEASE_MARKER : null;
    const proposeRef = auditRef();
    const base = { acting: o.acting, account: o.account, taskId: o.taskId ?? null, projectId: o.projectId ?? null };
    await audit({ ...base, ref: proposeRef, phase: 'intent', op: 'propose', outcome: 'dialing', at: o.at,
      marker: o.path === 'upload' ? DOCUMENT_PROPOSAL_CREATE_MARKER : marker });
    await audit({ ...base, ref: proposeRef, phase: 'outcome', op: 'propose', outcome: 'proposed', at: o.at, proposalId, marker });
    const commitRef = auditRef();
    await audit({ ...base, ref: commitRef, phase: 'intent', op: 'commit', outcome: 'dialing', at: o.at, proposalId, marker });
    await audit({ ...base, ref: commitRef, phase: 'outcome', op: 'commit', outcome: o.commitOutcome ?? 'committed', at: o.at, proposalId,
      marker: (o.commitOutcome ?? 'committed') === 'committed' ? crypto.createHash('sha256').update(proposalId).digest('hex') : marker });
  }

  async function search(o: { at: string; caller: string | null }) {
    await pool.query(
      `INSERT INTO knowledge_search_audit (audit_ref, occurred_at, caller_principal_id, query_text)
       VALUES ($1, $2::timestamptz, $3::uuid, 'wm231')`,
      [`wm231_${crypto.randomUUID()}`, o.at, o.caller],
    );
  }

  async function redact(entryId: string, mode: 'tombstone' | 'author-erasure', authorAfter: string | null) {
    const client: PoolClient = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relayhall.stream_redaction_actor', $1, true)`, [ACCT_A]);
      await client.query(`SELECT set_config('relayhall.stream_redaction_mode', $1, true)`, [mode]);
      await client.query(`SELECT set_config('relayhall.stream_redaction_reason', 'personal-data', true)`);
      await client.query(`SELECT set_config('relayhall.stream_redaction_hmac', $1, true)`, ['a'.repeat(64)]);
      if (mode === 'author-erasure') {
        await client.query('UPDATE task_stream_entries SET author_principal_id = $2 WHERE id = $1', [entryId, authorAfter]);
      } else {
        await client.query(`UPDATE task_stream_entries SET content = '[redacted]' WHERE id = $1`, [entryId]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async function snapshot(usageDay: string) {
    const w = await service.writtenDay(usageDay);
    return w ? { origin: w.origin, gap: w.gap, rows: sortRows(w.rows) } : null;
  }

  /**
   * Every metric once or more on day `o`, with attribution variety. Returns the
   * expected per-metric totals of that day and the ids later tests mutate.
   */
  async function seedCatalogueDay(o: number) {
    const t = (hh: string) => at(o, hh);
    // W1 Tasks created: by an Agent (-> Connector A, Account A), by Account A itself, by nobody, by Agent B.
    const tAgent = await task({ createdAt: t('09:00'), creator: AGENT_A, project: PROJ_1 });
    await task({ createdAt: t('09:05'), creator: ACCT_A });
    await task({ createdAt: t('09:10'), creator: null });
    await task({ createdAt: t('09:15'), creator: AGENT_B });
    // W2 completions: one completed (claimant Connector A); one with no claimant (Account owner B);
    // one completed and reopened before the freeze with completed_at kept (PATCH path) -> not counted.
    const tDone = await task({ createdAt: t('08:00'), creator: ACCT_A, owner: CONN_A, status: 'completed', completedAt: t('10:00'), project: PROJ_1 });
    const tDoneB = await task({ createdAt: t('08:01'), creator: ACCT_B, owner: null, accountOwner: ACCT_B, status: 'archived', completedAt: t('10:30') });
    await task({ createdAt: t('08:02'), creator: ACCT_A, owner: CONN_A, status: 'todo', completedAt: t('11:00') });
    // W3/W4 Reports: one with a handover; one soft-deleted the same day (still counted); one by an Agent.
    const rHand = await report({ createdAt: t('12:00'), author: ACCT_B, handover: true });
    const rSoft = await report({ createdAt: t('12:10'), author: AGENT_A, project: PROJ_1 });
    await pool.query(`UPDATE reports SET deleted_at = $2::timestamptz WHERE id = $1`, [rSoft, t('12:20')]);
    const rHard = await report({ createdAt: t('12:30'), author: AGENT_A });
    // W5/W6 stream: two comments (one redacted the same day), one handover, one system entry (not counted).
    const sComment = await stream({ taskId: tAgent, createdAt: t('13:00'), author: ACCT_B });
    const sRedacted = await stream({ taskId: tAgent, createdAt: t('13:05'), author: AGENT_A });
    await redact(sRedacted, 'tombstone', null);
    await stream({ taskId: tAgent, createdAt: t('13:10'), author: AGENT_A, eventType: 'handover.finish' });
    await stream({ taskId: tAgent, createdAt: t('13:15'), author: null, provenance: 'system', eventType: 'task.updated' });
    // W7 MCP actions: two ok and one error on a Task of Project 1; one on a phase; one on Account B.
    await mcp({ observedAt: t('14:00'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_task_get', targetType: 'task', targetId: tAgent });
    await mcp({ observedAt: t('14:01'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_task_get', targetType: 'task', targetId: tAgent });
    await mcp({ observedAt: t('14:02'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_task_get', outcome: 'error', targetType: 'task', targetId: tAgent });
    await mcp({ observedAt: t('14:03'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_phase_get', targetType: 'phase', targetId: PHASE_1 });
    await mcp({ observedAt: t('14:04'), account: ACCT_B, connector: CONN_B, tool: 'relayhall_report_search' });
    // W8/W9 knowledge: a note, a JSON document, an upload document, a retire, a review-release, a refused commit.
    await knowledgeWrite({ path: 'note', at: t('15:00'), acting: AGENT_A, account: ACCT_A, taskId: tAgent, projectId: PROJ_1 });
    await knowledgeWrite({ path: 'json-document', at: t('15:01'), acting: ACCT_B, account: ACCT_B });
    await knowledgeWrite({ path: 'upload', at: t('15:02'), acting: CONN_B, account: ACCT_B });
    await knowledgeWrite({ path: 'retire', at: t('15:03'), acting: ACCT_B, account: ACCT_B });
    await knowledgeWrite({ path: 'release', at: t('15:04'), acting: ACCT_B, account: ACCT_B });
    await knowledgeWrite({ path: 'note', at: t('15:05'), acting: ACCT_B, account: ACCT_B, commitOutcome: 'source_unavailable' });
    // W10 searches.
    await search({ at: t('16:00'), caller: ACCT_B });
    await search({ at: t('16:01'), caller: AGENT_B });

    const expected: Totals = {
      ...zeroTotals(),
      task_created: 7,
      task_completed: 2,
      report_created: 3,
      report_handover: 1,
      comment: 2,
      handover_finish: 1,
      mcp_action: 5,
      mcp_action_error: 1,
      knowledge_note: 1,
      knowledge_document: 2,
      knowledge_search: 2,
    };
    return { expected, tAgent, tDone, tDoneB, rHand, rSoft, rHard, sComment, sRedacted };
  }

  // ── the migration ───────────────────────────────────────────────────────────
  test('migration 231 replays twice in a rolled-back transaction and leaves the schema unchanged', async () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../migrations', MIGRATION), 'utf8');
    const seen = await replayInRolledBackTransaction(pool, MIGRATION, async (client) => {
      await client.query(sql);
      await client.query(sql);
      const tables = await client.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'work_metric_%' ORDER BY 1`,
      );
      const indexes = await client.query(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = 'public' AND indexname IN ('idx_task_stream_entries_created_at', 'idx_tasks_completed_at')
          ORDER BY 1`,
      );
      const state = await client.query('SELECT COUNT(*)::int AS n FROM work_metric_state');
      await client.query('ROLLBACK');
      return { tables: tables.rows.map((r) => r.tablename), indexes: indexes.rows, stateRows: state.rows[0].n };
    });
    expect(seen.tables).toEqual(['work_metric_daily', 'work_metric_day_gaps', 'work_metric_days', 'work_metric_state']);
    expect(seen.stateRows).toBe(1);
    expect(seen.indexes).toEqual([
      { indexname: 'idx_task_stream_entries_created_at', indexdef: 'CREATE INDEX idx_task_stream_entries_created_at ON public.task_stream_entries USING btree (created_at)' },
      { indexname: 'idx_tasks_completed_at', indexdef: 'CREATE INDEX idx_tasks_completed_at ON public.tasks USING btree (completed_at) WHERE (completed_at IS NOT NULL)' },
    ]);
  });

  test('migration 231 adds no trigger and the rollup tables refuse malformed rows', async () => {
    const triggers = await pool.query(
      `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal
          AND tgrelid::regclass::text IN ('work_metric_daily', 'work_metric_days', 'work_metric_day_gaps', 'work_metric_state')`,
    );
    expect(triggers.rows).toEqual([]);
    await expect(pool.query(
      `INSERT INTO work_metric_daily (usage_day, metric, detail, value) VALUES ('2037-01-01', 'comment', 'relayhall_task_get', 1)`,
    )).rejects.toThrow(/work_metric_daily_detail_shape/);
    await expect(pool.query(
      `INSERT INTO work_metric_daily (usage_day, metric, detail, value) VALUES ('2037-01-01', 'mcp_action', '', 1)`,
    )).rejects.toThrow(/work_metric_daily_detail_shape/);
    await expect(pool.query(
      `INSERT INTO work_metric_days (usage_day, origin) VALUES ('2037-01-01', 'live')`,
    )).rejects.toThrow(/check/i);
  });

  // ── C4 test 2: freeze = live at the freeze ──────────────────────────────────
  test('C4: the value the freeze writes equals the live recount taken at the same moment, metric by metric', async () => {
    const { expected } = await seedCatalogueDay(0);
    // Neighbouring days carry acts that must not leak into D.
    await task({ createdAt: at(-1, '23:59'), creator: ACCT_A });
    await task({ createdAt: at(1, '00:00'), creator: ACCT_A });

    const live = await service.liveRows(day(0), day(1));
    expect(sumLive(live, day(0))).toEqual(expected);

    const outcome = await service.freeze(nightOf(1));
    expect(outcome).toMatchObject({ status: 'frozen', writtenDays: [day(0)], frozenThrough: day(0), recordedFrom: day(0) });
    const frozen = await service.writtenDay(day(0));
    expect(frozen?.origin).toBe('frozen');
    expect(frozen?.totals).toEqual(expected);
    expect(sortRows(frozen!.rows)).toEqual(sortRows(live.filter((r) => r.usageDay === day(0))));

    // Attribution (§4): Agent -> its Connector and Account; Account's own act -> no Connector; no actor -> unattributed.
    const created = frozen!.rows.filter((r) => r.metric === 'task_created');
    expect(created).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: ACCT_A, connectorId: CONN_A, projectId: PROJ_1, value: 1 }),
      expect.objectContaining({ accountId: ACCT_A, connectorId: null, projectId: null, value: 2 }),
      expect.objectContaining({ accountId: ACCT_A, connectorId: null, projectId: PROJ_1, value: 1 }),
      expect.objectContaining({ accountId: ACCT_B, connectorId: null, projectId: null, value: 1 }),
      expect.objectContaining({ accountId: ACCT_B, connectorId: CONN_B, projectId: null, value: 1 }),
      expect.objectContaining({ accountId: null, connectorId: null, projectId: null, value: 1 }),
    ]));
    expect(created.reduce((n, r) => n + r.value, 0)).toBe(7);
    expect(frozen!.rows.filter((r) => r.metric === 'task_completed')).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: ACCT_A, connectorId: CONN_A, projectId: PROJ_1, value: 1 }),
      expect.objectContaining({ accountId: ACCT_B, connectorId: null, value: 1 }),
    ]));
    // MCP: tool name in detail; Project from the target Task / phase.
    expect(frozen!.rows.filter((r) => r.metric === 'mcp_action')).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: ACCT_A, connectorId: CONN_A, projectId: PROJ_1, detail: 'relayhall_task_get', value: 3 }),
      expect.objectContaining({ accountId: ACCT_A, connectorId: CONN_A, projectId: PROJ_1, detail: 'relayhall_phase_get', value: 1 }),
      expect.objectContaining({ accountId: ACCT_B, connectorId: CONN_B, projectId: null, detail: 'relayhall_report_search', value: 1 }),
    ]));
    // Knowledge searches: an Agent's search goes to its Connector and Account.
    expect(frozen!.rows.filter((r) => r.metric === 'knowledge_search')).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: ACCT_B, connectorId: null, value: 1 }),
      expect.objectContaining({ accountId: ACCT_B, connectorId: CONN_B, value: 1 }),
    ]));
  });

  test('W8/W9: a note, a JSON document and an upload (document or media) are classified apart; retire, release and refusals count nothing', async () => {
    const o = 30;
    await knowledgeWrite({ path: 'note', at: at(o, '08:00'), acting: AGENT_A, account: ACCT_A });
    await knowledgeWrite({ path: 'note', at: at(o, '08:01'), acting: null, account: ACCT_B });
    await knowledgeWrite({ path: 'json-document', at: at(o, '08:02'), acting: ACCT_A, account: ACCT_A });
    await knowledgeWrite({ path: 'upload', at: at(o, '08:03'), acting: CONN_A, account: ACCT_A });
    await knowledgeWrite({ path: 'upload', at: at(o, '08:04'), acting: CONN_A, account: ACCT_A });
    await knowledgeWrite({ path: 'retire', at: at(o, '08:05'), acting: ACCT_A, account: ACCT_A });
    await knowledgeWrite({ path: 'release', at: at(o, '08:06'), acting: ACCT_A, account: ACCT_A });
    await knowledgeWrite({ path: 'json-document', at: at(o, '08:07'), acting: ACCT_A, account: ACCT_A, commitOutcome: 'refused_arms' });
    const rows = (await service.liveRows(day(o), day(o + 1))).filter((r) => r.metric.startsWith('knowledge_'));
    expect(sortRows(rows)).toEqual(sortRows([
      { usageDay: day(o), metric: 'knowledge_note', accountId: ACCT_A, connectorId: CONN_A, projectId: null, detail: '', value: 1 },
      // No acting principal: the audit's own Account, no Connector.
      { usageDay: day(o), metric: 'knowledge_note', accountId: ACCT_B, connectorId: null, projectId: null, detail: '', value: 1 },
      { usageDay: day(o), metric: 'knowledge_document', accountId: ACCT_A, connectorId: null, projectId: null, detail: '', value: 1 },
      { usageDay: day(o), metric: 'knowledge_document', accountId: ACCT_A, connectorId: CONN_A, projectId: null, detail: '', value: 2 },
    ]));
  });

  // ── C4 test 1: immutability ─────────────────────────────────────────────────
  test('C4: a frozen day is never corrected: reopen, re-complete, soft-delete, hard-delete, redact and re-attribute leave it unchanged', async () => {
    const o = 7;
    const s = await seedCatalogueDay(o);
    expect((await service.freeze(nightOf(o + 1))).writtenDays).toEqual([day(o)]);
    const before = await snapshot(day(o));
    expect(before?.rows.length).toBeGreaterThan(10);

    // Reopen (the Verifier-return path clears completed_at) and re-complete two days later.
    await pool.query(`UPDATE tasks SET status = 'todo', completed_at = NULL WHERE id = $1`, [s.tDone]);
    await pool.query(`UPDATE tasks SET status = 'completed', completed_at = $2::timestamptz WHERE id = $1`, [s.tDone, at(o + 2)]);
    // Soft-delete and hard-delete Reports of the frozen day.
    await pool.query(`UPDATE reports SET deleted_at = NOW() WHERE id = $1`, [s.rHand]);
    await pool.query('DELETE FROM reports WHERE id = $1', [s.rHard]);
    // Redact a comment, and erase the author of another.
    await redact(s.sComment, 'author-erasure', null);
    // Re-attribute: a completed Task with no claimant changes Account owner (creator_principal_id is immutable by
    // trigger); the Agent moves to another Connector.
    await pool.query('UPDATE tasks SET account_owner_principal_id = $2 WHERE id = $1', [s.tDoneB, ACCT_A]);
    await pool.query('UPDATE principals SET parent_principal_id = $2 WHERE id = $1', [AGENT_A, CONN_A2]);

    // The live recount of the day has moved...
    const liveAfter = sumLive(await service.liveRows(day(o), day(o + 1)), day(o));
    expect(liveAfter.task_completed).toBe(1);
    expect(sumLive((await service.liveRows(day(o), day(o + 1))).filter((r) => r.metric === 'task_completed' && r.accountId === ACCT_A), day(o)).task_completed).toBe(1);
    expect(liveAfter.report_created).toBe(2);

    // ...the freeze runs again (later nights) and the frozen day is byte-for-byte what it was.
    const again = await service.freeze(nightOf(o + 4));
    expect(again.writtenDays).toEqual([day(o + 1), day(o + 2), day(o + 3)]);
    expect(await snapshot(day(o))).toEqual(before);
    // A direct second write of the frozen day, as either origin, is refused by construction.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await service.writeDays(client, [day(o)], 'frozen', nightOf(o + 5))).toEqual({ written: [], gaps: [] });
      expect(await service.writeDays(client, [day(o)], 'backfilled', nightOf(o + 5))).toEqual({ written: [], gaps: [] });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await snapshot(day(o))).toEqual(before);
  });

  // ── C4 test 4: repeat completion ───────────────────────────────────────────
  test('C4: complete Monday, freeze, reopen, complete Friday, freeze: the week counts 2 completions', async () => {
    const o = 14; // Monday
    const id = await task({ createdAt: at(o - 1), creator: ACCT_A, owner: CONN_A, status: 'completed', completedAt: at(o, '10:00') });
    expect((await service.freeze(nightOf(o + 1))).writtenDays).toEqual([day(o)]);
    // Wednesday: returned by the Verifier (TaskReviewAttemptService.ts:380 clears completed_at on a non-completed verdict).
    await pool.query(`UPDATE tasks SET status = 'todo', completed_at = NULL WHERE id = $1`, [id]);
    // Friday: passed (TaskReviewAttemptService.ts:380 writes NOW()).
    await pool.query(`UPDATE tasks SET status = 'completed', completed_at = $2::timestamptz WHERE id = $1`, [id, at(o + 4, '16:00')]);
    const second = await service.freeze(nightOf(o + 5));
    expect(second.writtenDays).toEqual([day(o + 1), day(o + 2), day(o + 3), day(o + 4)]);
    let week = 0;
    for (let i = 0; i < 5; i += 1) week += (await service.writtenDay(day(o + i)))!.totals.task_completed ?? 0;
    expect(week).toBe(2);
    expect((await service.writtenDay(day(o)))!.totals.task_completed).toBe(1);
    expect((await service.writtenDay(day(o + 4)))!.totals.task_completed).toBe(1);
  });

  test('substrate note: a re-completion through PATCH keeps the first completed_at (TaskManagerDB.ts:4433), so it counts once', async () => {
    const o = 21;
    const id = await task({ createdAt: at(o - 1), creator: ACCT_A, owner: CONN_A, status: 'completed', completedAt: at(o, '10:00') });
    await service.freeze(nightOf(o + 1));
    // PATCH status moves never clear completed_at, and set it only when it is NULL.
    await pool.query(`UPDATE tasks SET status = 'in-progress' WHERE id = $1`, [id]);
    await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [id]);
    await service.freeze(nightOf(o + 5));
    let week = 0;
    for (let i = 0; i < 5; i += 1) week += (await service.writtenDay(day(o + i)))!.totals.task_completed ?? 0;
    expect(week).toBe(1);
  });

  // ── C4 test 3: backfill never overwrites ───────────────────────────────────
  test('C4: the backfill fills only unwritten days before recorded_from, marks them, equals the live recount, and never touches a frozen day', async () => {
    const o = 40;
    // Before the first freeze the backfill is refused.
    await expect(service.backfill({ from: day(o - 3) })).rejects.toMatchObject({ code: 'FREEZE_NOT_STARTED' });

    await seedCatalogueDay(o);
    for (const b of [-3, -2, -1]) {
      await task({ createdAt: at(o + b, '09:00'), creator: AGENT_A, project: PROJ_1 });
      await report({ createdAt: at(o + b, '10:00'), author: ACCT_B, handover: true });
      await mcp({ observedAt: at(o + b, '11:00'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_task_list' });
    }
    expect((await service.freeze(nightOf(o + 1))).writtenDays).toEqual([day(o)]);
    const frozenBefore = await snapshot(day(o));

    const liveAtBackfill = await service.liveRows(day(o - 3), day(o));
    // `to` past recorded_from is clamped to the day before it.
    const filled = await service.backfill({ from: day(o - 3), to: day(o + 5), chunkDays: 2, now: nightOf(o + 1) });
    expect(filled).toMatchObject({ to: day(o - 1), writtenDays: [day(o - 3), day(o - 2), day(o - 1)], skippedDays: [], gapDays: [], backfilledThrough: day(o - 1) });
    for (const b of [-3, -2, -1]) {
      const w = await service.writtenDay(day(o + b));
      expect(w?.origin).toBe('backfilled');
      expect(sortRows(w!.rows)).toEqual(sortRows(liveAtBackfill.filter((r) => r.usageDay === day(o + b))));
      expect(w!.totals).toMatchObject({ task_created: 1, report_created: 1, report_handover: 1, mcp_action: 1 });
    }
    expect(await snapshot(day(o))).toEqual(frozenBefore);

    // A backfilled day is itself written once: a later change and a re-run leave it alone.
    const backfilledBefore = await snapshot(day(o - 2));
    await task({ createdAt: at(o - 2, '18:00'), creator: ACCT_A });
    const rerun = await service.backfill({ from: day(o - 3), now: nightOf(o + 2) });
    expect(rerun).toMatchObject({ writtenDays: [], skippedDays: [day(o - 3), day(o - 2), day(o - 1)] });
    expect(await snapshot(day(o - 2))).toEqual(backfilledBefore);
    const state = await service.state();
    expect(state).toMatchObject({ recordedFrom: day(o), frozenThrough: day(o), backfilledThrough: day(o - 1) });
  });

  // ── the frozen / live boundary (build note: every day after frozen_through is live) ──
  test('boundary: only closed days are written; every day after frozen_through stays live until a freeze writes it, missed nights and failures included', async () => {
    const o = 50;
    for (let i = 0; i <= 9; i += 1) await task({ createdAt: at(o + i, '12:00'), creator: ACCT_A });

    // First freeze: yesterday only; today has no row.
    const first = await service.freeze(nightOf(o + 1));
    expect(first).toMatchObject({ status: 'frozen', writtenDays: [day(o)], frozenThrough: day(o), recordedFrom: day(o) });
    expect(await service.writtenDay(day(o + 1))).toBeNull();
    // A second run the same night writes nothing.
    expect(await service.freeze(new Date(at(o + 1, '01:30')))).toMatchObject({ status: 'up_to_date', writtenDays: [] });
    // Even late on day o+1, day o+1 is open: nothing is written for it.
    expect(await service.freeze(new Date(at(o + 1, '23:59')))).toMatchObject({ status: 'up_to_date', writtenDays: [] });

    // Three missed nights: the next run writes every day after frozen_through, not only yesterday.
    const catchUp = await service.freeze(nightOf(o + 5));
    expect(catchUp).toMatchObject({ status: 'frozen', writtenDays: [day(o + 1), day(o + 2), day(o + 3), day(o + 4)], frozenThrough: day(o + 4), recordedFrom: day(o) });
    for (let i = 1; i <= 4; i += 1) expect((await service.writtenDay(day(o + i)))!.totals.task_created).toBe(1);
    expect(await service.writtenDay(day(o + 5))).toBeNull();

    // A failed freeze writes nothing and moves nothing: the days after frozen_through stay live.
    const failing = new WorkMetricRollupService(pool, {
      emitAlarm: (line: string) => alarms.push(line),
      freezeHook: { beforeWrite: async () => { throw new Error('injected'); } },
    });
    expect(await failing.freeze(nightOf(o + 7))).toMatchObject({ status: 'failed', frozenThrough: day(o + 4), consecutiveFailures: 1 });
    expect(await failing.freeze(nightOf(o + 8))).toMatchObject({ status: 'failed', frozenThrough: day(o + 4), consecutiveFailures: 2 });
    expect(alarms.some((l) => l.includes('work-metric freeze FAILED (consecutive=2)'))).toBe(true);
    for (const i of [5, 6, 7]) expect(await service.writtenDay(day(o + i))).toBeNull();
    expect(await service.state()).toMatchObject({ frozenThrough: day(o + 4), consecutiveFailures: 2 });

    // The next good night writes them all and resets the failure count.
    const recovered = await service.freeze(nightOf(o + 9));
    expect(recovered).toMatchObject({ status: 'frozen', writtenDays: [day(o + 5), day(o + 6), day(o + 7), day(o + 8)], frozenThrough: day(o + 8), consecutiveFailures: 0 });
    expect(await service.writtenDay(day(o + 9))).toBeNull();
    const days = await pool.query(`SELECT usage_day::text AS d, origin FROM work_metric_days ORDER BY 1`);
    expect(days.rows).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ d: day(o + i), origin: 'frozen' })));
  });

  // ── gap days ────────────────────────────────────────────────────────────────
  test('a written day whose MCP actions are past the log retention reads MCP figures as null (not recorded), never zero', async () => {
    const o = 70;
    const old = o - 120; // well past the 90-day action-log retention at the backfill moment
    await task({ createdAt: at(old, '09:00'), creator: ACCT_A });
    await mcp({ observedAt: at(old, '10:00'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_task_get' });
    await mcp({ observedAt: at(o - 1, '10:00'), account: ACCT_A, connector: CONN_A, tool: 'relayhall_task_get' });
    await service.freeze(nightOf(o + 1));
    const filled = await service.backfill({ from: day(old), to: day(old), now: nightOf(o + 1) });
    expect(filled.gapDays).toEqual([day(old)]);
    const gap = await service.writtenDay(day(old));
    expect(gap).toMatchObject({ origin: 'backfilled', gap: true });
    expect(gap!.totals.mcp_action).toBeNull();
    expect(gap!.totals.mcp_action_error).toBeNull();
    expect(gap!.totals.task_created).toBe(1);
    expect(gap!.rows.some((r) => r.metric.startsWith('mcp_'))).toBe(false);
    const recent = await service.backfill({ from: day(o - 1), now: nightOf(o + 1) });
    expect(recent.gapDays).toEqual([]);
    expect((await service.writtenDay(day(o - 1)))!.totals.mcp_action).toBe(1);
    const gaps = await pool.query(`SELECT usage_day::text AS d, reason FROM work_metric_day_gaps`);
    expect(gaps.rows).toEqual([{ d: day(old), reason: 'mcp_action_log_expired' }]);
  });
});
