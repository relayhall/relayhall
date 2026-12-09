/**
 * Card ccd3939c: A BOARD ITEM NAMES ONLY TASKS THE CALLER MAY READ.
 *
 * `GET /tasks/board` admitted its ITEMS through the Task read predicate (card
 * 08f42f36), but every item then EMBEDDED other Tasks unnarrowed:
 *   - `dependsOn`      - the ids of every dependency Task;
 *   - `blockingTasks`  - {id, title} of every open dependency;
 *   - `dependentTasks` - {id, title} of every Task depending on it;
 *   - `parentId`       - the parent Task's id.
 * A caller holding only read scopes received hidden ids WITH their titles.
 * The same three dependency fields rode unnarrowed on the Task WRITE answers
 * (POST /tasks, PATCH /tasks/:id, both subtask PUTs).
 *
 * THE RULE: hidden means ABSENT. No id, title, count, flag, order or bound on
 * these surfaces depends on a Task the caller cannot read. `blocked` is the
 * one exception, unchanged here and awaiting its own ruling: it still reads
 * every edge, and the last describe below pins that it was left alone.
 *
 * THE PROPERTY (paired, byte-identical): Account A's callers get the SAME
 * BYTES on every plane that returns the board or the graph (REST board and
 * graph, MCP `relayhall_task_graph`, CLI `task-graph`; no MCP tool or CLI verb
 * returns the board), whether the database holds n visible Tasks or the same
 * n plus k hidden dependencies, dependents and parents of each kind. Hidden
 * Tasks: Account B's private Project, and restricted Tasks inside the shared
 * Project A reads. Every hidden Task is created EARLIER than every visible
 * one, so it sorts FIRST in every embedded list: a narrowing taken after a
 * cut, or an order that counted hidden rows, changes the visible answer.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * Writes to a DISPOSABLE database only. Excluded from the default jest run;
 * runs inside `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the board embed drill measures SQL over real rows, so it never skips. '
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
  throw new Error('The board embed drill refuses a non-disposable database target');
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
const SYSTEM_ACTOR = { handle: 'board-embed-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const RUN = tag();
/** Hidden Tasks per hidden kind. */
const K = 3;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }

let server: http.Server;
let origin = '';
let ROOT: Caller;
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let WRITER_A: Caller;
let ROOT_ID = '';
let B_ID = '';
let A_ID = '';
let SHARED = '';
const SHARED_NAME = `lbel-shared-${RUN}`;
let WRITES = '';
const WRITES_NAME = `lbel-writes-${RUN}`;
let PRIVATE = '';

// The board / graph Project.
let T_DEP = '';
const VISIBLE_DEPS: string[] = [];
let V_DEPENDENT = '';
let V_CHILD = '';
// The write-answer Project.
let T_W = '';
let W_SUBTASK = '';
let VW_DEP = '';
let VW_DEPENDENT = '';
let W_PARENT = '';
// The `blocked` exception.
let T_HB = '';

const HIDDEN_TASKS: string[] = [];
const HIDDEN_WORD = `lbel-hidden-${RUN}`;

/** Visible rows tick forward from 2026; every hidden row is older (2020). */
let clock = Date.parse('2026-01-01T00:00:00Z');
const tick = (): string => new Date(clock += 60_000).toISOString();
let early = Date.parse('2020-01-01T00:00:00Z');
const earlier = (): string => new Date(early += 60_000).toISOString();

async function call(who: Caller, routePath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = { ...who.headers };
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = `lbel-${crypto.randomUUID()}`;
  }
  const response = await fetch(`${origin}${routePath}`, {
    method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string): Promise<any> => JSON.parse((await call(who, routePath)).body);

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

/** The graph's `generatedAt` is the read instant, the one field no fixture can hold still. */
const withoutReadInstant = (text: string): string =>
  text.replace(/("generatedAt"\s*:\s*)"[^"]*"/g, '$1"<instant>"').replace(/generatedAt[ =:]+\S+/g, 'generatedAt <instant>');

async function account(role: string): Promise<string> {
  const handle = `lbel-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const handle = `lbel-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'board embed connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function project(name: string, visibility: 'private' | 'shared', owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}

async function task(title: string, projectId: string, creator: string,
  opts: { restricted?: boolean; status?: string; hidden?: boolean } = {}): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id,
                        shepherd_principal_id, restricted_access, created_at, updated_at)
     VALUES ($1, $6, $5, 'private', $2, $3, $3, $4, $7, $7) RETURNING id`,
    [title, projectId, creator, opts.restricted ?? false, opts.status ?? 'todo', `board embed fixture ${title}`,
      opts.hidden ? earlier() : tick()],
  )).rows[0].id);
}

async function depends(taskId: string, on: string): Promise<void> {
  await pool.query('INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ($1, $2)', [taskId, on]);
}

async function grant(grantee: string, type: string, id: string, verb: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, $2, $3, $4) ON CONFLICT DO NOTHING`, [grantee, type, id, verb]);
}

