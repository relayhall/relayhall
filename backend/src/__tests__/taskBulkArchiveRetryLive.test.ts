/**
 * Card 2bc7b303 subtask 2085113 (owner ruling E960 item 3, option A) — the
 * keyed bulk archive retry and its expected-vs-actual read-back, measured
 * against a REAL PostgreSQL through the PRODUCTION router, the PRODUCTION MCP
 * route and the real CLI as a separate process.
 *
 * WHAT IS MEASURED:
 *  (a) RESUME: a keyed `POST /tasks/bulk-archive` with an INJECTED failure on
 *      one Task in the middle of the batch answers per Task; a same-key retry
 *      of the same body archives ONLY that Task, reports the others carried,
 *      writes no second history row for any of them, and keeps ONE retry
 *      record whose stored answer is the merged list;
 *  (b) a same-key retry whose stored answer is complete is the ordinary
 *      replay (Retry-Replayed), and a different body under the key is refused
 *      IDEMPOTENCY_KEY_REUSED;
 *  (a2) a second credential of the same principal never resumes the first
 *      credential's answer, and of three concurrent same-key retries exactly
 *      one resumes (the others 409) and the missing Task is archived once;
 *  (c) AUTHORITY on the retry: a Task the caller can no longer write answers
 *      NOT_FOUND on the retry, carried or not, and is never archived by it;
 *  (d) the READ-BACK: a clean run reports zero drift; an injected Phase
 *      change and a removed archive history row are both reported;
 *  (e) MCP requires the key and resumes the same way; the CLI sends a key,
 *      resumes with the same key, and prints the read-back;
 *  (f) migration 203, pinned by name: both CHECKs hold task.bulk.archive as a
 *      credential-scoped return operation, the file restates 193 plus exactly
 *      that one operation, and a replay in a rolled-back transaction changes
 *      nothing.
 *
 * NEVER SKIPS. Without RELAYHALL_TEST_DB_URL it throws, and it refuses a
 * deployment database: this suite writes. Bring the database up with
 * `node scripts/load-base-schema.js` and `npm run migrate`, and throw it away
 * afterwards.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { replayInRolledBackTransaction, replayedChecks, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';
import { laterRedefinitions, MIGRATIONS_DIR } from './support/migrationReplayCensus';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the keyed bulk archive writes stored rows through the '
    + 'production router, so this suite never skips. Load the base schema into a disposable database, run '
    + 'npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The keyed bulk archive suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { taskManagerDB } = require('../services/TaskManagerDB');
const { IDEMPOTENT_OPERATIONS } = require('../middleware/idempotency');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(300_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const MIGRATION_193_FILE = '193_phase_reorder_retry.sql';
const MIGRATION_203_FILE = '203_task_bulk_archive_retry.sql';
const MIGRATION_193 = fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_193_FILE), 'utf8');
const MIGRATION_203 = fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_203_FILE), 'utf8');
const SYSTEM_ACTOR = { handle: 'bulk-archive-retry-suite', authMethod: 'system' as const };

let server: http.Server;
let origin: string;

const tag = (): string => crypto.randomBytes(5).toString('hex');
const key = (): string => `bulk-archive-retry-${crypto.randomUUID()}`;

interface Who { id: string; headers: Record<string, string>; token?: string }

async function rest(who: Who, method: string, url: string, body?: unknown, idempotencyKey?: string)
  : Promise<{ status: number; json: any; headers: Headers }> {
  const response = await fetch(`${origin}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: response.status, json, headers: response.headers };
}

async function mcp(who: Who, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; value: any }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${who.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const envelope = JSON.parse(await response.text());
  const text = String(envelope?.result?.content?.[0]?.text ?? JSON.stringify(envelope?.error ?? envelope));
  let value: any = null;
  try { value = JSON.parse(text); } catch { value = null; }
  return { text, isError: Boolean(envelope?.result?.isError) || Boolean(envelope?.error), value };
}

function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args],
      { env: { ...process.env, RELAYHALL_TOKEN: token, HOME: '/tmp' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function human(): Promise<Who> {
  const id = String((await pool.query(
    "INSERT INTO principals (kind, handle, status, role) VALUES ('human', $1, 'active', 'user') RETURNING id",
    [`bulk-retry-human-${tag()}`])).rows[0].id);
  const { token } = await loginSessionService.mint({ principalId: id });
  return { id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } };
}

/** A Connector under `parent` with an MCP credential (token) and a REST credential (headers). */
async function connector(parent: Who): Promise<Who> {
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, 'active', $2, 'Disposable bulk archive retry fixture', $3) RETURNING id`,
    [`bulk-retry-connector-${tag()}`, parent.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const scopes = ['tasks:read', 'tasks:write', 'projects:read', 'projects:write'];
  const viaMcp = await principalService.issueCredential({ principalId: id, scopes, transport: 'mcp' }, SYSTEM_ACTOR);
  const viaRest = await principalService.issueCredential({ principalId: id, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { id, token: viaMcp.fullKey, headers: { Authorization: `Bearer ${viaRest.fullKey}` } };
}

async function completedTask(owner: Who, projectName: string): Promise<string> {
  const created = await rest(owner, 'POST', '/tasks', { title: `Bulk retry ${tag()}`, project: projectName });
  expect(created.status).toBe(201);
  const id = String(created.json.task.id);
  await pool.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [id, owner.id]);
  expect((await rest(owner, 'PATCH', `/tasks/${id}`, { status: 'completed' })).status).toBe(200);
  return id;
}

async function statusOf(id: string): Promise<string> {
  return String((await pool.query('SELECT status FROM tasks WHERE id = $1', [id])).rows[0].status);
}

async function archiveHistoryRows(id: string): Promise<number> {
  return Number((await pool.query(
    "SELECT count(*)::int AS n FROM task_history WHERE task_id = $1 AND new_value = 'archived'", [id])).rows[0].n);
}

async function recordsFor(idempotencyKey: string): Promise<Array<{ operation: string; state: string; body: any }>> {
  return (await pool.query(
    'SELECT operation, state, response_body FROM operation_idempotency_records WHERE idempotency_key = $1', [idempotencyKey],
  )).rows.map((row: any) => ({ operation: row.operation, state: row.state, body: row.response_body ? JSON.parse(row.response_body) : null }));
}

/** Fail unarchiveTask for the named Task ids, once each, and count every call by id. */
function injectUnarchiveFailures(failIds: string[]): { calls: string[]; restore: () => void } {
  const original = taskManagerDB.unarchiveTask.bind(taskManagerDB);
  const pending = new Set(failIds);
  const calls: string[] = [];
  const spy = jest.spyOn(taskManagerDB, 'unarchiveTask').mockImplementation(async (...args: any[]) => {
    const id = String(args[0]);
    calls.push(id);
    if (pending.delete(id)) throw new Error(`Injected mid-batch unarchive fault for ${id}`);
    return original(...args);
  });
  return { calls, restore: () => spy.mockRestore() };
}

/** Fail archiveTask for the named Task ids, once each, and count every call by id. */
function injectFailures(failIds: string[]): { calls: string[]; restore: () => void } {
  const original = taskManagerDB.archiveTask.bind(taskManagerDB);
  const pending = new Set(failIds);
  const calls: string[] = [];
  const spy = jest.spyOn(taskManagerDB, 'archiveTask').mockImplementation(async (...args: any[]) => {
    const id = String(args[0]);
    calls.push(id);
    if (pending.has(id)) {
      pending.delete(id);
      throw new Error('injected mid-batch failure');
    }
    return original(...args);
  });
  return { calls, restore: () => spy.mockRestore() };
}

const codes = (answer: any): string[] => answer.results.map((row: any) => row.code);

let owner: Who;
let main: Who;
let stranger: Who;
let projectName: string;
let projectId: string;
let foreignProjectName: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  owner = await human();
  stranger = await human();
  main = await connector(owner);
  const project = (await pool.query('INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id, name',
    [`Bulk retry project ${tag()}`, owner.id])).rows[0];
  projectName = String(project.name);
  projectId = String(project.id);
  foreignProjectName = String((await pool.query('INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING name',
    [`Bulk retry foreign ${tag()}`, stranger.id])).rows[0].name);
  // Main (owner control) is the archive authority a Connector can hold (E705).
  const stepUpToken = (await stepUpService.mint(owner.id, 'principal.owner_control', main.id, 'password')).token;
  const appointed = await rest(owner, 'POST', `/principals/${main.id}/owner-control`,
    { enabled: true, reason: 'bulk archive retry fixture', stepUpToken });
  expect(appointed.status).toBe(200);
  const brief = await mcp(main, 'relayhall_brief_compile', { session: true });
  expect(brief.isError).toBe(false);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('(a)(b) REST: a mid-batch failure, then a same-key retry that completes only the missing Task', () => {
  it('archives only the failed Task on the retry, carries the rest, and writes no duplicate history', async () => {
    const [a, b, c] = [await completedTask(owner, projectName), await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const foreign = await completedTask(stranger, foreignProjectName);
    const body = { taskIds: [a, b, c, foreign], reason: 'bulk retry suite' };
    const retryKey = key();

    const injected = injectFailures([b]);
    let first: any;
    let second: any;
    let third: any;
    try {
      first = await rest(main, 'POST', '/tasks/bulk-archive', body, retryKey);
      expect(first.status).toBe(200);
      expect(codes(first.json)).toEqual(['ARCHIVED', 'ERROR', 'ARCHIVED', 'NOT_FOUND']);
      expect(first.json.readBack).toEqual({ checked: 3, clean: true, drift: [] });
      expect(first.json.retry).toBeUndefined();
      expect([await statusOf(a), await statusOf(b), await statusOf(c), await statusOf(foreign)])
        .toEqual(['archived', 'completed', 'archived', 'completed']);
      expect(injected.calls.sort()).toEqual([a, b, c].sort());

      injected.calls.length = 0;
      second = await rest(main, 'POST', '/tasks/bulk-archive', body, retryKey);
      expect(second.status).toBe(200);
      expect(second.headers.get('retry-resumed')).toBe('true');
      expect(second.headers.get('retry-replayed')).toBeNull();
      expect(second.json.results).toEqual([
        { id: a, archived: true, code: 'ARCHIVED', carried: true },
        expect.objectContaining({ id: b, archived: true, code: 'ARCHIVED' }),
        { id: c, archived: true, code: 'ARCHIVED', carried: true },
        { id: foreign, archived: false, code: 'NOT_FOUND', error: 'Task not found' },
      ]);
      expect(second.json.results[1].carried).toBeUndefined();
      expect(second.json.retry).toEqual({ resumed: true, carried: 2 });
      expect(second.json.archivedCount).toBe(3);
      expect(second.json.readBack).toEqual({ checked: 3, clean: true, drift: [] });
      // Only the missing Task reached the archive on the retry.
      expect(injected.calls).toEqual([b]);

      // The foreign Task keeps the stored answer incomplete, so a third exact
      // retry resumes again and acts on nothing.
      injected.calls.length = 0;
      third = await rest(main, 'POST', '/tasks/bulk-archive', body, retryKey);
      expect(third.status).toBe(200);
      expect(third.json.retry).toEqual({ resumed: true, carried: 3 });
      expect(injected.calls).toEqual([]);
    } finally {
      injected.restore();
    }
    expect([await statusOf(a), await statusOf(b), await statusOf(c), await statusOf(foreign)])
      .toEqual(['archived', 'archived', 'archived', 'completed']);
    for (const id of [a, b, c]) expect({ id, rows: await archiveHistoryRows(id) }).toEqual({ id, rows: 1 });
    expect(await archiveHistoryRows(foreign)).toBe(0);
    const records = await recordsFor(retryKey);
    expect(records.map((row) => [row.operation, row.state])).toEqual([['task.bulk.archive', 'completed']]);
    expect(codes(records[0].body)).toEqual(['ARCHIVED', 'ARCHIVED', 'ARCHIVED', 'NOT_FOUND']);

    // A different body under the same key is refused, and acts on nothing.
    const reused = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [a, b] }, retryKey);
    expect({ status: reused.status, code: reused.json.code }).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('a same-key retry of a complete answer is the ordinary replay', async () => {
    const d = await completedTask(owner, projectName);
    const retryKey = key();
    const first = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [d] }, retryKey);
    expect(codes(first.json)).toEqual(['ARCHIVED']);
    const again = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [d] }, retryKey);
    expect(again.status).toBe(200);
    expect(again.headers.get('retry-replayed')).toBe('true');
    expect(again.headers.get('retry-resumed')).toBeNull();
    expect(again.json).toEqual(first.json);
    expect(await archiveHistoryRows(d)).toBe(1);
  });

  it('a refused resume puts the stored answer back instead of losing it', async () => {
    const [e, f] = [await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const retryKey = key();
    const injected = injectFailures([f]);
    try {
      expect(codes((await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [e, f] }, retryKey)).json))
        .toEqual(['ARCHIVED', 'ERROR']);
      // The resumed attempt fails as a whole (a 500 from the route's floor).
      const snapshot = jest.spyOn(taskManagerDB, 'bulkArchiveSnapshot').mockRejectedValueOnce(new Error('injected route failure'));
      const failed = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [e, f] }, retryKey);
      snapshot.mockRestore();
      expect(failed.status).toBe(500);
      const kept = await recordsFor(retryKey);
      expect(kept.map((row) => row.state)).toEqual(['completed']);
      expect(codes(kept[0].body)).toEqual(['ARCHIVED', 'ERROR']);
      // …and the next exact retry still resumes from it.
      const done = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [e, f] }, retryKey);
      expect(done.json.results.map((row: any) => [row.code, row.carried === true])).toEqual([['ARCHIVED', true], ['ARCHIVED', false]]);
    } finally {
      injected.restore();
    }
    expect([await archiveHistoryRows(e), await archiveHistoryRows(f)]).toEqual([1, 1]);
  });
});

describe('(a2) the resume is bound to one credential and is claimed by one retry at a time', () => {
  // Review l4b R1: the credential scope and the atomic completed -> in_flight
  // re-claim were not measured by this suite. Both are now.
  it('the same key and body from a second credential of the SAME principal gets its own record and never resumes the first answer', async () => {
    const [a, b] = [await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const second = await principalService.issueCredential(
      { principalId: main.id, scopes: ['tasks:read', 'tasks:write', 'projects:read', 'projects:write'], transport: 'any' }, SYSTEM_ACTOR);
    const secondCaller: Who = { id: main.id, headers: { Authorization: `Bearer ${second.fullKey}` } };
    const retryKey = key();
    const injected = injectFailures([b]);
    try {
      const first = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [a, b] }, retryKey);
      expect(codes(first.json)).toEqual(['ARCHIVED', 'ERROR']);
      const other = await rest(secondCaller, 'POST', '/tasks/bulk-archive', { taskIds: [a, b] }, retryKey);
      expect(other.status).toBe(200);
      expect(other.headers.get('retry-resumed')).toBeNull();
      expect(other.headers.get('retry-replayed')).toBeNull();
      expect(other.json.retry).toBeUndefined();
      // Answered afresh under its own authority: nothing is carried from the first credential's answer.
      expect(other.json.results.map((row: any) => [row.code, row.carried === true]))
        .toEqual([['ALREADY_ARCHIVED', false], ['ARCHIVED', false]]);
    } finally {
      injected.restore();
    }
    const scopes: string[] = (await pool.query(
      'SELECT scope FROM operation_idempotency_records WHERE idempotency_key = $1 ORDER BY scope', [retryKey])).rows.map((row: any) => String(row.scope));
    expect(scopes).toHaveLength(2);
    expect(new Set(scopes).size).toBe(2);
    expect(scopes.every((scope) => scope.startsWith('cred:'))).toBe(true);
    expect([await archiveHistoryRows(a), await archiveHistoryRows(b)]).toEqual([1, 1]);
  });

  it('three concurrent same-key retries: exactly one resumes, the others get 409, and the missing Task is archived once', async () => {
    const [a, b] = [await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const retryKey = key();
    const injected = injectFailures([b]);
    try {
      expect(codes((await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [a, b] }, retryKey)).json)).toEqual(['ARCHIVED', 'ERROR']);
    } finally {
      injected.restore();
    }
    // Slow the act down so the three retries overlap inside the resumed attempt.
    const original = taskManagerDB.archiveTask.bind(taskManagerDB);
    const calls: string[] = [];
    const slow = jest.spyOn(taskManagerDB, 'archiveTask').mockImplementation(async (...args: any[]) => {
      calls.push(String(args[0]));
      await new Promise((resolve) => setTimeout(resolve, 700));
      return original(...args);
    });
    let shapes: string[] = [];
    try {
      const answers = await Promise.all([1, 2, 3].map(() => rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [a, b] }, retryKey)));
      shapes = answers.map((answer) => `${answer.status}:${answer.json.code ?? ''}:${answer.headers.get('retry-resumed') ?? ''}`).sort();
    } finally {
      slow.mockRestore();
    }
    expect(shapes).toEqual(['200::true', '409:IDEMPOTENCY_KEY_IN_FLIGHT:', '409:IDEMPOTENCY_KEY_IN_FLIGHT:']);
    expect(calls).toEqual([b]);
    expect([await archiveHistoryRows(a), await archiveHistoryRows(b)]).toEqual([1, 1]);
    const records = await recordsFor(retryKey);
    expect(records.map((row) => row.state)).toEqual(['completed']);
    expect(codes(records[0].body)).toEqual(['ARCHIVED', 'ARCHIVED']);
  });
});

describe('(c) a retry never acts on a Task the caller can no longer act on', () => {
  it('a Task outside the caller\'s grants on the retry answers NOT_FOUND, carried or not, and is not archived', async () => {
    const reader = await human();
    const project = (await pool.query('INSERT INTO projects (name, owner_principal_id) VALUES ($1, $2) RETURNING id, name',
      [`Bulk retry granted ${tag()}`, owner.id])).rows[0];
    const [x, y] = [await completedTask(owner, String(project.name)), await completedTask(owner, String(project.name))];
    for (const verb of ['read', 'write']) {
      await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
        VALUES ('principal', $1, 'project', $2, $3) ON CONFLICT DO NOTHING`, [reader.id, project.id, verb]);
    }
    const retryKey = key();
    const injected = injectFailures([y]);
    try {
      const first = await rest(reader, 'POST', '/tasks/bulk-archive', { taskIds: [x, y] }, retryKey);
      expect(codes(first.json)).toEqual(['ARCHIVED', 'ERROR']);
      await pool.query('DELETE FROM grants WHERE grantee_id = $1 AND resource_id = $2', [reader.id, project.id]);
      injected.calls.length = 0;
      const retry = await rest(reader, 'POST', '/tasks/bulk-archive', { taskIds: [x, y] }, retryKey);
      expect(retry.status).toBe(200);
      expect(retry.json.results).toEqual([
        { id: x, archived: false, code: 'NOT_FOUND', error: 'Task not found' },
        { id: y, archived: false, code: 'NOT_FOUND', error: 'Task not found' },
      ]);
      expect(retry.json.readBack).toEqual({ checked: 0, clean: true, drift: [] });
      expect(injected.calls).toEqual([]);
    } finally {
      injected.restore();
    }
    expect([await statusOf(x), await statusOf(y)]).toEqual(['archived', 'completed']);
  });
});

