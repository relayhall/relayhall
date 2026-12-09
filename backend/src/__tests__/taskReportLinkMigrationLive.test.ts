/**
 * Card f3322b25 (owner ruling E767, ratified design E830 section 4): migration
 * 191 and the release drain preflight, on a real PostgreSQL.
 *
 * Migration 191 is the newest migration, and it only adds the four unlink
 * columns, their CHECKs and two backfills. So the suite rewinds the table to
 * its 190 shape INSIDE one transaction (drops exactly what 191 adds, then
 * proves the column list equals the pre-unlink list), seeds fixtures, executes
 * the immutable 191 file text, asserts, and rolls everything back. A shared
 * database is therefore left exactly as it was.
 *
 * What it proves, on stored rows:
 *   - the forward backfill (I2) adds one row per (Task, Report) pair in
 *     task_ids that had none: created_by NULL, created_at = the Report's
 *     created_at; deleted Reports, native verdict Reports, absent Tasks and
 *     duplicate task_ids entries are handled; the count equals an independent
 *     computation of the missing pairs over the whole database;
 *   - the reverse backfill (I1) appends each missing Task once, duplicate
 *     reference rows included, and never touches a deleted Report;
 *   - afterwards I1 holds over the whole database and I2 holds except for
 *     verdict Reports and Tasks that no longer exist;
 *   - the migration completes with live and stale in-flight review rows
 *     present (it holds no drain guard and never raises), and replays as a no-op;
 *   - the all-or-none CHECK refuses a partial unlink row, the basis CHECK an
 *     unknown basis;
 *   - database/release-review-drain-preflight.sql, executed as text, lists the
 *     live review rows only (stale and terminal rows excluded), and the
 *     wrapper database/release-review-drain-preflight.sh exits 3 (hold) while
 *     live rows exist, 0 once drained, 1 when it cannot run. The wrapper runs
 *     for real under bash; only `docker compose` is replaced by a shim that
 *     feeds the same SQL to this database (the suite has no Compose project),
 *     scoped to a scratch schema holding copies of the two review tables.
 *
 * Every test name starts `E767 migration `. It FAILS (never skips) without
 * RELAYHALL_TEST_DB_URL (`npm run test:task-report-link-migration`).
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { replayInRolledBackTransaction, replayedChecks, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { laterRedefinitions, MIGRATIONS_DIR } from './support/migrationReplayCensus';

const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the migration 191 suite; it never skips');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(database);
const ci = process.env.CI === 'true' && parsed.hostname === 'postgres' && database === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database)
  || (!local && !ci)) {
  throw new Error('The migration 191 suite requires an explicitly disposable local test database or the CI service database');
}
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV: 'test',
});

const { pool } = require('../db/connection');
const { IDEMPOTENT_OPERATIONS } = require('../middleware/idempotency');

jest.setTimeout(120000);

const REPO = path.resolve(__dirname, '..', '..', '..');
const MIGRATION = fs.readFileSync(path.join(REPO, 'backend', 'src', 'migrations', '191_task_report_link_unlink.sql'), 'utf8');
const PREFLIGHT_SQL_PATH = path.join(REPO, 'database', 'release-review-drain-preflight.sql');
const PREFLIGHT_SH_PATH = path.join(REPO, 'database', 'release-review-drain-preflight.sh');
const PREFLIGHT_SQL = fs.readFileSync(PREFLIGHT_SQL_PATH, 'utf8');
const RUN = crypto.randomBytes(4).toString('hex');
const tag = () => `trlm-${RUN}-${crypto.randomBytes(4).toString('hex')}`;
const hex64 = () => crypto.randomBytes(32).toString('hex');
/** The columns task_references had at 190 (the fixed public list 191 keeps readers on). */
const COLUMNS_190 = ['id', 'task_id', 'kind', 'target_id', 'target_uri', 'label', 'metadata', 'created_by_principal_id', 'original_task_link_id', 'created_at'];
const UNLINK_COLUMNS = ['unlinked_at', 'unlinked_by_principal_id', 'unlink_basis', 'unlink_reason'];
/** Columns added by later migrations (223_knowledge_document_attachments) that stay untouched across 190 <-> 191 replay. */
const POST_191_COLUMNS = new Set(['document_source_id', 'document_descriptor_version', 'document_compartment_id', 'document_ref']);

