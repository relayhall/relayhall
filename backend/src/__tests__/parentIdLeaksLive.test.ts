/**
 * Card 55646349: A HIDDEN PARENT TASK IS ABSENT - ON THE /ws STREAM AND FROM
 * THE CHILD-LIST FILTER.
 *
 * F1. `task.created` / `task.updated` frames carry a whole hydrated Task. The
 *     stream narrowed the four dependency fields by hand but left `parentId`
 *     alone, so a subscriber who may read a Task received its hidden parent's
 *     id. The frame now passes the Task answer serialiser
 *     (`narrowTaskAnswerWithReadable`, the rule every REST answer gets) with
 *     the SUBSCRIBER's own read decision.
 * F2. `GET /tasks?parentId=<id>` listed the readable children of a parent the
 *     caller may not read: a membership oracle for anyone holding the id. A
 *     hidden parent now answers exactly as a parent that does not exist (no
 *     children). The same filter is on MCP `relayhall_task_list` and CLI
 *     `relayhall list --parent`, through the same REST door.
 *
 * THE PROPERTY (paired, byte-identical): Account A, who reads the child but
 * not the parent, gets the SAME BYTES whether the parent is hidden or does not
 * exist, on the socket (both frame kinds) and on REST, MCP and CLI. An
 * administrator, and a parent A may read, are the controls: the hidden
 * relation is real and the narrowing is not an empty answer for everyone.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * Writes to a DISPOSABLE database only. Excluded from the default jest run;
 * runs inside `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the parent id drill reads real rows, so it never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The parent id drill refuses a non-disposable database target');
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
const { taskManagerDB } = require('../services/TaskManagerDB');
const { wireTaskWebSocketEvents } = require('../services/websocket');
const { MemoryRealtimeTransport } = require('../services/realtimeTransport');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(600_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const SYSTEM_ACTOR = { handle: 'parent-id-suite', authMethod: 'system' as const };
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
let SHARED = '';
let PRIVATE = '';

/** The child A reads; its parent is set per state. */
let CHILD = '';
/** Another child A reads, whose parent A also reads (the REST/MCP/CLI control). */
let OPEN_CHILD = '';
let OPEN_PARENT = '';
/** The hidden parent (Account B's private Project). */
let HIDDEN_PARENT = '';
/** An id no Task has: "the parent does not exist". */
const NONEXISTENT = crypto.randomUUID();
const HIDDEN_WORD = `lpid-hidden-${RUN}`;

async function call(who: Caller, routePath: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, { headers: who.headers });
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

