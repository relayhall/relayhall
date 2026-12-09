/**
 * Card 1aeae416 (V-92): Task parent integrity & concealment live gate.
 *
 * Proves against real PostgreSQL + Express + MCP + CLI:
 *  1. Malformed `parentId` on POST /tasks and PATCH /tasks/:id returns
 *     400 INVALID_PARENT_ID (same bytes for all roles).
 *  2. Attaching a child to an unreadable parent vs a nonexistent parent on
 *     POST /tasks and PATCH /tasks/:id returns byte-identical 404 PARENT_TASK_NOT_FOUND
 *     across session and connector callers, leaving zero rows written.
 *  3. Admin/root naming a nonexistent parentId also gets 404 PARENT_TASK_NOT_FOUND.
 *  4. Naming a readable parent succeeds and propagates cleanly to REST, MCP
 *     (`relayhall_task_get`, `relayhall_task_list`), and CLI (`show`, `list --parent`).
 *  5. Self-parent (`SELF_PARENT`) and ancestor cycle (`CIRCULAR_PARENT`) are
 *     refused 400 on PATCH /tasks/:id.
 *  6. Deleting a parent Task clears `parent_id = NULL` in PostgreSQL inside the
 *     same deleting transaction, leaving zero dangling ids on REST, MCP, or CLI.
 *  7. Per owner ruling E669, MCP `relayhall_task_create` / `relayhall_task_update`
 *     and CLI `create` / `update` do not expose `parentId` writes.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for taskParentIntegrityLive.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('taskParentIntegrityLive refuses a non-disposable database target');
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
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(600_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const SYSTEM_ACTOR = { handle: 'parent-integrity-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const RUN = tag();

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }

let server: http.Server;
let origin = '';
let ROOT: Caller;
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let ROOT_ID = '';
let A_ID = '';
let B_ID = '';
let PROJECT_A = '';
let PROJECT_A_NAME = '';
let SHARED = '';
let PRIVATE = '';
let OPEN_PARENT = '';
let HIDDEN_PARENT = '';
let CHILD_A = '';
const NONEXISTENT = crypto.randomUUID();

async function request(
  who: Caller,
  method: string,
  routePath: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: {
      ...who.headers,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.text() };
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = JSON.parse(await response.text());
  return {
    text: String(body?.result?.content?.[0]?.text ?? JSON.stringify(body?.error ?? body)),
    isError: Boolean(body?.result?.isError) || Boolean(body?.error),
  };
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

async function createAccount(role: string): Promise<string> {
  const handle = `tpi-acct-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const handle = `tpi-conn-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'parent integrity connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function createProject(name: string, visibility: 'private' | 'shared', owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}

async function insertTask(title: string, projectId: string, creator: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, shepherd_principal_id)
     VALUES ($1, $4, 'todo', 'private', $2, $3, $3) RETURNING id`,
    [title, projectId, creator, `parent integrity ${title}`],
  )).rows[0].id);
}

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT_ID = await createAccount('admin');
  ROOT = await sessionCaller('root', ROOT_ID);
  B_ID = await createAccount('user');
  A_ID = await createAccount('user');
  SESSION_A = await sessionCaller('session-a', A_ID);
  CONNECTOR_A = await connectorCaller('connector-a', A_ID, ['tasks:read', 'tasks:write', 'projects:read']);
  const brief = await mcp(CONNECTOR_A.token as string, 'relayhall_brief_compile', { session: true });
  expect(brief.isError).toBe(false);

  PROJECT_A_NAME = `tpi-proj-a-${RUN}`;
  PROJECT_A = await createProject(PROJECT_A_NAME, 'private', A_ID);
  SHARED = await createProject(`tpi-shared-${RUN}`, 'shared', B_ID);
  PRIVATE = await createProject(`tpi-private-${RUN}`, 'private', B_ID);

  OPEN_PARENT = await insertTask(`tpi open parent ${RUN}`, SHARED, B_ID);
  HIDDEN_PARENT = await insertTask(`tpi hidden parent ${RUN}`, PRIVATE, B_ID);
  CHILD_A = await insertTask(`tpi child a ${RUN}`, PROJECT_A, A_ID);
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

describe('1aeae416 shape validation on POST /tasks and PATCH /tasks/:id', () => {
  const BAD_VALUES: unknown[] = ['', 'not-a-uuid', `{${OPEN_PARENT}}`, `${OPEN_PARENT} `, OPEN_PARENT.slice(0, 8), 123, {}];

  it('malformed parentId returns 400 INVALID_PARENT_ID across all callers on POST and PATCH', async () => {
    for (const bad of BAD_VALUES) {
      for (const who of [ROOT, SESSION_A, CONNECTOR_A]) {
        const created = await request(who, 'POST', '/tasks', {
          title: `bad-parent-${RUN}`,
          project: PROJECT_A_NAME,
          parentId: bad,
        });
        expect(`${who.label} POST ${JSON.stringify(bad)} ${created.status}`).toBe(`${who.label} POST ${JSON.stringify(bad)} 400`);
        expect(JSON.parse(created.body).code).toBe('INVALID_PARENT_ID');

        const patched = await request(who, 'PATCH', `/tasks/${CHILD_A}`, { parentId: bad });
        expect(`${who.label} PATCH ${JSON.stringify(bad)} ${patched.status}`).toBe(`${who.label} PATCH ${JSON.stringify(bad)} 400`);
        expect(JSON.parse(patched.body).code).toBe('INVALID_PARENT_ID');
      }
    }
    const count = await pool.query(`SELECT count(*)::int AS n FROM tasks WHERE title = $1`, [`bad-parent-${RUN}`]);
    expect(count.rows[0].n).toBe(0);
  });
});

describe('1aeae416 parent readability & existence concealment (POST /tasks and PATCH /tasks/:id)', () => {
  it('POST /tasks: hidden vs nonexistent parentId return byte-identical 404 PARENT_TASK_NOT_FOUND and insert zero rows', async () => {
    const title = `conceal-create-${RUN}`;
    for (const who of [SESSION_A, CONNECTOR_A]) {
      const hidden = await request(who, 'POST', '/tasks', { title, project: PROJECT_A_NAME, parentId: HIDDEN_PARENT });
      const hiddenUpper = await request(who, 'POST', '/tasks', { title, project: PROJECT_A_NAME, parentId: HIDDEN_PARENT.toUpperCase() });
      const missing = await request(who, 'POST', '/tasks', { title, project: PROJECT_A_NAME, parentId: NONEXISTENT });

      expect(hidden.status).toBe(404);
      expect(JSON.parse(hidden.body).code).toBe('PARENT_TASK_NOT_FOUND');
      expect(`${who.label}\n${hidden.status} ${hidden.body}`).toBe(`${who.label}\n${missing.status} ${missing.body}`);
      expect(`${who.label} upper\n${hiddenUpper.status} ${hiddenUpper.body}`).toBe(`${who.label} upper\n${missing.status} ${missing.body}`);
    }

    const rootMissing = await request(ROOT, 'POST', '/tasks', { title, project: PROJECT_A_NAME, parentId: NONEXISTENT });
    expect(rootMissing.status).toBe(404);
    expect(JSON.parse(rootMissing.body).code).toBe('PARENT_TASK_NOT_FOUND');

    const rows = await pool.query('SELECT id FROM tasks WHERE title = $1', [title]);
    expect(rows.rows).toHaveLength(0);
  });

  it('PATCH /tasks/:id: hidden vs nonexistent parentId return byte-identical 404 PARENT_TASK_NOT_FOUND and leave parent_id untouched', async () => {
    for (const who of [SESSION_A, CONNECTOR_A]) {
      const hidden = await request(who, 'PATCH', `/tasks/${CHILD_A}`, { parentId: HIDDEN_PARENT });
      const missing = await request(who, 'PATCH', `/tasks/${CHILD_A}`, { parentId: NONEXISTENT });

      expect(hidden.status).toBe(404);
      expect(JSON.parse(hidden.body).code).toBe('PARENT_TASK_NOT_FOUND');
      expect(`${who.label}\n${hidden.status} ${hidden.body}`).toBe(`${who.label}\n${missing.status} ${missing.body}`);
    }

    const rootMissing = await request(ROOT, 'PATCH', `/tasks/${CHILD_A}`, { parentId: NONEXISTENT });
    expect(rootMissing.status).toBe(404);
    expect(JSON.parse(rootMissing.body).code).toBe('PARENT_TASK_NOT_FOUND');

    const stored = await pool.query('SELECT parent_id FROM tasks WHERE id = $1', [CHILD_A]);
    expect(stored.rows[0].parent_id).toBeNull();
  });

  it('readable parent succeeds on POST & PATCH and propagates across REST, MCP, and CLI', async () => {
    const createRes = await request(CONNECTOR_A, 'POST', '/tasks', {
      title: `open-child-${RUN}`,
      project: PROJECT_A_NAME,
      parentId: OPEN_PARENT.toUpperCase(),
    });
    expect(createRes.status).toBe(201);
    const createdId = JSON.parse(createRes.body).task.id;
    expect(JSON.parse(createRes.body).task.parentId).toBe(OPEN_PARENT);

    const restGet = await request(SESSION_A, 'GET', `/tasks/${createdId}`);
    expect(restGet.status).toBe(200);
    expect(JSON.parse(restGet.body).task.parentId).toBe(OPEN_PARENT);

    const mcpGet = await mcp(CONNECTOR_A.token as string, 'relayhall_task_get', { task: createdId, response_format: 'detailed' });
    expect(mcpGet.isError).toBe(false);
    expect(mcpGet.text).toContain(OPEN_PARENT);

    const mcpList = await mcp(CONNECTOR_A.token as string, 'relayhall_task_list', { parentId: OPEN_PARENT, response_format: 'detailed' });
    expect(mcpList.isError).toBe(false);
    expect(mcpList.text).toContain(createdId);

    const cliList = await cli(CONNECTOR_A.token as string, ['list', '--parent', OPEN_PARENT]);
    expect(cliList.code).toBe(0);
    expect(cliList.stdout).toContain(`open-child-${RUN}`);

    const patchRes = await request(SESSION_A, 'PATCH', `/tasks/${CHILD_A}`, { parentId: OPEN_PARENT });
    expect(patchRes.status).toBe(200);
    expect(JSON.parse(patchRes.body).task.parentId).toBe(OPEN_PARENT);

    const clearRes = await request(SESSION_A, 'PATCH', `/tasks/${CHILD_A}`, { parentId: null });
    expect(clearRes.status).toBe(200);
    expect(JSON.parse(clearRes.body).task.parentId).toBeNull();
  });

  it('refuses self-parent and ancestor cycles with 400', async () => {
    const selfRes = await request(SESSION_A, 'PATCH', `/tasks/${CHILD_A}`, { parentId: CHILD_A.toUpperCase() });
    expect(selfRes.status).toBe(400);
    expect(JSON.parse(selfRes.body).code).toBe('SELF_PARENT');

    const parentTaskRes = await request(SESSION_A, 'POST', '/tasks', { title: `cycle-parent-${RUN}`, project: PROJECT_A_NAME });
    const cycleParentId = JSON.parse(parentTaskRes.body).task.id;
    const attach = await request(SESSION_A, 'PATCH', `/tasks/${CHILD_A}`, { parentId: cycleParentId });
    expect(attach.status).toBe(200);

    const cycle = await request(SESSION_A, 'PATCH', `/tasks/${cycleParentId}`, { parentId: CHILD_A });
    expect(cycle.status).toBe(400);
    expect(JSON.parse(cycle.body).code).toBe('CIRCULAR_PARENT');

    await request(SESSION_A, 'PATCH', `/tasks/${CHILD_A}`, { parentId: null });
  });
});

describe('1aeae416 deleted parent cleanup and E669 MCP/CLI parity', () => {
  it('deleting a parent Task clears child parent_id in PostgreSQL and agrees across REST, MCP, and CLI', async () => {
    const pRes = await request(SESSION_A, 'POST', '/tasks', { title: `temp-parent-${RUN}`, project: PROJECT_A_NAME });
    expect(pRes.status).toBe(201);
    const tempParentId = JSON.parse(pRes.body).task.id;

    const cRes = await request(SESSION_A, 'POST', '/tasks', {
      title: `orphan-after-delete-${RUN}`,
      project: PROJECT_A_NAME,
      parentId: tempParentId,
    });
    expect(cRes.status).toBe(201);
    const childId = JSON.parse(cRes.body).task.id;

    const delRes = await request(ROOT, 'DELETE', `/tasks/${tempParentId}`);
    expect(delRes.status).toBe(200);

    const dbRow = await pool.query('SELECT parent_id FROM tasks WHERE id = $1', [childId]);
    expect(dbRow.rows[0].parent_id).toBeNull();

    const restChild = await request(ROOT, 'GET', `/tasks/${childId}`);
    expect(restChild.status).toBe(200);
    expect(JSON.parse(restChild.body).task.parentId).toBeNull();

    const restChildren = await request(ROOT, 'GET', `/tasks?parentId=${tempParentId}`);
    expect(`${restChildren.status} ${restChildren.body}`).toBe('200 {"success":true,"tasks":[]}');

    const mcpGet = await mcp(CONNECTOR_A.token as string, 'relayhall_task_get', { task: childId, response_format: 'detailed' });
    expect(mcpGet.isError).toBe(false);
    expect(mcpGet.text).not.toContain(tempParentId);

    const cliList = await cli(CONNECTOR_A.token as string, ['list', '--parent', tempParentId]);
    expect(cliList.code).toBe(0);
    expect(cliList.stdout).toContain('No tasks found.');

    const reattach = await request(SESSION_A, 'PATCH', `/tasks/${childId}`, { parentId: tempParentId });
    const missing = await request(SESSION_A, 'PATCH', `/tasks/${childId}`, { parentId: NONEXISTENT });
    expect(`${reattach.status} ${reattach.body}`).toBe(`${missing.status} ${missing.body}`);
  });

  it('per E669, MCP create/update and CLI create/update do not write parentId', async () => {
    const mcpCreate = await mcp(CONNECTOR_A.token as string, 'relayhall_task_create', {
      idempotencyKey: `e669-${RUN}`,
      title: `e669-${RUN}`,
      parentId: OPEN_PARENT,
    });
    expect(mcpCreate.isError).toBe(true);

    const mcpUpdate = await mcp(CONNECTOR_A.token as string, 'relayhall_task_update', {
      task: CHILD_A,
      parentId: OPEN_PARENT,
    });
    expect(mcpUpdate.isError).toBe(true);

    const createHelp = await cli(CONNECTOR_A.token as string, ['create', '--help']);
    expect(createHelp.stdout).not.toContain('--parent');
    const updateHelp = await cli(CONNECTOR_A.token as string, ['update', '--help']);
    expect(updateHelp.stdout).not.toContain('--parent');
  });
});