type Client = { query: (text: string, params?: unknown[]) => Promise<any>; release: () => void };
const MIGRATION_192_FILE = '192_task_report_link_idempotency.sql';
const MIGRATION_192 = fs.readFileSync(path.join(REPO, 'backend', 'src', 'migrations', MIGRATION_192_FILE), 'utf8');
const MIGRATION_166 = fs.readFileSync(path.join(REPO, 'backend', 'src', 'migrations', '166_plugin_availability_settings.sql'), 'utf8');
const LINK_OPERATIONS = ['task.report.link', 'task.report.unlink'];

afterAll(async () => { await pool.end(); });

async function columns(client: Client): Promise<string[]> {
  return (await client.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'task_references' ORDER BY ordinal_position`)).rows
    .map((row: any) => String(row.column_name))
    .filter((name: string) => !POST_191_COLUMNS.has(name));
}
async function violation(client: Client, text: string, params: unknown[] = []): Promise<string | null> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(text, params);
    await client.query('RELEASE SAVEPOINT probe');
    return null;
  } catch (error: any) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    return String(error?.constraint ?? error?.code ?? 'error');
  }
}

describe('E767 migration 191 on rows', () => {
  test('E767 migration backfills both directions exactly, excludes verdict and deleted Reports, never raises on in-flight reviews, and replays as a no-op', async () => {
    const client: Client = await pool.connect();
    try {
      await client.query('BEGIN');
      // ── rewind to the 190 shape: exactly what 191 adds ──
      await client.query('ALTER TABLE task_references DROP CONSTRAINT IF EXISTS task_references_unlink_all_or_none');
      await client.query(`ALTER TABLE task_references ${UNLINK_COLUMNS.map(column => `DROP COLUMN ${column}`).join(', ')}`);
      expect(await columns(client)).toEqual(COLUMNS_190);

      // ── fixtures ──
      const person = (await client.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active','user') RETURNING id", [tag()])).rows[0].id;
      const service = (await client.query(
        `INSERT INTO principals(kind,handle,display_name,status,role,parent_principal_id,purpose,own_expression)
         VALUES('service',$1,$1,'active','user',$2,'migration fixture','{"scopes":"parent","objects":"parent"}'::jsonb) RETURNING id`, [tag(), person])).rows[0].id;
      const serviceId = (await client.query(
        `INSERT INTO services(slug,name,kind,status,principal_id,current_descriptor_version) VALUES($1,$1,'connector','published',$2,1) RETURNING id`, [tag(), service])).rows[0].id;
      await client.query(`INSERT INTO service_descriptor_versions(service_id,version,descriptor,content_hash) VALUES($1,1,'{"options":[]}'::jsonb,$2)`, [serviceId, hex64()]);
      const task = async (status = 'in-progress') => (await client.query(
        `INSERT INTO tasks(title,status,visibility,creator_principal_id,owner_principal_id,shepherd_principal_id,verifier_principal_id)
         VALUES($1,$2,'private',$3,$3,$3,$4) RETURNING id`, [tag(), status, person, service])).rows[0].id as string;
      const report = async (taskIds: string[], opts: { deleted?: boolean; minutesAgo?: number } = {}) => (await client.query(
        `INSERT INTO reports(title,content,author,author_principal_id,visibility,task_ids,created_at,updated_at,deleted_at)
         VALUES($1,'fixture','migration-fixture',$2,'default',$3::uuid[],NOW() - make_interval(mins => $4),NOW(),CASE WHEN $5::boolean THEN NOW() END) RETURNING id, created_at`,
        [tag(), person, taskIds, opts.minutesAgo ?? 90, Boolean(opts.deleted)])).rows[0] as { id: string; created_at: Date };
      const ref = async (taskId: string, reportId: string) => client.query(
        `INSERT INTO task_references(task_id,kind,target_id,target_uri,label,metadata,created_by_principal_id) VALUES($1,'report',$2,$3,'fixture','{"source":"fixture"}'::jsonb,$4)`,
        [taskId, reportId, `/reports/${reportId}`, person]);
      const [t1, t2, t3, t4, t5, t6, t7] = [await task(), await task(), await task(), await task('completed'), await task(), await task(), await task()];
      const taskIdsOnly = await report([t1, t7]);                 // two missing rows
      const referenceOnly = await report([]); await ref(t2, referenceOnly.id);
      const both = await report([t3]); await ref(t3, both.id);
      const deletedTaskIds = await report([t1], { deleted: true }); // deleted: no forward row
      const deletedReference = await report([], { deleted: true }); await ref(t2, deletedReference.id); // deleted: no reverse append
      const verdict = await report([t4]);                          // native verdict Report: excluded
      const duplicateRows = await report([]); await ref(t5, duplicateRows.id); await ref(t5, duplicateRows.id);
      const duplicateTaskIds = await report([t6, t6]);
      const absentTask = await report([crypto.randomUUID()]);       // a Task id that names no Task
      const nativeRow = async (taskId: string, state: string, requestExpires: string, leaseExpires: string | null, verdictReport: string | null = null) =>
        (await client.query(
          `INSERT INTO task_native_reviews(task_id,service_id,descriptor_version,verifier_principal_id,requested_by_principal_id,request_key,state,
                                           input_digest,review_scope,criteria,report_ids,request_expires_at,lease_expires_at,verdict)
           VALUES($1,$2,1,$3,$4,$5,$6,$7,'{"kind":"task_final"}'::jsonb,'[]'::jsonb,'{}'::uuid[],NOW() + $8::interval,NOW() + $9::interval,$10::jsonb) RETURNING id`,
          [taskId, serviceId, service, person, crypto.randomUUID(), state, hex64(), requestExpires, leaseExpires,
            verdictReport ? JSON.stringify({ reportId: verdictReport }) : null])).rows[0].id;
      await nativeRow(t4, 'passed', '-1 hour', null, verdict.id);
      // In-flight review rows, live and stale, on the Tasks the backfill touches.
      await nativeRow(t1, 'pending', '1 hour', null);
      await nativeRow(t2, 'pending', '-1 hour', null);
      await nativeRow(t7, 'leased', '1 hour', '10 minutes');
      await nativeRow(t3, 'leased', '1 hour', '-10 minutes');
      const attemptRow = async (taskId: string, status: string, deadline: string | null) => {
        const id = crypto.randomUUID(); const n = Number((await client.query('SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM task_review_attempts WHERE task_id=$1', [taskId])).rows[0].n);
        const snapshot = new Date().toISOString();
        await client.query(
          `INSERT INTO task_review_attempts(id,task_id,attempt_no,status,task_snapshot_updated_at,review_slice_version,review_slice_hash,review_slice,
                                            implementation_receipt_hash,idempotency_key,deadline_at)
           VALUES($1,$2,$3,$4,$5,0,$6,$7::jsonb,$8,$9,NOW() + $10::interval)`,
          [id, taskId, n, status, snapshot, hex64(), JSON.stringify([{ kind: 'legacy_review_attempt', attempt_id: id, task_id: taskId, attempt_no: n, task_snapshot_updated_at: snapshot }]),
            hex64(), `trlm-${id}`, deadline]);
      };
      await attemptRow(t1, 'pending', '30 minutes'); await attemptRow(t2, 'running', null); await attemptRow(t5, 'pending', '-30 minutes');
      await attemptRow(t6, 'rejected', null);
      const inflightBefore = (await client.query('SELECT count(*)::int AS n FROM task_native_reviews')).rows[0].n
        + (await client.query('SELECT count(*)::int AS n FROM task_review_attempts')).rows[0].n;

      // ── the missing pairs, computed independently (EXCEPT, over the whole database) ──
      const missingForward = Number((await client.query(
        `SELECT count(*)::int AS n FROM (
           SELECT linked.task_id, r.id FROM reports r, unnest(r.task_ids) AS linked(task_id)
            WHERE r.deleted_at IS NULL AND linked.task_id IN (SELECT id FROM tasks)
              AND r.id::text NOT IN (SELECT verdict->>'reportId' FROM task_native_reviews WHERE verdict ? 'reportId')
           EXCEPT
           SELECT task_id, target_id FROM task_references WHERE kind = 'report' AND target_id IS NOT NULL) pairs`)).rows[0].n);
      const missingReverse = Number((await client.query(
        `SELECT count(*)::int AS n FROM (
           SELECT tr.task_id, tr.target_id FROM task_references tr JOIN reports r ON r.id = tr.target_id
            WHERE tr.kind = 'report' AND r.deleted_at IS NULL
           EXCEPT
           SELECT linked.task_id, r.id FROM reports r, unnest(r.task_ids) AS linked(task_id)) pairs`)).rows[0].n);
      expect(missingForward).toBeGreaterThanOrEqual(3);
      expect(missingReverse).toBeGreaterThanOrEqual(2);
      const rowsBefore = Number((await client.query("SELECT count(*)::int AS n FROM task_references WHERE kind='report'")).rows[0].n);

      // ── apply the immutable file ──
      await client.query(MIGRATION);
      expect(await columns(client)).toEqual([...COLUMNS_190, ...UNLINK_COLUMNS]);

      const added = Number((await client.query("SELECT count(*)::int AS n FROM task_references WHERE kind='report'")).rows[0].n) - rowsBefore;
      expect(added).toBe(missingForward);
      expect(Number((await client.query("SELECT count(*)::int AS n FROM task_references WHERE metadata->>'source'='task_ids-backfill' AND created_at <= NOW()")).rows[0].n))
        .toBeGreaterThanOrEqual(missingForward);
      const rowsFor = async (reportId: string) => (await client.query(
        `SELECT task_id::text, created_by_principal_id, created_at, metadata, target_uri, label, unlinked_at FROM task_references
          WHERE kind='report' AND target_id=$1 ORDER BY task_id, created_at`, [reportId])).rows;
      const idsOf = async (reportId: string) => ((await client.query('SELECT task_ids FROM reports WHERE id=$1', [reportId])).rows[0].task_ids as string[]).map(String);

      // Forward: one row per missing pair, unattributed, dated at the Report.
      const forward = await rowsFor(taskIdsOnly.id);
      expect(forward.map((row: any) => row.task_id).sort()).toEqual([t1, t7].sort());
      for (const row of forward) {
        expect(row).toMatchObject({ created_by_principal_id: null, metadata: { source: 'task_ids-backfill' }, target_uri: `/reports/${taskIdsOnly.id}`, unlinked_at: null });
        expect(row.created_at.getTime()).toBe(taskIdsOnly.created_at.getTime());
      }
      expect(await rowsFor(duplicateTaskIds.id)).toHaveLength(1);
      expect(await rowsFor(deletedTaskIds.id)).toEqual([]);
      expect(await rowsFor(verdict.id)).toEqual([]);
      expect(await idsOf(verdict.id)).toEqual([t4]);
      expect(await rowsFor(absentTask.id)).toEqual([]);
      expect(await rowsFor(both.id)).toHaveLength(1);
      // Reverse: each missing Task appended once; a deleted Report untouched.
      expect(await idsOf(referenceOnly.id)).toEqual([t2]);
      expect(await idsOf(duplicateRows.id)).toEqual([t5]);
      expect(await idsOf(deletedReference.id)).toEqual([]);
      expect(await idsOf(both.id)).toEqual([t3]);

      // I1 over the whole database; I2 except verdict Reports and absent Tasks.
      const i1 = (await client.query(
        `SELECT count(*)::int AS n FROM task_references tr JOIN reports r ON r.id = tr.target_id
          WHERE tr.kind='report' AND tr.unlinked_at IS NULL AND r.deleted_at IS NULL AND NOT (tr.task_id = ANY(COALESCE(r.task_ids,'{}'::uuid[])))`)).rows[0].n;
      expect(i1).toBe(0);
      const i2 = (await client.query(
        `SELECT count(*)::int AS n FROM reports r, unnest(r.task_ids) AS linked(task_id)
          WHERE r.deleted_at IS NULL AND linked.task_id IN (SELECT id FROM tasks)
            AND NOT EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = linked.task_id AND tr.kind='report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM task_native_reviews v WHERE v.verdict->>'reportId' = r.id::text)`)).rows[0].n;
      expect(i2).toBe(0);

      // The in-flight rows are all still there: nothing raised, nothing settled.
      expect((await client.query('SELECT count(*)::int AS n FROM task_native_reviews')).rows[0].n
        + (await client.query('SELECT count(*)::int AS n FROM task_review_attempts')).rows[0].n).toBe(inflightBefore);

      // Replay: a second run adds nothing and changes no task_ids.
      const snapshot = (await client.query("SELECT count(*)::int AS n, md5(string_agg(id::text || COALESCE(array_to_string(task_ids, ','), ''), '|' ORDER BY id)) AS h FROM reports")).rows[0];
      const rowsAfter = Number((await client.query("SELECT count(*)::int AS n FROM task_references WHERE kind='report'")).rows[0].n);
      await client.query(MIGRATION);
      expect(Number((await client.query("SELECT count(*)::int AS n FROM task_references WHERE kind='report'")).rows[0].n)).toBe(rowsAfter);
      expect((await client.query("SELECT count(*)::int AS n, md5(string_agg(id::text || COALESCE(array_to_string(task_ids, ','), ''), '|' ORDER BY id)) AS h FROM reports")).rows[0]).toEqual(snapshot);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  test('E767 migration the all-or-none CHECK refuses a partial unlink row and the basis CHECK an unknown basis', async () => {
    const client: Client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Measure the FILE's CHECKs, not the schema this database was built with:
      // rewind to the 190 shape and apply the immutable file inside the transaction.
      await client.query('ALTER TABLE task_references DROP CONSTRAINT IF EXISTS task_references_unlink_all_or_none');
      await client.query(`ALTER TABLE task_references ${UNLINK_COLUMNS.map(column => `DROP COLUMN ${column}`).join(', ')}`);
      await client.query(MIGRATION);
      const person = (await client.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active','user') RETURNING id", [tag()])).rows[0].id;
      const taskId = (await client.query("INSERT INTO tasks(title,status,visibility,creator_principal_id,shepherd_principal_id) VALUES($1,'todo','private',$2,$2) RETURNING id", [tag(), person])).rows[0].id;
      const reportId = (await client.query("INSERT INTO reports(title,content,author,task_ids) VALUES($1,'x','x',ARRAY[$2::uuid]) RETURNING id", [tag(), taskId])).rows[0].id;
      const rowId = (await client.query("INSERT INTO task_references(task_id,kind,target_id,label) VALUES($1,'report',$2,'x') RETURNING id", [taskId, reportId])).rows[0].id;
      const partials: Array<[string, unknown[]]> = [
        ['UPDATE task_references SET unlinked_at = NOW() WHERE id = $1', [rowId]],
        ['UPDATE task_references SET unlinked_at = NOW(), unlinked_by_principal_id = $2 WHERE id = $1', [rowId, person]],
        ["UPDATE task_references SET unlinked_at = NOW(), unlinked_by_principal_id = $2, unlink_basis = 'shepherd' WHERE id = $1", [rowId, person]],
        ["UPDATE task_references SET unlink_reason = 'why' WHERE id = $1", [rowId]],
        ["UPDATE task_references SET unlinked_by_principal_id = $2, unlink_basis = 'shepherd', unlink_reason = 'why' WHERE id = $1", [rowId, person]],
      ];
      for (const [text, params] of partials) expect(await violation(client, text, params)).toBe('task_references_unlink_all_or_none');
      expect(await violation(client,
        "UPDATE task_references SET unlinked_at = NOW(), unlinked_by_principal_id = $2, unlink_basis = 'implementer', unlink_reason = 'why' WHERE id = $1",
        [rowId, person])).toBe('task_references_unlink_basis_check');
      for (const basis of ['linker', 'task-writer', 'shepherd', 'verifier', 'account-owner']) {
        expect(await violation(client,
          'UPDATE task_references SET unlinked_at = NOW(), unlinked_by_principal_id = $2, unlink_basis = $3, unlink_reason = $4 WHERE id = $1',
          [rowId, person, basis, 'why'])).toBeNull();
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});

describe('E767 migration the release drain preflight', () => {
  const schema = `trl_drain_${RUN}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'trl-drain-'));
  const live: string[] = [];
  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE ${schema}.task_native_reviews (LIKE public.task_native_reviews INCLUDING DEFAULTS)`);
    await pool.query(`CREATE TABLE ${schema}.task_review_attempts (LIKE public.task_review_attempts INCLUDING DEFAULTS)`);
    const native = async (state: string, requestExpires: string, leaseExpires: string | null) => (await pool.query(
      `INSERT INTO ${schema}.task_native_reviews(task_id,service_id,descriptor_version,verifier_principal_id,requested_by_principal_id,request_key,state,
                                                 input_digest,review_scope,criteria,report_ids,request_expires_at,lease_expires_at)
       VALUES($1,$1,1,$1,$1,$1,$2,$3,'{}'::jsonb,'[]'::jsonb,'{}'::uuid[],NOW() + $4::interval,NOW() + $5::interval) RETURNING id::text`,
      [crypto.randomUUID(), state, hex64(), requestExpires, leaseExpires])).rows[0].id;
    const attempt = async (status: string, deadline: string | null) => (await pool.query(
      `INSERT INTO ${schema}.task_review_attempts(task_id,attempt_no,status,task_snapshot_updated_at,review_slice_hash,review_slice,implementation_receipt_hash,idempotency_key,deadline_at)
       VALUES($1,1,$2,NOW(),$3,'[{}]'::jsonb,$3,$4,NOW() + $5::interval) RETURNING id::text`,
      [crypto.randomUUID(), status, hex64(), crypto.randomUUID(), deadline])).rows[0].id;
    // Live: each blocks.
    live.push(await native('pending', '1 hour', null), await native('leased', '1 hour', '5 minutes'), await native('attested', '1 hour', '5 minutes'),
      await attempt('pending', '10 minutes'), await attempt('running', null));
    // Stale or terminal: none blocks.
    await native('pending', '-1 minute', null); await native('leased', '1 hour', '-1 minute'); await native('attested', '1 hour', null);
    await native('passed', '1 hour', '5 minutes'); await native('expired', '1 hour', null);
    await attempt('pending', '-1 minute'); await attempt('running', '-1 minute'); await attempt('rejected', null); await attempt('timed_out', null);
    // The wrapper's world: a Compose project root with .env, and a docker shim
    // that answers `compose ps` and feeds `compose exec ... psql` stdin to this
    // database under the scratch schema, printing rows as psql -A -F '|' -t would.
    fs.writeFileSync(path.join(work, '.env'), 'POSTGRES_USER=unused\n');
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'shim.js'), `
const { Client } = require('pg');
let sql = '';
process.stdin.on('data', (chunk) => { sql += chunk; });
process.stdin.on('end', async () => {
  const client = new Client({ connectionString: process.env.TRL_DB_URL });
  await client.connect();
  try {
    await client.query('SET search_path TO ' + process.env.TRL_SCHEMA);
    const results = [].concat(await client.query(sql));
    for (const result of results) for (const row of result.rows || []) {
      console.log(result.fields.map((field) => row[field.name] === null ? '' : String(row[field.name])).join('|'));
    }
  } catch (error) { console.error(String(error && error.message)); process.exitCode = 3; }
  finally { await client.end(); }
});
`);
    fs.writeFileSync(path.join(work, 'bin', 'docker'), `#!/usr/bin/env bash
if [ -n "\${TRL_DB_DOWN:-}" ] && [ "$1 $2" = "compose ps" ]; then exit 0; fi
if [ "$1 $2" = "compose ps" ]; then echo shim-relayhall-db; exit 0; fi
if [ "$1 $2" = "compose exec" ]; then exec node "$TRL_SHIM_JS"; fi
exit 1
`, { mode: 0o755 });
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    fs.rmSync(work, { recursive: true, force: true });
  });

  async function preflightRows(): Promise<any[]> {
    const client: Client = await pool.connect();
    try {
      await client.query(`SET search_path TO ${schema}`);
      const results = ([] as any[]).concat(await client.query(PREFLIGHT_SQL));
      await client.query('RESET search_path');
      return results.flatMap((result: any) => result.rows ?? []);
    } finally { client.release(); }
  }
  function wrapper(env: Record<string, string> = {}) {
    const run = spawnSync('bash', [PREFLIGHT_SH_PATH], { cwd: work, encoding: 'utf8', timeout: 60000,
      env: { PATH: `${path.join(work, 'bin')}:${process.env.PATH ?? ''}`, NODE_PATH: path.join(REPO, 'backend', 'node_modules'),
        TRL_DB_URL: url as string, TRL_SCHEMA: schema, TRL_SHIM_JS: path.join(work, 'shim.js'), ...env } });
    return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  }

  test('E767 migration the preflight SQL, executed as text, lists exactly the live review rows', async () => {
    const rows = await preflightRows();
    expect(rows.map((row: any) => row.id).sort()).toEqual([...live].sort());
    expect(new Set(rows.map((row: any) => row.kind))).toEqual(new Set(['native-review-request', 'native-review-lease', 'reviewer-attempt']));
    // It is read only: its own transaction refuses a write.
    expect(PREFLIGHT_SQL).toMatch(/BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  });

  test('E767 migration the wrapper holds (exit 3) on live rows, passes (exit 0) once drained, and fails (exit 1) when it cannot run', async () => {
    const held = wrapper();
    expect(held.stderr).toBe('');
    expect(held.status).toBe(3);
    expect(held.stdout).toContain(`HOLD: ${live.length} live review row(s)`);
    for (const id of live) expect(held.stdout).toContain(id);
    const down = wrapper({ TRL_DB_DOWN: '1' });
    expect(down.status).toBe(1);
    const noEnv = spawnSync('bash', [PREFLIGHT_SH_PATH], { cwd: os.tmpdir(), encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    expect(noEnv.status).toBe(1);
    // Drain: the live rows finish.
    await pool.query(`UPDATE ${schema}.task_native_reviews SET state = 'passed' WHERE state IN ('pending','leased','attested')`);
    await pool.query(`UPDATE ${schema}.task_review_attempts SET status = 'passed' WHERE status IN ('pending','running')`);
    const drained = wrapper();
    expect(drained.status).toBe(0);
    expect(drained.stdout).toContain('DRAINED');
    expect(await preflightRows()).toEqual([]);
  });
});

// ── migration 192: the retry contract gains the two link acts ───────────────

describe('E767 migration 192 the retry contract of the link door, pinned by name', () => {
  const checkDefinitions = async (q: { query: (text: string, params?: unknown[]) => Promise<any> }) => (await q.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'operation_idempotency_records'::regclass
        AND conname IN ('operation_idempotency_operation_policy', 'operation_idempotency_operation_scope') ORDER BY conname`)).rows;
  const probe = async (scope: string, operation: string, policy: string): Promise<string> => {
    const client: Client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO operation_idempotency_records (scope, operation, idempotency_key, request_hash, state, replay_policy, expires_at)
        VALUES ($1, $2, $3, 'h', 'in_flight', $4, now() + interval '1 day')`, [scope, operation, hex64(), policy]);
      return 'admitted';
    } catch (error: any) {
      return String(error?.constraint ?? error?.code ?? error?.message);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  };

  test('E767 migration 192 holds both link operations in both named CHECKs, credential-scoped with return replay', async () => {
    const rows = await checkDefinitions(pool);
    expect(rows.map((row: any) => row.conname)).toEqual(['operation_idempotency_operation_policy', 'operation_idempotency_operation_scope']);
    for (const operation of LINK_OPERATIONS) {
      expect(IDEMPOTENT_OPERATIONS[operation]).toEqual({ scope: 'credential', replay: 'return' });
      for (const row of rows) expect(`${row.conname}: ${String(row.def).includes(`'${operation}'`)}`).toBe(`${row.conname}: true`);
      expect(await probe(`cred:${crypto.randomUUID()}`, operation, 'return')).toBe('admitted');
      expect(await probe(`user:${tag()}`, operation, 'return')).toBe('admitted');
      expect(await probe(`prin:${crypto.randomUUID()}`, operation, 'return')).toBe('operation_idempotency_operation_scope');
      expect(await probe(`cred:${crypto.randomUUID()}`, operation, 'refuse')).toBe('operation_idempotency_operation_policy');
    }
  });

  test('E767 migration 192 restates 166 in full: every operation 166 names keeps its place, and only the two link operations are added', () => {
    const named = (sql: string) => replayedChecks(sql).map((check) => ({
      constraint: check.constraint,
      operations: [...check.predicate.matchAll(/'([a-z][a-z.]+)'/g)].map((match) => match[1]).filter((name) => name.includes('.')).sort(),
    }));
    const before = named(MIGRATION_166);
    const after = named(MIGRATION_192);
    expect(after.map((check) => check.constraint)).toEqual(before.map((check) => check.constraint));
    expect(after.map((check) => check.constraint)).toEqual(['operation_idempotency_operation_policy', 'operation_idempotency_operation_scope']);
    after.forEach((check, index) => {
      expect(check.operations).toEqual([...before[index].operations, ...LINK_OPERATIONS].sort());
    });
  });

  test('E767 migration 192 re-applies cleanly in a rolled-back transaction and a rerun changes nothing', async () => {
    const found = await checkDefinitions(pool);
    await replayInRolledBackTransaction(pool, 'the replay of migration 192', async (client: any) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, MIGRATION_192_FILE);
      await client.query(MIGRATION_192);
      const once = await checkDefinitions(client);
      await client.query(MIGRATION_192);
      expect(await checkDefinitions(client)).toEqual(once);
      // Repaired by name at the beta.146 integration: migration 193 (card c3853d59) restates both CHECKs after
      // this file, so the live definition is the latest restatement's, not 192's. The replay puts back exactly
      // the operation sets 192's own text names, and the live sets before it are those the latest file that
      // redefines these CHECKs names (both read from the files, never a hand-written list).
      const fileOperations = (sql: string) => replayedChecks(sql).map((check) => ({
        conname: check.constraint,
        operations: [...check.predicate.matchAll(/'([a-z][a-z.]+)'/g)].map((match) => match[1]).filter((name) => name.includes('.')).sort(),
      }));
      const liveOperations = (rows: any[]) => rows.map((row: any) => ({
        conname: row.conname,
        operations: [...String(row.def).matchAll(/'([a-z][a-z.]+)'/g)].map((match) => match[1]).filter((name) => name.includes('.')).sort(),
      }));
      expect(liveOperations(once)).toEqual(fileOperations(MIGRATION_192));
      const later = laterRedefinitions(MIGRATION_192_FILE)
        .filter((entry) => entry.objects.includes('con:operation_idempotency_operation_policy'))
        .map((entry) => entry.later).sort();
      const latest = later.length > 0 ? fs.readFileSync(path.join(MIGRATIONS_DIR, later[later.length - 1]), 'utf8') : MIGRATION_192;
      expect(liveOperations(found)).toEqual(fileOperations(latest));
    });
    expect(MIGRATION_192.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
    expect(MIGRATION_192.replace(/--[^\n]*/g, '')).not.toMatch(/RAISE|task_review_attempts|task_native_reviews/i);
  });
});
