/** Review brief 3.3 and owner ruling E762: the automated Verifier's Report
 * read and its supersession links, measured on a real disposable PostgreSQL
 * through the production REST door. The Report read joins
 * `task_references.target_id` (a UUID column) to `reports.id`; a release once
 * compared it with `reports.id::text`, which PostgreSQL refuses, and every real
 * Verifier run failed while the mocked suites stayed green. Recording a
 * supersession link is a verify act: the Task's Verifier or the account
 * owner/Main only, never an identity that implements the Task, and the
 * Verifier ignores a stored link whose writer lacks that standing. Never infer
 * a deployment database from inherited DB_* settings; a missing or unsafe URL
 * fails before anything connects. */
import http from 'http';
import crypto from 'crypto';
const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the reviewer supersession suite');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['127.0.0.1', 'localhost', '[::1]', 'postgres'].includes(parsed.hostname)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod', 'clawboard', 'clawboard_dev', 'clawboard_prod'].includes(database)
  || (!/(test|contract|fixture)/i.test(database) && database !== 'relayhall_ci')) {
  throw new Error('The reviewer supersession suite requires an explicitly disposable local test database');
}
Object.assign(process.env, { DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: database,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on', JWT_SECRET: 'reviewer-supersession-contract-only-jwt-key-0123456789' });
delete process.env.BOOT_CHECK;
const express = require('express');
const { pool } = require('../db/connection');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { reportManager } = require('../services/ReportManager');
const { TaskReviewerService } = require('../services/TaskReviewerService');
const { principalService } = require('../services/PrincipalService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

const tag = () => crypto.randomBytes(8).toString('hex');
interface Caller { id: string; headers: Record<string, string> }
let server: http.Server; let origin: string;
/** An administrator holding no seat on the fixture Tasks. */
let admin: Caller;
/** The Account that owns the fixture Tasks (an ordinary user Account). */
let accountOwner: Caller;
/** The fixture Tasks' Verifier (an ordinary user). */
let verifier: Caller;
/** The fixture Tasks' claimant / Assignee: the implementer. */
let implementer: Caller;
/** An ordinary user with no relation to the fixture Tasks. */
let outsider: Caller;

async function account(role: string): Promise<Caller> {
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id",
    [`supersession-${tag()}`, role])).rows[0].id;
  const session = await loginSessionService.mint({ principalId: id });
  return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` } };
}
/** A Task in Review: implemented by `claimant`, verified by the Verifier, owned by the Account. */
async function task(claimant: Caller = implementer): Promise<string> {
  return (await pool.query(
    `INSERT INTO tasks(title,status,auto_start,visibility,owner_principal_id,creator_principal_id,account_owner_principal_id,
                       verifier_principal_id,success_criteria)
     VALUES($1,'review',false,'private',$2,$3,$3,$4,$5) RETURNING id`,
    [`Supersession ${tag()}`, claimant.id, accountOwner.id, verifier.id, JSON.stringify(['All Verifier tests pass'])])).rows[0].id;
}
/** A Report created `minutesAgo` minutes ago by the implementer, linked to `taskIds` through its own Task list. */
async function report(content: string, minutesAgo: number, taskIds: string[] = [], deleted = false): Promise<string> {
  // Migration 206 (amendment E1006, Part 2) stores `default` as `private`;
  // `shared` is what `default` meant here (readable by every signed-in caller).
  return (await pool.query(
    `INSERT INTO reports(title,content,author,author_principal_id,visibility,task_ids,created_at,updated_at,deleted_at)
     VALUES($1,$2,'supersession-contract',$3,'shared',$4::uuid[],NOW() - make_interval(mins => $5),NOW() - make_interval(mins => $5),
            CASE WHEN $6 THEN NOW() ELSE NULL END) RETURNING id`,
    [`Evidence ${tag()}`, content, implementer.id, taskIds, minutesAgo, deleted])).rows[0].id;
}
async function rest(who: Caller, method: string, path: string, body?: unknown) {
  const response = await fetch(origin + path, { method, headers: { 'Content-Type': 'application/json', ...who.headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text(); let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json };
}
const reference = (who: Caller, taskId: string, body: Record<string, unknown>) =>
  rest(who, 'POST', `/tasks/${taskId}/references`, { label: 'Evidence', ...body });
const supersede = (who: Caller, taskId: string, superseding: string, superseded: string, extra: Record<string, unknown> = {}) =>
  reference(who, taskId, { kind: 'report', targetId: superseding, metadata: { supersedesReportId: superseded }, ...extra });
const linkRows = async (taskId: string) => Number((await pool.query(
  "SELECT count(*)::int AS n FROM task_references WHERE task_id=$1 AND metadata ? 'supersedesReportId'", [taskId])).rows[0].n);
/** A stored link written straight into the table, bypassing the route: what a row from before the rule looks like. */
async function storedLink(taskId: string, superseding: string, superseded: string, writer: Caller) {
  await pool.query(
    "INSERT INTO task_references(task_id,kind,target_id,label,metadata,created_by_principal_id) VALUES($1,'report',$2,'stored',$3::jsonb,$4)",
    [taskId, superseding, JSON.stringify({ supersedesReportId: superseded }), writer.id]);
}
/** A Connector under `parent` holding an rh_ bearer; `main` makes it the Account's appointed Main. */
async function connector(parent: Caller, main = false): Promise<Caller> {
  const id = (await pool.query(
    `INSERT INTO principals(kind,handle,display_name,status,role,parent_principal_id,purpose,own_expression,owner_control_account_id)
     VALUES('service',$1,$1,'active','user',$2,'Supersession contract connector',$3::jsonb,$4) RETURNING id`,
    [`supersession-connector-${tag()}`, parent.id, JSON.stringify({ scopes: 'parent', objects: 'parent' }), main ? parent.id : null])).rows[0].id;
  const key = await principalService.issueCredential(
    { principalId: id, scopes: ['tasks:read', 'tasks:write', 'reports:read', 'reports:write', 'projects:read'], transport: 'any' },
    { principalId: parent.id, handle: 'supersession-contract', authMethod: 'system' });
  return { id, headers: { Authorization: `Bearer ${key.fullKey}` } };
}
async function mcp(who: Caller, name: string, args: Record<string, unknown>) {
  const response = await fetch(origin + MCP_ROUTE_PATH, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text(); let json: any = null; try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text,
    failed: Boolean(json?.result?.isError) || Boolean(json?.error),
    content: String(json?.result?.content?.[0]?.text ?? '') };
}
const mcpSupersede = (who: Caller, taskId: string, superseding: string, superseded: string) =>
  mcp(who, 'relayhall_task_reference_create', { task: taskId, kind: 'report', targetId: superseding, label: 'Evidence',
    metadata: { supersedesReportId: superseded }, idempotencyKey: `supersession-${crypto.randomUUID()}` });

const rootActor = () => ({ principalId: admin.id, handle: 'supersession-admin', role: 'admin', scopes: ['root'], authenticated: true });
const review = (taskId: string) => new TaskReviewerService().runReview(taskId, { dryRun: true, actor: rootActor() });

beforeAll(async () => {
  const app = express(); app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  admin = await account('admin');
  accountOwner = await account('user');
  verifier = await account('user');
  implementer = await account('user');
  outsider = await account('user');
});
afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); await pool.end(); });
jest.setTimeout(60000);

describe('the Verifier Report read runs against the real schema', () => {
  test('getByTaskId returns Reports linked by their Task list and by a Report Reference, and nothing else', async () => {
    const id = await task(); const other = await task();
    const byList = await report('npm test passed', 30, [id]);
    const byReference = await report('lint passed', 20);
    const deleted = await report('jest: 1 test failed', 10, [id], true);
    const foreign = await report('jest: 1 test failed', 10, [other]);
    // A plain Report Reference keeps the ordinary Task write authority: the implementer adds it.
    const created = await reference(implementer, id, { kind: 'report', targetId: byReference });
    expect(created.status).toBe(201);

    const rows = await reportManager.getByTaskId(id);
    expect(rows.map((row: any) => row.id).sort()).toEqual([byList, byReference].sort());
    expect(rows.map((row: any) => row.id)).not.toContain(deleted);
    expect(rows.map((row: any) => row.id)).not.toContain(foreign);
    for (const row of rows) {
      expect(typeof row.createdAt).toBe('string');
      expect(row.status).toBe('active');
    }
  });
});

describe('recording a supersession link is a verify act (E762)', () => {
  test('the implementer is refused at the door, on a real and on a dry run, and nothing is written', async () => {
    const id = await task();
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const lint = await report('lint passed', 5, [id]);
    for (const dryRun of [false, true]) {
      const refused = await supersede(implementer, id, lint, failing, { dryRun });
      expect(refused.status).toBe(403);
      expect(refused.json.code).toBe('FORBIDDEN');
    }
    expect(await linkRows(id)).toBe(0);
    expect((await rest(implementer, 'GET', `/tasks/${id}`)).json.task.supersessionLinkAccess).toEqual({ allowed: false });
  });

  test('an administrator in the implementer seat, and one holding no seat, pass the door and are refused by name', async () => {
    const own = await task(admin);
    const otherwise = await task();
    for (const id of [own, otherwise]) {
      const failing = await report('jest: 3 tests failed', 60, [id]);
      const lint = await report('lint passed', 5, [id]);
      const refused = await supersede(admin, id, lint, failing);
      expect(refused.status).toBe(403);
      expect(refused.json.code).toBe('SUPERSESSION_LINK_FORBIDDEN');
      expect(await linkRows(id)).toBe(0);
      expect((await rest(admin, 'GET', `/tasks/${id}`)).json.task.supersessionLinkAccess).toEqual({ allowed: false });
    }
  });

  test('the account owner implementing its own Task is refused', async () => {
    const id = await task(accountOwner);
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const lint = await report('lint passed', 5, [id]);
    const refused = await supersede(accountOwner, id, lint, failing);
    expect(refused.status).toBe(403);
    expect(['FORBIDDEN', 'SUPERSESSION_LINK_FORBIDDEN']).toContain(refused.json.code);
    expect(await linkRows(id)).toBe(0);
  });

  test('a caller with no relation to the Task cannot record a link on it', async () => {
    const id = await task();
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const clean = await report('npm test passed', 5);
    const refused = await supersede(outsider, id, clean, failing);
    expect([403, 404]).toContain(refused.status);
    expect(await linkRows(id)).toBe(0);
  });

  test.each(['verifier', 'accountOwner'] as const)('the %s records a valid link, attributed to it, and is shown the control', async (who) => {
    const caller = who === 'verifier' ? verifier : accountOwner;
    const id = await task();
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const clean = await report('npm test passed', 5);
    expect((await rest(caller, 'GET', `/tasks/${id}`)).json.task.supersessionLinkAccess).toEqual({ allowed: true });
    const dry = await supersede(caller, id, clean, failing, { dryRun: true });
    expect(dry.status).toBe(200);
    expect(await linkRows(id)).toBe(0);
    const created = await supersede(caller, id, clean, failing);
    expect(created.status).toBe(201);
    expect(await reportManager.getSupersessionLinksForTask(id)).toEqual([expect.objectContaining({
      referenceId: created.json.reference.id,
      supersedingReportId: clean,
      supersededReportId: failing,
      createdByPrincipalId: caller.id,
    })]);
  });

  test('the route refuses a link the Verifier could never honour, even from the Verifier, and writes nothing', async () => {
    const id = await task(); const other = await task();
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const olderClean = await report('npm test passed', 90, [id]);
    const newerClean = await report('npm test passed', 5);
    // Card f3322b25 (E767, design section 2.1 W2 and the 2.7 check order): a report Reference now
    // checks that the caller reads the superseding Report first. The Verifier wrote this one, so the
    // cases below still reach the supersession validation they measure.
    await pool.query('UPDATE reports SET author_principal_id=$2 WHERE id=$1', [newerClean, verifier.id]);
    const unlinked = await report('jest: 3 tests failed', 120, [other]);
    const gone = await report('jest: 3 tests failed', 120, [id], true);

    for (const [superseding, superseded] of [
      [olderClean, failing], // the superseding Report is older
      [newerClean, unlinked], // the superseded Report is not linked to this Task
      [newerClean, gone], // the superseded Report is deleted
      [newerClean, crypto.randomUUID()], // the superseded Report does not exist
    ]) {
      for (const dryRun of [true, false]) {
        const refused = await supersede(verifier, id, superseding, superseded, { dryRun });
        expect(refused.status).toBe(400);
        expect(refused.json.code).toBe('INVALID_SUPERSESSION_LINK');
      }
    }
    // E767 section 2.7: an absent superseding Report answers REPORT_NOT_FOUND (404), the same bytes
    // as an unreadable one, before the supersession is validated.
    for (const dryRun of [true, false]) {
      const refused = await supersede(verifier, id, crypto.randomUUID(), failing, { dryRun });
      expect(refused.status).toBe(404);
      expect(refused.json.code).toBe('REPORT_NOT_FOUND');
    }
    expect(await linkRows(id)).toBe(0);
    expect(await reportManager.getSupersessionLinksForTask(id)).toEqual([]);
  });

  test('a stored row whose superseded value is not a UUID is never read as a link', async () => {
    const id = await task();
    const clean = await report('npm test passed', 5);
    await pool.query(
      "INSERT INTO task_references(task_id,kind,target_id,label,metadata) VALUES($1,'report',$2,'raw',$3::jsonb)",
      [id, clean, JSON.stringify({ supersedesReportId: 'not-a-uuid' })]);
    expect(await reportManager.getSupersessionLinksForTask(id)).toEqual([]);
  });
});

describe('the MCP plane applies the same verify act (relayhall_task_reference_create)', () => {
  test('the implementing Connector is refused over MCP; the account owner\'s Main records the link over MCP', async () => {
    const implementing = await connector(implementer);
    const main = await connector(accountOwner, true);
    for (const who of [implementing, main]) {
      const boot = await mcp(who, 'relayhall_brief_compile', { session: true });
      expect(boot.failed).toBe(false);
    }
    const id = (await pool.query(
      `INSERT INTO tasks(title,status,auto_start,visibility,owner_principal_id,creator_principal_id,account_owner_principal_id,
                         verifier_principal_id,success_criteria)
       VALUES($1,'review',false,'private',$2,$3,$3,$4,$5) RETURNING id`,
      [`Supersession MCP ${tag()}`, implementing.id, accountOwner.id, verifier.id, JSON.stringify(['All Verifier tests pass'])])).rows[0].id;
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const lint = await report('lint passed', 5, [id]);

    const refused = await mcpSupersede(implementing, id, lint, failing);
    expect(refused.failed).toBe(true);
    expect(refused.text).toMatch(/FORBIDDEN|not authorized/);
    expect(await linkRows(id)).toBe(0);
    expect((await review(id)).decision).toBe('reject');

    const recorded = await mcpSupersede(main, id, lint, failing);
    expect(recorded.failed).toBe(false);
    expect(await reportManager.getSupersessionLinksForTask(id)).toEqual([expect.objectContaining({ createdByPrincipalId: main.id })]);
    expect((await review(id)).decision).toBe('pass');
  });
});

describe('the automated Verifier on real rows (review brief 3.3 scenario)', () => {
  test('Report A "jest: 3 tests failed" and a newer Report B "lint passed" reject; the implementer cannot make it pass; the Verifier\'s link does', async () => {
    const id = await task();
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const lint = await report('lint passed', 5);
    // The implementer brings B into evidence with a plain Reference: supersedes nothing.
    expect((await reference(implementer, id, { kind: 'report', targetId: lint })).status).toBe(201);
    expect((await review(id)).decision).toBe('reject');

    // The implementer's link is refused at the write ...
    expect((await supersede(implementer, id, lint, failing)).status).toBe(403);
    expect((await review(id)).decision).toBe('reject');

    // ... and the same link stored straight in the table is ignored by the check.
    await storedLink(id, lint, failing, implementer);
    const stored = await review(id);
    expect(stored.decision).toBe('reject');
    expect(stored.evidence.reports.find((r: any) => r.id === failing)?.disposition).toBe('current_failure');

    // The Verifier records the link through the door: the run now passes.
    expect((await supersede(verifier, id, lint, failing)).status).toBe(201);
    const after = await review(id);
    expect(after.decision).toBe('pass');
    expect(after.evidence.reports.find((r: any) => r.id === failing)?.disposition).toBe('resolved_historical');
    expect(after.evidence.reports.find((r: any) => r.id === failing)?.dispositionReason).toContain(verifier.id.slice(0, 8));
    expect(after.evidence.reports.find((r: any) => r.id === lint)?.disposition).toBe('current_pass');
    // dryRun wrote nothing to the Task.
    const row = (await pool.query('SELECT status, attempt_count FROM tasks WHERE id=$1', [id])).rows[0];
    expect(row).toEqual({ status: 'review', attempt_count: 0 });
  });

  test('a stored link counts only while its writer holds the act: the account owner\'s stored row counts, the implementer\'s does not', async () => {
    const id = await task();
    const failing = await report('jest: 3 tests failed', 60, [id]);
    const clean = await report('npm test passed', 5, [id]);
    await storedLink(id, clean, failing, implementer);
    expect((await review(id)).decision).toBe('reject');
    await storedLink(id, clean, failing, accountOwner);
    expect((await review(id)).decision).toBe('pass');
    // The Account loses ownership of the Task: its stored link stops counting.
    await pool.query('UPDATE tasks SET account_owner_principal_id = $2 WHERE id = $1', [id, outsider.id]);
    expect((await review(id)).decision).toBe('reject');
  });
});