/** Writes a column of a Task's OWN row without its triggers: the row's own
 *  `updated_at` is not what this suite measures (fixture note, as 1528ae7b). */
async function setParent(taskId: string, parentId: string): Promise<void> {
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

type Snapshot = Map<string, string>;

const BOARD = `/tasks/board?projects=${encodeURIComponent(SHARED_NAME)}&perColumn=100`;
const BOARD_PAGE = `/tasks/board?projects=${encodeURIComponent(SHARED_NAME)}&perColumn=1&statuses=todo,completed`;
const GRAPH = `/tasks/graph?projects=${encodeURIComponent(SHARED_NAME)}`;

/** Every READ plane that returns the board or the graph, as Account A's callers. */
async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  const rest = async (who: Caller, routePath: string) => {
    const answer = await call(who, routePath);
    out.set(`rest ${who.label} ${routePath}`, withoutReadInstant(`${answer.status} ${answer.body}`));
  };
  for (const who of [SESSION_A, CONNECTOR_A]) {
    await rest(who, BOARD);
    await rest(who, BOARD_PAGE);
    await rest(who, GRAPH);
    // The point form of the same narrowing (safe by its own suite): the anchor
    // the board's embedded sets are compared with below.
    await rest(who, `/tasks/${T_DEP}/dependencies`);
  }
  const token = CONNECTOR_A.token as string;
  for (const format of ['concise', 'detailed']) {
    const args = { projects: [SHARED_NAME], response_format: format };
    const answer = await mcp(token, 'relayhall_task_graph', args);
    out.set(`mcp relayhall_task_graph ${JSON.stringify(args)}`, withoutReadInstant(`${answer.isError} ${answer.text}`));
  }
  const run = await cli(token, ['task-graph', '--project', SHARED_NAME]);
  out.set(`cli task-graph --project ${SHARED_NAME}`, withoutReadInstant(`${run.code} ${run.stdout}${run.stderr}`));
  return out;
}

/** The dependency fields a WRITE answer carries, on each plane that answers a write with the Task. */
const DEP_FIELDS = ['dependsOn', 'blockingTasks', 'dependentTasks', 'blocked', 'parentId'] as const;
const depProjection = (taskBody: any): string => JSON.stringify(Object.fromEntries(DEP_FIELDS.map((key) => [key, taskBody?.[key]])));

async function writeAnswers(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  const patched = await call(WRITER_A, `/tasks/${T_W}`, { method: 'PATCH', body: { priority: 'high', acknowledgeShepherd: true } });
  out.set('rest PATCH /tasks/:id', patched.body);
  const subtask = await call(WRITER_A, `/tasks/${T_W}/subtasks/by-id/${W_SUBTASK}`, { method: 'PUT', body: { status: 'in-progress', acknowledgeShepherd: true } });
  out.set('rest PUT /tasks/:id/subtasks/by-id/:subtaskId', subtask.body);
  const positional = await call(WRITER_A, `/tasks/${T_W}/subtasks/0`, { method: 'PUT', body: { status: 'in-progress', acknowledgeShepherd: true } });
  out.set('rest PUT /tasks/:id/subtasks/:index', positional.body);
  const createdStep = await call(WRITER_A, `/tasks/${T_W}/subtasks`, { method: 'POST', body: { text: `lbel step ${tag()}`, acknowledgeShepherd: true } });
  out.set('rest POST /tasks/:id/subtasks', createdStep.body);
  const tool = await mcp(WRITER_A.token as string, 'relayhall_task_update', { task: T_W, priority: 'normal', acknowledgeShepherd: true });
  out.set('mcp relayhall_task_update', tool.text);
  for (const [key, value] of [['rest PATCH /tasks/:id', patched], ['rest PUT /tasks/:id/subtasks/by-id/:subtaskId', subtask],
    ['rest PUT /tasks/:id/subtasks/:index', positional]] as const) {
    expect(`${key} ${value.status} ${value.body.slice(0, 300)}`).toMatch(new RegExp(`^${key.replace(/[/:]/g, '.')} 200 `));
  }
  for (const [key, value] of [['rest POST /tasks/:id/subtasks', createdStep]] as const) {
    expect(`${key} ${value.status} ${value.body.slice(0, 300)}`).toMatch(new RegExp(`^${key.replace(/[/:]/g, '.')} 201 `));
  }
  expect(`${tool.isError} ${tool.text.slice(0, 300)}`).toMatch(/^false /);
  return out;
}
/** A REST write answer is compared on its dependency fields (its own
 *  timestamps move with each write). The MCP write answer embeds no other
 *  Task at all (one summary line), so it is compared whole. */
