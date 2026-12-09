/**
 * Card fc7ebe9f: PAGED LISTS ADMIT BEFORE THEY LIMIT.
 *
 * `GET /tasks` (and through it MCP `relayhall_task_list`, which ALWAYS sends a
 * limit) cut the page to `limit`/`offset` FIRST and narrowed it by
 * authorization AFTERWARDS. Hidden Tasks that matched `q` and ranked first
 * used up the window: an empty or short page told any tasks:read caller, of
 * ANY Account, that Tasks it may not read matched the search, how many, and
 * where they sorted (the V-49 oracle of the Access map search, on the Task
 * list), and the short page also hid MCP's "there may be more" hint, so an
 * agent missed Tasks it CAN read. The repair puts the shared read predicate in
 * the list query's own WHERE (`TaskManagerDB.queryReadableTasks`), before the
 * ORDER BY window, as the board already did.
 *
 * THE PROPERTY (paired, byte-identical): the caller is an Account that owns
 * nothing here (and its Connector). For every plane, the answer to the same
 * request is the SAME BYTES whether the database holds `n` visible matches and
 * no hidden ones, or the same `n` plus `k` hidden ones that a SECOND Account
 * owns, that match the query AND rank ahead of every visible one (exact
 * title, newest). Measured on:
 *   - GET /tasks over REST (login session and bearer), limit/offset pages and
 *     the status, project, phase and tag filters;
 *   - MCP `relayhall_task_list` through the real in-process ingress (bearer
 *     only: the MCP ingress refuses session cookies by design), concise and
 *     detailed, including the "there may be more" hint;
 *   - the CLI `relayhall list` as a real child process (it sends no limit, so
 *     it was never affected: a control);
 *   - GET /tasks/board and GET /reports (+ MCP `relayhall_report_search`),
 *     the two lists that were already said to admit in SQL: proved here by the
 *     same pair rather than by reading.
 * Plus the exact page-size sequences (no shortfall) and a walk that follows
 * MCP's hint and reaches every visible Task.
 *
 * NON-VACUITY: the second Account reads its hidden rows and they rank first
 * for it; the caller reads all `n` visible rows.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * It writes principals, projects, a phase, tasks, tags, reports and sessions
 * to a DISPOSABLE database. Excluded from the default jest run; runs inside
 * `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { execFile } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the list admission drill measures SQL over real rows, so it never skips. '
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
  throw new Error('The list admission drill refuses a non-disposable database target');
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

jest.setTimeout(300_000);

const CLI = path.resolve(__dirname, '..', '..', '..', 'cli', 'relayhall');
const SYSTEM_ACTOR = { handle: 'list-admission-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');

/** The search term: unique to this run, in no Project name. */
const TERM = `adm${tag()}`;
/** n visible matches; the k = 6 hidden ones outnumber them, so a window cut
 * before admission would hold hidden rows only on the first pages. */
const VISIBLE = 5;

interface Caller { label: string; principalId: string; headers: Record<string, string>; bearer?: string }

let server: http.Server;
let origin = '';
let ROOT_PRINCIPAL = '';
/** The SECOND Account: owns the hidden Project, Tasks and Reports. */
let OWNER_B = '';
let OWNER_B_SESSION: Caller;
/** The caller's Account (A) owns nothing here; its session and Connector. */
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let SHARED_PROJECT = '';
let SHARED_NAME = '';
let PRIVATE_PROJECT = '';
let PHASE = '';
const VISIBLE_IDS: string[] = [];
const HIDDEN_IDS: string[] = [];
const VISIBLE_REPORTS: string[] = [];
const HIDDEN_REPORTS: string[] = [];

async function call(who: Caller, routePath: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, { headers: { ...who.headers } });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string): Promise<any> => JSON.parse((await call(who, routePath)).body);

async function account(role: string): Promise<string> {
  const handle = `adm-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string): Promise<Caller> {
  const handle = `adm-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'list admission connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential(
    { principalId, scopes: ['tasks:read', 'projects:read', 'reports:read'], transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` }, bearer: issued.fullKey };
}

async function project(name: string, visibility: 'private' | 'shared', owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}

async function task(title: string, projectId: string, creator: string,
  opts: { restricted?: boolean; phaseId?: string | null } = {}): Promise<string> {
  const id = String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, phase_id, creator_principal_id,
                        shepherd_principal_id, restricted_access)
     VALUES ($1, $2, 'todo', 'private', $3, $4, $5, $5, $6) RETURNING id`,
    [title, `admission fixture ${title}`, projectId, opts.phaseId ?? null, creator, opts.restricted ?? false],
  )).rows[0].id);
  await pool.query('INSERT INTO task_tags (task_id, tag) VALUES ($1, $2)', [id, TERM]);
  return id;
}