async function account(role: string): Promise<string> {
  const handle = `lpid-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const handle = `lpid-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'parent id connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function project(name: string, visibility: 'private' | 'shared', owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}

async function task(title: string, projectId: string, creator: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, shepherd_principal_id)
     VALUES ($1, $4, 'todo', 'private', $2, $3, $3) RETURNING id`,
    [title, projectId, creator, `parent id fixture ${title}`],
  )).rows[0].id);
}

/** Writes `parent_id` without the row's triggers: the child's own `updated_at`
 *  does not move between the paired states, so the frames can be compared whole. */
async function setParent(taskId: string, parentId: string | null): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query('UPDATE tasks SET parent_id = $2 WHERE id = $1', [taskId, parentId]);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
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

// ── The /ws stream, wired exactly as the server wires it, over a recording sink ──

/** Frames received, per subscriber principal, as the bytes `sendToPrincipal` would send. */
const frames = new Map<string, string[]>();
let subscribers: string[] = [];
const sink = {
  connectedPrincipalIds: (): string[] => subscribers,
  sendToPrincipal: (principalId: string, data: unknown): void => {
    const list = frames.get(principalId) ?? [];
    list.push(JSON.stringify(data));
    frames.set(principalId, list);
  },
};
/** The real Task store's reads, behind an emitter this suite drives. */
const events = Object.assign(new EventEmitter(), {
  isTaskBlocked: (id: string) => taskManagerDB.isTaskBlocked(id),
  getBlockingTasks: (id: string) => taskManagerDB.getBlockingTasks(id),
  getDependentTasks: (id: string) => taskManagerDB.getDependentTasks(id),
  getTask: (id: string) => taskManagerDB.getTask(id),
});
let wiring: { flush(): Promise<void>; detach(): void };

/** The task.created and task.updated frames CHILD produces for each subscriber, now. */
async function childFrames(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const kind of ['task.created', 'task.updated']) {
    frames.clear();
    events.emit(kind, { id: CHILD });
    await wiring.flush();
    for (const principalId of subscribers) {
      const received = (frames.get(principalId) ?? []).filter((frame) => JSON.parse(frame).type === kind);
      // Exactly one frame per kind: the narrowing never drops the Task itself.
      expect(`${kind} ${principalId} ${received.length}`).toBe(`${kind} ${principalId} 1`);
      out.set(`${kind} ${principalId}`, received[0]);
    }
  }
  return out;
}

const parentOf = (frame: string): unknown => JSON.parse(frame).task.parentId;

let SOCKET_HIDDEN: Map<string, string>;
let SOCKET_NONEXISTENT: Map<string, string>;
let SOCKET_OPEN: Map<string, string>;
/** V-92 C1: the administrator's REST answers in the hidden and nonexistent-parent states. */
let ADMIN_REST_HIDDEN: any;
let ADMIN_REST_NONEXISTENT: any;
let ADMIN_LIST_NONEXISTENT = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT_ID = await account('admin');
  ROOT = await sessionCaller('root session', ROOT_ID);
  B_ID = await account('user');
  A_ID = await account('user');
  SESSION_A = await sessionCaller('account A session', A_ID);
  CONNECTOR_A = await connectorCaller('account A connector', A_ID, ['tasks:read', 'projects:read']);
  const brief = await mcp(CONNECTOR_A.token as string, 'relayhall_brief_compile', { session: true });
  expect(brief.isError).toBe(false);

  SHARED = await project(`lpid-shared-${RUN}`, 'shared', B_ID);
  PRIVATE = await project(`lpid-private-${RUN}`, 'private', B_ID);
  CHILD = await task(`lpid child ${RUN}`, SHARED, ROOT_ID);
  OPEN_PARENT = await task(`lpid open parent ${RUN}`, SHARED, ROOT_ID);
  OPEN_CHILD = await task(`lpid open child ${RUN}`, SHARED, ROOT_ID);
  await setParent(OPEN_CHILD, OPEN_PARENT);
  HIDDEN_PARENT = await task(`${HIDDEN_WORD} parent`, PRIVATE, B_ID);

  subscribers = [A_ID, ROOT_ID];
  wiring = wireTaskWebSocketEvents({ wsService: sink, taskManager: events, realtimeTransport: new MemoryRealtimeTransport() });

  await setParent(CHILD, HIDDEN_PARENT);
  SOCKET_HIDDEN = await childFrames();
  ADMIN_REST_HIDDEN = JSON.parse((await call(ROOT, `/tasks/${CHILD}`)).body);
  await setParent(CHILD, NONEXISTENT);
  SOCKET_NONEXISTENT = await childFrames();
  // A dangling parent id (no foreign key): what a deleted parent leaves.
  ADMIN_REST_NONEXISTENT = JSON.parse((await call(ROOT, `/tasks/${CHILD}`)).body);
  const adminList = await call(ROOT, `/tasks?parentId=${NONEXISTENT}`);
  ADMIN_LIST_NONEXISTENT = `${adminList.status} ${adminList.body}`;
  await setParent(CHILD, OPEN_PARENT);
  SOCKET_OPEN = await childFrames();
  // The REST / MCP / CLI pairs read the hidden state: the hidden parent HAS a
  // child Account A reads.
  await setParent(CHILD, HIDDEN_PARENT);
});

afterAll(async () => {
  wiring?.detach();
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

describe('the fixture is real (not vacuous)', () => {
  it('Account A reads the child Tasks and the open parent, and not the hidden parent', async () => {
    for (const id of [CHILD, OPEN_CHILD, OPEN_PARENT]) {
      for (const who of [SESSION_A, CONNECTOR_A]) expect(`${who.label} ${id} ${(await call(who, `/tasks/${id}`)).status}`).toBe(`${who.label} ${id} 200`);
    }
    for (const who of [SESSION_A, CONNECTOR_A]) expect([403, 404]).toContain((await call(who, `/tasks/${HIDDEN_PARENT}`)).status);
  });

  it('the hidden parent exists, and an administrator lists its child Task', async () => {
    const answer = JSON.parse((await call(ROOT, `/tasks?parentId=${HIDDEN_PARENT}`)).body);
    expect(answer.tasks.map((row: any) => row.id)).toEqual([CHILD]);
    expect(answer.tasks[0].parentId).toBe(HIDDEN_PARENT);
  });
});

describe('F1: the /ws task.created / task.updated frame names no hidden parent', () => {
  it('Account A: byte-identical frames whether the parent is hidden or does not exist, parentId null in both', () => {
    for (const kind of ['task.created', 'task.updated']) {
      const key = `${kind} ${A_ID}`;
      expect(`${key}\n${SOCKET_HIDDEN.get(key)}`).toBe(`${key}\n${SOCKET_NONEXISTENT.get(key)}`);
      expect(parentOf(SOCKET_HIDDEN.get(key) as string)).toBeNull();
      expect(parentOf(SOCKET_NONEXISTENT.get(key) as string)).toBeNull();
      expect((SOCKET_HIDDEN.get(key) as string).includes(HIDDEN_PARENT)).toBe(false);
      // The frame is the whole Task, not an emptied one.
      expect(JSON.parse(SOCKET_HIDDEN.get(key) as string).task.id).toBe(CHILD);
    }
  });

  it('control: a parent Account A reads is named in A\'s frame', () => {
    for (const kind of ['task.created', 'task.updated']) expect(parentOf(SOCKET_OPEN.get(`${kind} ${A_ID}`) as string)).toBe(OPEN_PARENT);
  });

  it('control: an administrator subscriber receives the hidden parent\'s id', () => {
    for (const kind of ['task.created', 'task.updated']) expect(parentOf(SOCKET_HIDDEN.get(`${kind} ${ROOT_ID}`) as string)).toBe(HIDDEN_PARENT);
  });
});

describe('V-92 C1: an id that no longer resolves is not readable, for an administrator too, on both planes', () => {
  it('the administrator\'s REST answer and socket frame agree: the existing hidden parent named, the dangling one null', () => {
    expect(ADMIN_REST_HIDDEN.task.parentId).toBe(HIDDEN_PARENT);
    expect(ADMIN_REST_NONEXISTENT.task.id).toBe(CHILD);
    expect(ADMIN_REST_NONEXISTENT.task.parentId).toBeNull();
    for (const kind of ['task.created', 'task.updated']) {
      expect(`${kind} hidden ${parentOf(SOCKET_HIDDEN.get(`${kind} ${ROOT_ID}`) as string)}`).toBe(`${kind} hidden ${ADMIN_REST_HIDDEN.task.parentId}`);
      expect(`${kind} nonexistent ${parentOf(SOCKET_NONEXISTENT.get(`${kind} ${ROOT_ID}`) as string)}`).toBe(`${kind} nonexistent ${ADMIN_REST_NONEXISTENT.task.parentId}`);
    }
  });

  it('an administrator\'s ?parentId=<dangling id> lists no children, as for everyone', async () => {
    expect(ADMIN_LIST_NONEXISTENT).toBe('200 {"success":true,"tasks":[]}');
    const reader = await call(CONNECTOR_A, `/tasks?parentId=${NONEXISTENT}`);
    expect(`${reader.status} ${reader.body}`).toBe(ADMIN_LIST_NONEXISTENT);
  });
});

/** V-92 C2: values that are neither a full Task UUID nor "null". */
const MALFORMED = (): Array<[string, string]> => [
  ['not a uuid', 'parentId=not-a-uuid'],
  ['empty', 'parentId='],
  ['trailing space', `parentId=${HIDDEN_PARENT}%20`],
  ['leading space', `parentId=%20${HIDDEN_PARENT}`],
  ['braced', `parentId=%7B${HIDDEN_PARENT}%7D`],
  ['8-character prefix', `parentId=${HIDDEN_PARENT.slice(0, 8)}`],
  ['repeated', `parentId=${HIDDEN_PARENT}&parentId=${OPEN_PARENT}`],
  ['braced readable parent', `parentId=%7B${OPEN_PARENT}%7D`],
];

describe('V-92 C2: a malformed ?parentId= answers one 400 for every caller', () => {
  it('REST: administrator, session and connector get the same bytes, 400 INVALID_PARENT_ID, for every malformed value', async () => {
    let reference = '';
    for (const [label, query] of MALFORMED()) {
      for (const who of [ROOT, SESSION_A, CONNECTOR_A]) {
        const answer = await call(who, `/tasks?${query}`);
        const bytes = `${answer.status} ${answer.body}`;
        expect(`${label} ${who.label} ${answer.status}`).toBe(`${label} ${who.label} 400`);
        expect(JSON.parse(answer.body).code).toBe('INVALID_PARENT_ID');
        if (!reference) reference = bytes;
        expect(`${label} ${who.label}\n${bytes}`).toBe(`${label} ${who.label}\n${reference}`);
      }
    }
  });

  it('control: an upper-case full UUID and "null" are well formed', async () => {
    for (const who of [ROOT, CONNECTOR_A]) {
      expect((await call(who, `/tasks?parentId=${OPEN_PARENT.toUpperCase()}`)).status).toBe(200);
      expect((await call(who, '/tasks?parentId=null&limit=1')).status).toBe(200);
    }
  });

  it('MCP relayhall_task_list: a malformed parentId is refused INVALID_PARENT_ID, the same text for each value', async () => {
    const texts = new Set<string>();
    for (const value of ['not-a-uuid', `{${HIDDEN_PARENT}}`, `${HIDDEN_PARENT} `]) {
      const answer = await mcp(CONNECTOR_A.token as string, 'relayhall_task_list', { parentId: value });
      expect(`${value} ${answer.isError}`).toBe(`${value} true`);
      expect(answer.text).toContain('INVALID_PARENT_ID');
      texts.add(answer.text);
    }
    expect(texts.size).toBe(1);
  });
});

describe('V-92 C3: the CLI sends --parent as given, an empty value included', () => {
  it('list --parent "" is refused as REST refuses it, never a list of every Task', async () => {
    const empty = await cli(CONNECTOR_A.token as string, ['list', '--parent', '']);
    const malformed = await cli(CONNECTOR_A.token as string, ['list', '--parent', 'not-a-uuid']);
    expect(empty.code).not.toBe(0);
    expect(`${empty.stdout}${empty.stderr}`).toContain('INVALID_PARENT_ID');
    expect(`${empty.code} ${empty.stdout}${empty.stderr}`).toBe(`${malformed.code} ${malformed.stdout}${malformed.stderr}`);
    expect(`${empty.stdout}${empty.stderr}`.includes(`lpid open parent ${RUN}`)).toBe(false);
  });
});

describe('V-92 C4: the parameter is documented on every plane', () => {
  const fs = require('fs');
  const read = (relative: string): string => fs.readFileSync(path.resolve(__dirname, relative), 'utf8');

  it('OpenAPI GET /tasks names parentId and INVALID_PARENT_ID', () => {
    const { buildOpenApiSpec } = require('../openapi/spec');
    const spec: any = buildOpenApiSpec();
    const get = spec?.paths?.['/tasks']?.get;
    expect((get?.parameters ?? []).map((p: any) => p.name)).toContain('parentId');
    expect(String(get?.responses?.['400']?.description ?? '')).toContain('INVALID_PARENT_ID');
  });

  it('MCP tools/list relayhall_task_list carries parentId; docs/mcp.md and docs/cli.md name it', async () => {
    const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${CONNECTOR_A.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const tools = JSON.parse(await response.text())?.result?.tools ?? [];
    const list = tools.find((tool: any) => tool.name === 'relayhall_task_list');
    expect(Object.keys(list?.inputSchema?.properties ?? {})).toContain('parentId');
    expect(read('../../../docs/mcp.md')).toMatch(/`relayhall_task_list` takes `parentId`/);
    expect(read('../../../docs/cli.md')).toContain('[--parent]');
    const help = await cli(CONNECTOR_A.token as string, ['list', '--help']);
    expect(help.stdout).toContain('--parent');
  });
});

describe('F2: ?parentId=<hidden> answers exactly as ?parentId=<nonexistent>', () => {
  it('REST GET /tasks: byte-identical status and body, for the session and the connector', async () => {
    for (const who of [SESSION_A, CONNECTOR_A]) {
      const hidden = await call(who, `/tasks?parentId=${HIDDEN_PARENT}`);
      const missing = await call(who, `/tasks?parentId=${NONEXISTENT}`);
      expect(`${who.label}\n${hidden.status} ${hidden.body}`).toBe(`${who.label}\n${missing.status} ${missing.body}`);
      expect(`${hidden.status} ${hidden.body}`).toBe('200 {"success":true,"tasks":[]}');
      // The same, in upper case (a UUID's other spelling).
      const upper = await call(who, `/tasks?parentId=${HIDDEN_PARENT.toUpperCase()}`);
      expect(`${upper.status} ${upper.body}`).toBe(`${missing.status} ${missing.body}`);
    }
  });

  it('MCP relayhall_task_list: byte-identical, concise and detailed', async () => {
    for (const format of ['concise', 'detailed']) {
      const hidden = await mcp(CONNECTOR_A.token as string, 'relayhall_task_list', { parentId: HIDDEN_PARENT, response_format: format });
      const missing = await mcp(CONNECTOR_A.token as string, 'relayhall_task_list', { parentId: NONEXISTENT, response_format: format });
      expect(`${format}\n${hidden.isError} ${hidden.text}`).toBe(`${format}\n${missing.isError} ${missing.text}`);
      expect(hidden.isError).toBe(false);
      expect(hidden.text.includes(CHILD)).toBe(false);
    }
  });

  it('CLI relayhall list --parent: byte-identical', async () => {
    const hidden = await cli(CONNECTOR_A.token as string, ['list', '--parent', HIDDEN_PARENT]);
    const missing = await cli(CONNECTOR_A.token as string, ['list', '--parent', NONEXISTENT]);
    expect(`${hidden.code} ${hidden.stdout}${hidden.stderr}`).toBe(`${missing.code} ${missing.stdout}${missing.stderr}`);
    expect(hidden.code).toBe(0);
    expect(hidden.stdout).toContain('No tasks found.');
  });

  it('control: a parent Account A reads lists its child on every plane', async () => {
    const rest = JSON.parse((await call(CONNECTOR_A, `/tasks?parentId=${OPEN_PARENT}`)).body);
    expect(rest.tasks.map((row: any) => row.id)).toEqual([OPEN_CHILD]);
    const tool = await mcp(CONNECTOR_A.token as string, 'relayhall_task_list', { parentId: OPEN_PARENT, response_format: 'detailed' });
    expect(tool.isError).toBe(false);
    expect(tool.text).toContain(OPEN_CHILD);
    const run = await cli(CONNECTOR_A.token as string, ['list', '--parent', OPEN_PARENT]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`lpid open child ${RUN}`);
    // `null` still lists parentless Tasks (the filter's other form is untouched).
    const roots = JSON.parse((await call(CONNECTOR_A, '/tasks?parentId=null&limit=500')).body);
    expect(roots.tasks.map((row: any) => row.id)).toEqual(expect.arrayContaining([OPEN_PARENT]));
  });
});