const projectionOf = (key: string, raw: string): string => {
  if (key.startsWith('mcp ')) return raw;
  const parsedAnswer = JSON.parse(raw);
  expect(parsedAnswer.task?.id).toBe(T_W);
  return depProjection(parsedAnswer.task);
};

let BEFORE: Snapshot;
let AFTER: Snapshot;
let WRITES_BEFORE: Snapshot;
let WRITES_AFTER: Snapshot;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT_ID = await account('admin');
  ROOT = await sessionCaller('root session', ROOT_ID);
  B_ID = await account('user');
  A_ID = await account('user');
  SESSION_A = await sessionCaller('account A session', A_ID);
  // Only the read scopes these reads need (the probe's set on card ccd3939c).
  CONNECTOR_A = await connectorCaller('account A connector', A_ID,
    ['tasks:read', 'reports:read', 'blueprints:read', 'projects:read', 'phases:read']);
  // The write answers need a writer of ONE Task, and nothing more.
  WRITER_A = await connectorCaller('account A writer', A_ID, ['tasks:read', 'tasks:write']);
  for (const who of [CONNECTOR_A, WRITER_A]) {
    const brief = await mcp(who.token as string, 'relayhall_brief_compile', { session: true });
    expect(brief.isError).toBe(false);
  }

  SHARED = await project(SHARED_NAME, 'shared', B_ID);
  WRITES = await project(WRITES_NAME, 'shared', B_ID);
  PRIVATE = await project(`lbel-private-${RUN}`, 'private', B_ID);

  // ── Visible state ──────────────────────────────────────────────────
  // T_DEP depends on an open and a completed visible Task, so a VISIBLE
  // blocker keeps it blocked in both states; V_DEPENDENT depends on it.
  T_DEP = await task(`lbel dep root ${RUN}`, SHARED, ROOT_ID);
  VISIBLE_DEPS.push(await task(`lbel dep visible open ${RUN}`, SHARED, ROOT_ID));
  VISIBLE_DEPS.push(await task(`lbel dep visible done ${RUN}`, SHARED, ROOT_ID, { status: 'completed' }));
  for (const dep of VISIBLE_DEPS) await depends(T_DEP, dep);
  V_DEPENDENT = await task(`lbel dep visible dependent ${RUN}`, SHARED, ROOT_ID);
  await depends(V_DEPENDENT, T_DEP);
  V_CHILD = await task(`lbel visible child ${RUN}`, SHARED, ROOT_ID);

  // The write-answer Task: its own Project, so a write in the first snapshot
  // never moves a row the board snapshot reads.
  T_W = await task(`lbel write root ${RUN}`, WRITES, ROOT_ID);
  VW_DEP = await task(`lbel write visible dep ${RUN}`, WRITES, ROOT_ID);
  VW_DEPENDENT = await task(`lbel write visible dependent ${RUN}`, WRITES, ROOT_ID);
  await depends(T_W, VW_DEP);
  await depends(VW_DEPENDENT, T_W);
  W_SUBTASK = String((await pool.query(
    `INSERT INTO subtasks (task_id, index, title, status) VALUES ($1, 0, 'lbel write step', 'empty') RETURNING id`, [T_W],
  )).rows[0].id);
  for (const grantee of [A_ID, WRITER_A.principalId]) await grant(grantee, 'task', T_W, 'write');

  BEFORE = await snapshot();
  WRITES_BEFORE = await writeAnswers();

  // ── Hidden Tasks (k of each kind), all OLDER than every visible one ──
  for (let i = 0; i < K; i += 1) {
    const hiddenDep = await task(`${HIDDEN_WORD} dep private ${i}`, PRIVATE, B_ID, { hidden: true, status: i % 2 ? 'completed' : 'todo' });
    const hiddenRestricted = await task(`${HIDDEN_WORD} dep restricted ${i}`, SHARED, B_ID, { hidden: true, restricted: true });
    const hiddenDependent = await task(`${HIDDEN_WORD} dependent private ${i}`, PRIVATE, B_ID, { hidden: true });
    const hiddenDependentRestricted = await task(`${HIDDEN_WORD} dependent restricted ${i}`, SHARED, B_ID, { hidden: true, restricted: true });
    HIDDEN_TASKS.push(hiddenDep, hiddenRestricted, hiddenDependent, hiddenDependentRestricted);
    await depends(T_DEP, hiddenDep);
    await depends(T_DEP, hiddenRestricted);
    await depends(hiddenDependent, T_DEP);
    await depends(hiddenDependentRestricted, T_DEP);
    // A hidden Task also depends on the visible dependency, and the visible
    // dependent on a hidden one: every visible item embeds a hidden row.
    await depends(hiddenDependent, VISIBLE_DEPS[i % VISIBLE_DEPS.length]);
    await depends(V_DEPENDENT, hiddenRestricted);

    const hiddenWriteDep = await task(`${HIDDEN_WORD} write dep ${i}`, PRIVATE, B_ID, { hidden: true });
    const hiddenWriteDependent = await task(`${HIDDEN_WORD} write dependent ${i}`, WRITES, B_ID, { hidden: true, restricted: true });
    HIDDEN_TASKS.push(hiddenWriteDep, hiddenWriteDependent);
    await depends(T_W, hiddenWriteDep);
    await depends(hiddenWriteDependent, T_W);
  }
  const hiddenParent = await task(`${HIDDEN_WORD} parent`, PRIVATE, B_ID, { hidden: true });
  HIDDEN_TASKS.push(hiddenParent);
  await setParent(V_CHILD, hiddenParent);
  W_PARENT = await task(`${HIDDEN_WORD} write parent`, PRIVATE, B_ID, { hidden: true });
  HIDDEN_TASKS.push(W_PARENT);
  await setParent(T_W, W_PARENT);

  AFTER = await snapshot();
  WRITES_AFTER = await writeAnswers();

  // The `blocked` exception, outside the pairing (it is not paired by design).
  T_HB = await task(`lbel blocked only by hidden ${RUN}`, WRITES, ROOT_ID);
  await depends(T_HB, HIDDEN_TASKS[0]);
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