async function report(title: string, visibility: 'private' | 'shared', author: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility)
     VALUES ($1, $2, 'list-admission-suite', 'list-admission-suite', $3, $4) RETURNING id`,
    [title, `admission report body ${title}`, author, visibility])).rows[0].id);
}

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

const Q = (): string => `q=${encodeURIComponent(TERM)}`;

/** Every REST request the paired comparison makes. */
function restPaths(): string[] {
  const q = Q();
  const shared = encodeURIComponent(SHARED_NAME);
  return [
    // GET /tasks: pages a cut-first window would have filled with hidden rows
    `/tasks?${q}&limit=1`,
    `/tasks?${q}&limit=2`,
    `/tasks?${q}&limit=3`,
    `/tasks?${q}&limit=1&offset=1`,
    `/tasks?${q}&limit=2&offset=2`,
    `/tasks?${q}&limit=3&offset=3`,
    `/tasks?${q}&limit=1&offset=${VISIBLE}`,
    `/tasks?${q}&limit=100`,
    `/tasks?${q}`,
    `/tasks?${q}&status=todo&limit=1`,
    `/tasks?${q}&statuses=todo,in-progress&limit=2&offset=1`,
    `/tasks?${q}&project=${shared}&limit=1`,
    `/tasks?${q}&projects=${shared}&limit=2&offset=1`,
    `/tasks?${q}&phaseId=${PHASE}&limit=1`,
    `/tasks?${q}&tag=${TERM}&limit=1`,
    `/tasks?tag=${TERM}&limit=1`,
    `/tasks?tags=${TERM}&limit=2&offset=1`,
    `/tasks?projects=${shared}&limit=1`,
    // GET /tasks/board: already in SQL; proved by the same pair (total, hasMore)
    `/tasks/board?${q}&statuses=todo&perColumn=1`,
    `/tasks/board?${q}&statuses=todo&perColumn=2&offset_todo=2`,
    `/tasks/board?${q}&statuses=todo&perColumn=2&offset_todo=4`,
    `/tasks/board?statuses=todo&projects=${shared}&perColumn=1`,
    `/tasks/board?statuses=todo&tags=${TERM}&perColumn=3`,
    // GET /reports: already in SQL; proved by the same pair (total, hasMore, cursor)
    `/reports?${q}&limit=1`,
    `/reports?${q}&limit=2&offset=2`,
    `/reports?${q}&limit=3&offset=3`,
    `/reports?${q}&limit=1&offset=${VISIBLE}`,
    `/reports?${q}&limit=50`,
  ];
}

const MCP_CALLS = (): Array<{ tool: string; args: Record<string, unknown> }> => [
  { tool: 'relayhall_task_list', args: { q: TERM, limit: 1 } },
  { tool: 'relayhall_task_list', args: { q: TERM, limit: 2, offset: 1 } },
  { tool: 'relayhall_task_list', args: { q: TERM, limit: 3, offset: 3 } },
  { tool: 'relayhall_task_list', args: { q: TERM, limit: 1, offset: VISIBLE } },
  { tool: 'relayhall_task_list', args: { q: TERM } },
  { tool: 'relayhall_task_list', args: { q: TERM, limit: 1, response_format: 'detailed' } },
  { tool: 'relayhall_task_list', args: { q: TERM, limit: 2, offset: 2, response_format: 'detailed' } },
  { tool: 'relayhall_task_list', args: { q: TERM, status: 'todo', limit: 1 } },
  { tool: 'relayhall_task_list', args: { q: TERM, project: SHARED_NAME, limit: 1 } },
  { tool: 'relayhall_task_list', args: { q: TERM, phaseId: PHASE, limit: 1, response_format: 'detailed' } },
  { tool: 'relayhall_task_list', args: { tag: TERM, limit: 1 } },
  { tool: 'relayhall_report_search', args: { q: TERM, limit: 1 } },
  { tool: 'relayhall_report_search', args: { q: TERM, limit: 2, offset: 2, response_format: 'detailed' } },
];

const CLI_ARGS = (): string[][] => [
  ['list', '--query', TERM],
  ['list', '--query', TERM, '--status', 'todo'],
  ['list', '--query', TERM, '--phase', PHASE],
  ['list', '--tag', TERM, '-v'],
];

async function mcp(tool: string, args: Record<string, unknown>, who: Caller = CONNECTOR_A): Promise<string> {
  const { toolByName } = require('../mcp/registry');
  return toolByName(tool).handler(args, { authorization: who.headers.Authorization, toolName: tool });
}

function cli(args: string[]): Promise<string> {
  // Asynchronous on purpose: the API server runs in THIS process, so a
  // synchronous spawn would block the very event loop that must answer it.
  return new Promise((resolve) => {
    execFile('python3', [CLI, ...args], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: `/tmp/adm-cli-home-${TERM}`,
        RELAYHALL_API_URL: origin,
        RELAYHALL_TOKEN: CONNECTOR_A.bearer as string,
        PYTHONIOENCODING: 'utf-8',
      },
      timeout: 60_000,
    }, (error, stdout, stderr) => {
      resolve(`exit=${error ? (error as any).code ?? 'error' : 0}\n--stdout--\n${stdout}\n--stderr--\n${stderr}`);
    });
  });
}

/** The page sizes a caller sees walking `GET /tasks` (or `/reports`) at one
 * page size until an empty page. */
async function pageSizes(who: Caller, base: string, key: string, size: number): Promise<number[]> {
  const sizes: number[] = [];
  for (let offset = 0; offset <= VISIBLE + 10; offset += size) {
    const n = (await json(who, `${base}&limit=${size}&offset=${offset}`))[key].length;
    sizes.push(n);
    if (n === 0) break;
  }
  return sizes;
}
const expectedSizes = (size: number): number[] => {
  const sizes: number[] = [];
  for (let left = VISIBLE; ; left -= size) {
    sizes.push(Math.max(0, Math.min(size, left)));
    if (left <= 0) break;
  }
  return sizes;
};

/** Follow MCP's own "call again with offset=N" hint from offset 0. */
async function walkByHint(limit: number): Promise<{ ids: string[]; calls: number }> {
  const ids: string[] = [];
  let offset = 0;
  let calls = 0;
  for (;;) {
    calls += 1;
    const text = await mcp('relayhall_task_list', { q: TERM, limit, offset });
    for (const id of [...VISIBLE_IDS, ...HIDDEN_IDS]) if (text.includes(id.slice(0, 8))) ids.push(id);
    const next = /call again with offset=(\d+)/.exec(text);
    if (!next || calls > 20) break;
    offset = Number(next[1]);
  }
  return { ids, calls };
}

type Snapshot = Map<string, string>;

async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  for (const who of [SESSION_A, CONNECTOR_A]) {
    for (const routePath of restPaths()) {
      const answer = await call(who, routePath);
      out.set(`rest ${who.label} ${routePath}`, `${answer.status} ${answer.body}`);
    }
    for (const size of [1, 2, 3]) {
      out.set(`rest ${who.label} task page sizes @${size}`, JSON.stringify(await pageSizes(who, `/tasks?${Q()}`, 'tasks', size)));
      out.set(`rest ${who.label} report page sizes @${size}`, JSON.stringify(await pageSizes(who, `/reports?${Q()}`, 'reports', size)));
    }
  }
  for (const entry of MCP_CALLS()) out.set(`mcp connector ${entry.tool} ${JSON.stringify(entry.args)}`, await mcp(entry.tool, entry.args));
  for (const limit of [1, 2, 3]) out.set(`mcp connector hint walk @${limit}`, JSON.stringify(await walkByHint(limit)));
  for (const args of CLI_ARGS()) out.set(`cli connector ${args.join(' ')}`, await cli(args));
  return out;
}

let BEFORE: Snapshot;
let AFTER: Snapshot;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT_PRINCIPAL = await account('admin');
  OWNER_B = await account('user');
  OWNER_B_SESSION = await sessionCaller('owner B session', OWNER_B);
  const accountA = await account('user');
  SESSION_A = await sessionCaller('account A session', accountA);
  CONNECTOR_A = await connectorCaller('account A connector', accountA);

  SHARED_NAME = `adm-shared-${tag()}`;
  SHARED_PROJECT = await project(SHARED_NAME, 'shared', OWNER_B);
  PRIVATE_PROJECT = await project(`adm-private-${tag()}`, 'private', OWNER_B);
  PHASE = String((await pool.query(
    'INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id', [SHARED_PROJECT, `adm-phase-${tag()}`],
  )).rows[0].id);

  // n visible matches: title CONTAINS the term (relevance rank 4), in the
  // shared Project and its Phase, readable by inheritance; n shared Reports.
  for (let i = 0; i < VISIBLE; i += 1) {
    VISIBLE_IDS.push(await task(`visible ${i} ${TERM}`, SHARED_PROJECT, ROOT_PRINCIPAL, { phaseId: PHASE }));
    VISIBLE_REPORTS.push(await report(`visible report ${i} ${TERM}`, 'shared', ROOT_PRINCIPAL));
  }

  BEFORE = await snapshot();

  // k = 6 hidden matches owned by Account B, written AFTER (newest) with the
  // EXACT title (rank 2), so they sort ahead of every visible match on every
  // ordering the routes use: three in B's private Project, three restricted
  // inside the SAME shared Project and Phase, so the project, phase and tag
  // filters see them too. And k private Reports authored by B.
  for (let i = 0; i < 3; i += 1) {
    HIDDEN_IDS.push(await task(TERM, PRIVATE_PROJECT, OWNER_B));
    HIDDEN_IDS.push(await task(TERM, SHARED_PROJECT, OWNER_B, { restricted: true, phaseId: PHASE }));
  }
  for (let i = 0; i < 6; i += 1) HIDDEN_REPORTS.push(await report(`${TERM}`, 'private', OWNER_B));

  AFTER = await snapshot();
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

describe('the fixture is real (not vacuous)', () => {
  it('Account B reads its hidden rows and they rank first for it', async () => {
    const tasks = (await json(OWNER_B_SESSION, `/tasks?${Q()}&limit=1`)).tasks.map((row: any) => row.id);
    expect(tasks).toHaveLength(1);
    expect(HIDDEN_IDS).toContain(tasks[0]);
    const reports = (await json(OWNER_B_SESSION, `/reports?${Q()}&limit=1`)).reports.map((row: any) => row.id);
    expect(reports).toHaveLength(1);
    expect(HIDDEN_REPORTS).toContain(reports[0]);
    const board = (await json(OWNER_B_SESSION, `/tasks/board?${Q()}&statuses=todo&perColumn=1`)).columns.todo;
    expect(HIDDEN_IDS).toContain(board.items[0].id);
    for (const id of HIDDEN_IDS) expect((await call(OWNER_B_SESSION, `/tasks/${id}`)).status).toBe(200);
  });

  it.each([['session'], ['connector']])('the Account A %s reads every visible row and no hidden one', async (which) => {
    const who = which === 'session' ? SESSION_A : CONNECTOR_A;
    for (const id of VISIBLE_IDS) expect(`${id} ${(await call(who, `/tasks/${id}`)).status}`).toBe(`${id} 200`);
    for (const id of HIDDEN_IDS) expect([403, 404]).toContain((await call(who, `/tasks/${id}`)).status);
    const all = (await json(who, `/tasks?${Q()}`)).tasks.map((row: any) => row.id);
    expect([...all].sort()).toEqual([...VISIBLE_IDS].sort());
    const reports = (await json(who, `/reports?${Q()}&limit=50`)).reports.map((row: any) => row.id);
    expect([...reports].sort()).toEqual([...VISIBLE_REPORTS].sort());
  });

  it('the CLI really answered', () => {
    const cliOut = AFTER.get(`cli connector ${CLI_ARGS()[0].join(' ')}`) as string;
    expect(cliOut.startsWith('exit=0')).toBe(true);
    for (let i = 0; i < VISIBLE; i += 1) expect(cliOut).toContain(`visible ${i} ${TERM}`);
  });
});

describe('n visible + 0 hidden and n visible + k hidden give byte-identical answers', () => {
  const planes = ['rest account A session', 'rest account A connector', 'mcp connector', 'cli connector'];
  for (const plane of planes) {
    it(`${plane}`, () => {
      const keys = [...BEFORE.keys()].filter((key) => key.startsWith(`${plane} `));
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(`${key}\n${AFTER.get(key)}`).toBe(`${key}\n${BEFORE.get(key)}`);
      }
    });
  }

  it('no answer names a hidden Task or Report', () => {
    for (const [key, value] of AFTER) {
      for (const id of [...HIDDEN_IDS, ...HIDDEN_REPORTS]) {
        expect(`${key}: ${value.includes(id) || value.includes(id.slice(0, 8))}`).toBe(`${key}: false`);
      }
    }
  });
});

describe('pages are full and the hints are right after the hidden rows exist', () => {
  for (const plane of ['account A session', 'account A connector']) {
    for (const size of [1, 2, 3]) {
      it(`${plane}: GET /tasks and GET /reports pages of ${size} have no shortfall`, () => {
        expect(AFTER.get(`rest ${plane} task page sizes @${size}`)).toBe(JSON.stringify(expectedSizes(size)));
        expect(AFTER.get(`rest ${plane} report page sizes @${size}`)).toBe(JSON.stringify(expectedSizes(size)));
      });
    }
  }

  it('a limit=1 page holds a visible Task and MCP says there may be more', () => {
    const text = AFTER.get(`mcp connector relayhall_task_list ${JSON.stringify({ q: TERM, limit: 1 })}`) as string;
    expect(VISIBLE_IDS.some((id) => text.includes(id.slice(0, 8)))).toBe(true);
    expect(text).toContain('There may be more');
  });

  it.each([[1], [2], [3]])('following the MCP hint at limit=%i reaches every visible Task, once', (limit) => {
    const walk = JSON.parse(AFTER.get(`mcp connector hint walk @${limit}`) as string);
    expect([...walk.ids].sort()).toEqual([...VISIBLE_IDS].sort());
  });

  it('the board total and hasMore count the admitted rows only', () => {
    const column = JSON.parse((AFTER.get(`rest account A connector /tasks/board?${Q()}&statuses=todo&perColumn=1`) as string)
      .replace(/^200 /, '')).columns.todo;
    expect(column.total).toBe(VISIBLE);
    expect(column.hasMore).toBe(true);
    expect(VISIBLE_IDS).toContain(column.items[0].id);
  });
});

describe('a tie on every sort key is broken by id, so page boundaries are stable (V-72 C2)', () => {
  /**
   * Seven Tasks that tie on EVERY sort key before the id: the same
   * created_at and updated_at, and (for the search order) the same relevance
   * rank. They are written in ASCENDING id order, so a page order that fell
   * back to the physical order would come out ascending; the routes promise
   * `id DESC`. Walking pages of 2 must give exactly the id-descending order,
   * with no duplicate and no gap across a page boundary. Removing the `id
   * DESC` tie-breaker turns these red.
   */
  const TIE_TERM = `tie${tag()}`;
  const TIE_COUNT = 7;
  let TIE_NAME = '';
  let TIE_IDS: string[] = [];

  beforeAll(async () => {
    TIE_NAME = `adm-tie-${tag()}`;
    const tieProject = await project(TIE_NAME, 'shared', OWNER_B);
    TIE_IDS = Array.from({ length: TIE_COUNT }, () => crypto.randomUUID()).sort();
    for (const [i, id] of TIE_IDS.entries()) {
      await pool.query(
        `INSERT INTO tasks (id, title, description, status, visibility, project_id, creator_principal_id,
                            shepherd_principal_id, created_at, updated_at)
         VALUES ($1, $2, 'tie fixture', 'todo', 'private', $3, $4, $4,
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        [id, `tie ${i} ${TIE_TERM}`, tieProject, ROOT_PRINCIPAL],
      );
    }
  });

  const descending = (): string[] => [...TIE_IDS].sort().reverse();

  async function walk(base: string, pick: (body: any) => any[], size = 2): Promise<string[]> {
    const ids: string[] = [];
    for (let offset = 0; offset <= TIE_COUNT; offset += size) {
      const rows = pick(await json(CONNECTOR_A, `${base}${offset}`));
      ids.push(...rows.map((row: any) => String(row.id)));
      if (rows.length < size) break;
    }
    return ids;
  }

  it('the fixture really ties (not vacuous)', async () => {
    const tied = await pool.query(
      `SELECT COUNT(DISTINCT created_at)::int AS created, COUNT(DISTINCT updated_at)::int AS updated, COUNT(*)::int AS n
         FROM tasks WHERE id = ANY($1::uuid[])`, [TIE_IDS]);
    expect(tied.rows[0]).toEqual({ created: 1, updated: 1, n: TIE_COUNT });
  });

  it('GET /tasks (default order) pages in id-descending order with no duplicate or gap', async () => {
    const ids = await walk(`/tasks?projects=${encodeURIComponent(TIE_NAME)}&limit=2&offset=`, (body) => body.tasks);
    expect(ids).toEqual(descending());
  });

  it('GET /tasks?q= (relevance order) pages in id-descending order with no duplicate or gap', async () => {
    const ids = await walk(`/tasks?q=${TIE_TERM}&limit=2&offset=`, (body) => body.tasks);
    expect(ids).toEqual(descending());
  });

  it('GET /tasks/board pages a column in id-descending order with no duplicate or gap', async () => {
    const ids = await walk(
      `/tasks/board?statuses=todo&projects=${encodeURIComponent(TIE_NAME)}&perColumn=2&offset_todo=`,
      (body) => body.columns.todo.items,
    );
    expect(ids).toEqual(descending());
  });
});