describe('(d) the read-back reports zero drift on a clean run and the injected drift on a dirty one', () => {
  it('reports a Phase moved and an archive history row removed behind the act', async () => {
    const [p, q, r] = [await completedTask(owner, projectName), await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const otherPhase = String((await pool.query(
      "INSERT INTO phases (project_id, name, status, position) VALUES ($1, $2, 'todo', 40) RETURNING id", [projectId, `drift ${tag()}`])).rows[0].id);
    const before = (await pool.query('SELECT phase_id FROM tasks WHERE id = $1', [p])).rows[0].phase_id ?? null;
    const original = taskManagerDB.bulkArchiveCompleted.bind(taskManagerDB);
    const dirty = jest.spyOn(taskManagerDB, 'bulkArchiveCompleted').mockImplementationOnce(async (...args: any[]) => {
      const outcome = await original(...args);
      await pool.query('UPDATE tasks SET phase_id = $2 WHERE id = $1', [p, otherPhase]);
      await pool.query("DELETE FROM task_history WHERE task_id = $1 AND new_value = 'archived'", [q]);
      return outcome;
    });
    let answer: any;
    try {
      answer = await rest(main, 'POST', '/tasks/bulk-archive', { taskIds: [p, q, r] }, key());
    } finally {
      dirty.mockRestore();
    }
    expect(codes(answer.json)).toEqual(['ARCHIVED', 'ARCHIVED', 'ARCHIVED']);
    expect(answer.json.readBack.checked).toBe(3);
    expect(answer.json.readBack.clean).toBe(false);
    expect(answer.json.readBack.drift).toEqual([
      { id: p, field: 'phaseId', expected: before, actual: otherPhase },
      { id: q, field: 'history', expected: 'status archived', actual: 'no archive history row' },
    ]);
  });
});

describe('(e) MCP and the CLI', () => {
  it('MCP requires the key and resumes a partial batch with it', async () => {
    const [m1, m2] = [await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const missing = await mcp(main, 'relayhall_task_archive_bulk', { taskIds: [m1, m2] });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('idempotencyKey');
    expect([await statusOf(m1), await statusOf(m2)]).toEqual(['completed', 'completed']);
    const retryKey = key();
    const injected = injectFailures([m1]);
    try {
      const first = await mcp(main, 'relayhall_task_archive_bulk', { taskIds: [m1, m2], idempotencyKey: retryKey });
      expect(first.isError).toBe(false);
      expect(codes(first.value)).toEqual(['ERROR', 'ARCHIVED']);
      injected.calls.length = 0;
      const retry = await mcp(main, 'relayhall_task_archive_bulk', { taskIds: [m1, m2], idempotencyKey: retryKey });
      expect(retry.isError).toBe(false);
      expect(retry.value.results.map((row: any) => [row.code, row.carried === true])).toEqual([['ARCHIVED', false], ['ARCHIVED', true]]);
      expect(retry.value.readBack).toEqual({ checked: 2, clean: true, drift: [] });
      expect(injected.calls).toEqual([m1]);
    } finally {
      injected.restore();
    }
    expect([await archiveHistoryRows(m1), await archiveHistoryRows(m2)]).toEqual([1, 1]);
  });

  it('the CLI sends a key, resumes with the same key, and prints the read-back', async () => {
    const [c1, c2] = [await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const token = main.headers.Authorization.replace(/^Bearer /, '');
    const minted = await cli(token, ['bulk-archive', c1]);
    expect(minted.code).toBe(0);
    expect(minted.stderr).toMatch(/Retry key: cli-bulk-archive-/);
    expect(minted.stderr).toContain('Read-back: 1 Task(s) checked, no drift');
    const mintedKey = /Retry key: (\S+)/.exec(minted.stderr)![1];
    expect((await recordsFor(mintedKey)).map((row) => row.operation)).toEqual(['task.bulk.archive']);

    const retryKey = key();
    const injected = injectFailures([c2]);
    try {
      const first = await cli(token, ['bulk-archive', c2, '--idempotency-key', retryKey]);
      expect(first.code).toBe(0);
      expect(codes(JSON.parse(first.stdout))).toEqual(['ERROR']);
      const retry = await cli(token, ['bulk-archive', c2, '--idempotency-key', retryKey]);
      expect(retry.code).toBe(0);
      expect(codes(JSON.parse(retry.stdout))).toEqual(['ARCHIVED']);
      expect(retry.stderr).toContain('Read-back: 1 Task(s) checked, no drift');
    } finally {
      injected.restore();
    }
    expect([await statusOf(c1), await statusOf(c2)]).toEqual(['archived', 'archived']);
    expect(await archiveHistoryRows(c2)).toBe(1);
  });

  it('MCP bulk-unarchive requires idempotencyKey, resumes partial failures with carried:true, and verifies readBack', async () => {
    const [u1, u2] = [await completedTask(owner, projectName), await completedTask(owner, projectName)];
    const archived = await mcp(main, 'relayhall_task_archive_bulk', { taskIds: [u1, u2], idempotencyKey: key() });
    expect(archived.isError).toBe(false);
    expect(codes(archived.value)).toEqual(['ARCHIVED', 'ARCHIVED']);

    const missing = await mcp(main, 'relayhall_task_unarchive_bulk', { taskIds: [u1, u2] });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('idempotencyKey');
    expect([await statusOf(u1), await statusOf(u2)]).toEqual(['archived', 'archived']);

    const retryKey = key();
    const injected = injectUnarchiveFailures([u1]);
    try {
      const first = await mcp(main, 'relayhall_task_unarchive_bulk', { taskIds: [u1, u2], reason: 'reopen batch', idempotencyKey: retryKey });
      expect(first.isError).toBe(false);
      expect(first.value.results.map((row: any) => row.code)).toEqual(['ERROR', 'UNARCHIVED']);
      expect(first.value.readBack).toEqual({ checked: 2, clean: true, drift: [] });

      injected.calls.length = 0;
      const retry = await mcp(main, 'relayhall_task_unarchive_bulk', { taskIds: [u1, u2], reason: 'reopen batch', idempotencyKey: retryKey });
      expect(retry.isError).toBe(false);
      expect(retry.value.results.map((row: any) => [row.code, row.carried === true])).toEqual([['UNARCHIVED', false], ['UNARCHIVED', true]]);
      expect(retry.value.readBack).toEqual({ checked: 2, clean: true, drift: [] });
      expect(injected.calls).toEqual([u1]);
    } finally {
      injected.restore();
    }
    expect([await statusOf(u1), await statusOf(u2)]).toEqual(['completed', 'completed']);
  });
});

describe('(f) migration 203, pinned by name', () => {
  const checkDefinitions = async (q: { query: (text: string, params?: unknown[]) => Promise<any> }) => (await q.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'operation_idempotency_records'::regclass
        AND conname IN ('operation_idempotency_operation_policy', 'operation_idempotency_operation_scope') ORDER BY conname`)).rows;
  const probe = async (scope: string, operation: string, policy: string): Promise<string> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO operation_idempotency_records (scope, operation, idempotency_key, request_hash, state, replay_policy, expires_at)
        VALUES ($1, $2, $3, 'h', 'in_flight', $4, now() + interval '1 day')`, [scope, operation, `probe-${crypto.randomUUID()}`, policy]);
      return 'admitted';
    } catch (error: any) {
      return String(error?.constraint ?? error?.code ?? error?.message);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  };
  const fileOperations = (sql: string) => replayedChecks(sql).map((check) => ({
    conname: check.constraint,
    operations: [...check.predicate.matchAll(/'([a-z][a-z.]+)'/g)].map((match) => match[1]).filter((name) => name.includes('.')).sort(),
  }));

  it('holds task.bulk.archive in both named CHECKs, credential-scoped with return replay', async () => {
    expect(IDEMPOTENT_OPERATIONS['task.bulk.archive']).toEqual({ scope: 'credential', replay: 'return' });
    const rows = await checkDefinitions(pool);
    expect(rows.map((row: any) => row.conname)).toEqual(['operation_idempotency_operation_policy', 'operation_idempotency_operation_scope']);
    for (const row of rows) expect(`${row.conname}: ${String(row.def).includes("'task.bulk.archive'")}`).toBe(`${row.conname}: true`);
    expect(await probe(`cred:${crypto.randomUUID()}`, 'task.bulk.archive', 'return')).toBe('admitted');
    expect(await probe(`user:${tag()}`, 'task.bulk.archive', 'return')).toBe('admitted');
    expect(await probe(`prin:${crypto.randomUUID()}`, 'task.bulk.archive', 'return')).toBe('operation_idempotency_operation_scope');
    expect(await probe(`cred:${crypto.randomUUID()}`, 'task.bulk.archive', 'refuse')).toBe('operation_idempotency_operation_policy');
  });

  it('restates 193 in full and adds exactly task.bulk.archive to each CHECK', () => {
    const before = fileOperations(MIGRATION_193);
    const after = fileOperations(MIGRATION_203);
    expect(after.map((check) => check.conname)).toEqual(['operation_idempotency_operation_policy', 'operation_idempotency_operation_scope']);
    expect(after.map((check) => check.conname)).toEqual(before.map((check) => check.conname));
    after.forEach((check, index) => expect(check.operations).toEqual([...before[index].operations, 'task.bulk.archive'].sort()));
    // The refuse half and the principal half are untouched.
    expect(MIGRATION_203.replace(/--[^\n]*/g, '').replace(/,\s*'task\.bulk\.archive'/g, '').trim())
      .toBe(MIGRATION_193.replace(/--[^\n]*/g, '').trim());
  });

  it('re-applies cleanly in a rolled-back transaction, a rerun changes nothing, and opens no transaction of its own', async () => {
    const found = await checkDefinitions(pool);
    await replayInRolledBackTransaction(pool, 'the replay of migration 203', async (client: any) => {
      await setAsideRowsOnlyLaterMigrationsAdmit(client, MIGRATION_203_FILE);
      await client.query(MIGRATION_203);
      const once = await checkDefinitions(client);
      await client.query(MIGRATION_203);
      expect(await checkDefinitions(client)).toEqual(once);
      const liveOperations = (rows: any[]) => rows.map((row: any) => ({
        conname: row.conname,
        operations: [...String(row.def).matchAll(/'([a-z][a-z.]+)'/g)].map((match) => match[1]).filter((name) => name.includes('.')).sort(),
      }));
      expect(liveOperations(once)).toEqual(fileOperations(MIGRATION_203));
      // The live definition before the replay is the latest restatement's, read from the files.
      const later = laterRedefinitions(MIGRATION_203_FILE)
        .filter((entry) => entry.objects.includes('con:operation_idempotency_operation_policy'))
        .map((entry) => entry.later).sort();
      const latest = later.length > 0 ? fs.readFileSync(path.join(MIGRATIONS_DIR, later[later.length - 1]), 'utf8') : MIGRATION_203;
      expect(liveOperations(found)).toEqual(fileOperations(latest));
    });
    expect(MIGRATION_203.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
  });
});