const bodyOf = (snap: Snapshot, key: string): any => {
  const raw = snap.get(key) as string;
  expect(`${key} => ${raw.slice(0, 4)}`).toBe(`${key} => 200 `);
  return JSON.parse(raw.slice(4));
};
const itemOf = (board: any, id: string): any => Object.values(board.columns as Record<string, any>)
  .flatMap((column: any) => column.items).find((item: any) => item.id === id);

describe('the fixture is real (not vacuous)', () => {
  it('Account A reads every visible Task and no hidden one, point by point', async () => {
    for (const id of [T_DEP, V_DEPENDENT, V_CHILD, T_W, VW_DEP, VW_DEPENDENT, ...VISIBLE_DEPS]) {
      expect(`${id} ${(await call(CONNECTOR_A, `/tasks/${id}`)).status}`).toBe(`${id} 200`);
    }
    for (const who of [CONNECTOR_A, SESSION_A, WRITER_A]) {
      for (const id of HIDDEN_TASKS) expect([403, 404]).toContain((await call(who, `/tasks/${id}`)).status);
    }
  });

  it('the hidden Tasks exist and an administrator sees every one embedded on the board', async () => {
    const board = await json(ROOT, BOARD);
    const dep = itemOf(board, T_DEP);
    expect(dep.dependsOn).toHaveLength(VISIBLE_DEPS.length + 2 * K);
    expect(dep.dependentTasks).toHaveLength(1 + 2 * K);
    expect(dep.blockingTasks.length).toBeGreaterThan(1);
    expect(itemOf(board, V_CHILD).parentId).toBe(HIDDEN_TASKS[HIDDEN_TASKS.length - 2]);
    const stored = await pool.query('SELECT parent_id::text AS parent FROM tasks WHERE id = $1', [T_W]);
    expect(stored.rows[0].parent).toBe(W_PARENT);
    // Hidden rows are older, so they sort FIRST in the embedded lists.
    expect(dep.dependentTasks[0].title.startsWith(HIDDEN_WORD)).toBe(true);
  });

  it('the answers carry the visible rows (the fields are not simply empty)', () => {
    for (const label of ['account A connector', 'account A session']) {
      const board = bodyOf(AFTER, `rest ${label} ${BOARD}`);
      const dep = itemOf(board, T_DEP);
      expect(dep.dependsOn.slice().sort()).toEqual(VISIBLE_DEPS.slice().sort());
      expect(dep.blockingTasks.map((row: any) => row.id)).toEqual([VISIBLE_DEPS[0]]);
      expect(dep.dependentTasks.map((row: any) => row.id)).toEqual([V_DEPENDENT]);
      expect(dep.blocked).toBe(true);
      expect(itemOf(board, V_DEPENDENT).dependsOn).toEqual([T_DEP]);
      expect(itemOf(board, V_CHILD).parentId).toBeNull();
      const graph = bodyOf(AFTER, `rest ${label} ${GRAPH}`);
      expect(graph.edges.filter((edge: any) => edge.kind === 'dependency').length).toBe(VISIBLE_DEPS.length + 1);
    }
    for (const [key, value] of AFTER) {
      if (key.startsWith('cli ')) expect(`${key} => ${value.slice(0, 2)}`).toBe(`${key} => 0 `);
      if (key.startsWith('mcp ')) expect(`${key} => ${value.slice(0, 6)}`).toBe(`${key} => false `);
    }
    // (V-86 i) The ORDER inside a column is created_at DESC, id DESC over the
    // visible Tasks, stated from the fixture rather than read back from a query.
    for (const label of ['account A connector', 'account A session']) {
      const board = bodyOf(AFTER, `rest ${label} ${BOARD}`);
      expect(board.columns.todo.items.map((item: any) => item.id)).toEqual([V_CHILD, V_DEPENDENT, VISIBLE_DEPS[0], T_DEP]);
      expect(board.columns.completed.items.map((item: any) => item.id)).toEqual([VISIBLE_DEPS[1]]);
    }
    // (V-86 ii) A hidden parent reads null on every REST write answer.
    for (const key of WRITES_AFTER.keys()) {
      if (key.startsWith('rest ')) expect(`${key} ${JSON.parse(WRITES_AFTER.get(key) as string).task.parentId}`).toBe(`${key} null`);
    }
    const written = JSON.parse(WRITES_AFTER.get('rest PATCH /tasks/:id') as string).task;
    expect(written.dependsOn).toEqual([VW_DEP]);
    expect(written.blockingTasks.map((row: any) => row.id)).toEqual([VW_DEP]);
    expect(written.dependentTasks.map((row: any) => row.id)).toEqual([VW_DEPENDENT]);
  });

  it('the board embeds exactly what the point predicate admits (GET /tasks/:id/dependencies)', () => {
    for (const label of ['account A connector', 'account A session']) {
      const point = bodyOf(AFTER, `rest ${label} /tasks/${T_DEP}/dependencies`);
      const dep = itemOf(bodyOf(AFTER, `rest ${label} ${BOARD}`), T_DEP);
      expect(dep.dependsOn.slice().sort()).toEqual(point.dependsOn.map((row: any) => row.id).sort());
      expect(dep.dependentTasks.map((row: any) => row.id).sort()).toEqual(point.blockedBy.map((row: any) => row.id).sort());
    }
  });
});

describe('n visible vs n visible + k hidden: byte-identical answers on every plane', () => {
  it('the same keys were read in both states', () => {
    expect([...AFTER.keys()]).toEqual([...BEFORE.keys()]);
    expect([...WRITES_AFTER.keys()]).toEqual([...WRITES_BEFORE.keys()]);
  });

  it.each([['rest '], ['mcp '], ['cli ']])('%splane (board and graph reads)', (plane) => {
    const keys = [...BEFORE.keys()].filter((key) => key.startsWith(plane));
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(`${key}\n${AFTER.get(key)}`).toBe(`${key}\n${BEFORE.get(key)}`);
  });

  it('write answers (REST PATCH, subtask create and both subtask PUTs, MCP relayhall_task_update): the dependency fields and parentId are byte-identical', () => {
    for (const key of WRITES_BEFORE.keys()) {
      expect(`${key}\n${projectionOf(key, WRITES_AFTER.get(key) as string)}`)
        .toBe(`${key}\n${projectionOf(key, WRITES_BEFORE.get(key) as string)}`);
    }
  });

  it('no answer names a hidden Task, by id or by title', () => {
    for (const snap of [AFTER, WRITES_AFTER]) {
      for (const [key, value] of snap) {
        for (const id of [...HIDDEN_TASKS, PRIVATE]) expect(`${key}: ${value.includes(id)}`).toBe(`${key}: false`);
        expect(`${key}: ${value.includes(HIDDEN_WORD)}`).toBe(`${key}: false`);
      }
    }
  });
});

describe('`blocked` is left as it was (its own ruling is pending)', () => {
  it('a Task blocked only by a hidden Task still reads blocked, and names no blocker', async () => {
    const board = await json(CONNECTOR_A, `/tasks/board?projects=${encodeURIComponent(WRITES_NAME)}&perColumn=100`);
    const item = itemOf(board, T_HB);
    expect([item.blocked, item.blockingTasks, item.dependsOn]).toEqual([true, [], []]);
    expect(JSON.stringify(board).includes(HIDDEN_WORD)).toBe(false);
  });
});
