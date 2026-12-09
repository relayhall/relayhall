/**
 * Card bb88d00b, items 4, 6, 7 and 8: CONFIRMED BY A PAIRED TEST FIRST.
 *
 * These four were found by reading only (Report 3beca0b5). Each describe here
 * builds the pair the binding rule asks for (n visible + 0 hidden vs n visible
 * + k hidden, the hidden rows ranking FIRST, a second Account owning them) and
 * compares the answers of every plane that reaches the list byte for byte.
 * Run against the unrepaired code, a red pair is the confirmation; the repair
 * turns it green; a mutant restoring the old order turns it red again.
 *
 *   4. `GET /groups/:id/members/:principalId/access` cut the Group's owned
 *      objects to 201 before the per-row read check, and `ownedTruncated`
 *      counted the cut. The census below asks whether ANY caller the route
 *      admits (a root login session, which skips the check, or a live steward)
 *      can be refused an owned object of any ownable shape.
 *   6. `POST /projects/:id/brief {taskId}`: the structured handovers were the
 *      50 newest linked Reports, narrowed by Report read afterwards.
 *   7. `GET /projects/:id/context` (+ MCP relayhall_project_context_get, CLI
 *      `relayhall project context`): the Reports section was a 30-row window
 *      narrowed by the promotion rules afterwards.
 *   8. `GET /access-map/neighbours` on a `class:*` seed (+ MCP
 *      relayhall_access_map_neighbours): the board-wide sample took the first
 *      48 ids of each object type, admitted them afterwards, and cut the
 *      `class:authenticated` sample to 48 BEFORE dropping the objects that are
 *      not board-wide readable.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it;
 * DISPOSABLE database only. Excluded from the default jest run; runs inside
 * `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { execFile } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the page-before-hide drill measures SQL over real rows, so it never skips. '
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
  throw new Error('The page-before-hide drill refuses a non-disposable database target');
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
const { insertGroupRow } = require('./support/groupRows');
const { EXPLORER_LIST_LIMIT } = require('../services/AccessExplorerService');
const { ACCESS_MAP_PAGE_LIMIT } = require('../services/AccessMapService');
const { canReadObjectForPage } = require('../utils/objectPageScope');

jest.setTimeout(600_000);

const CLI = path.resolve(__dirname, '..', '..', '..', 'cli', 'relayhall');
const SYSTEM_ACTOR = { handle: 'page-before-hide-reads', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const TERM = `pbr${tag()}`;

interface Caller { label: string; principalId: string; headers: Record<string, string>; bearer?: string }

let server: http.Server;
let origin = '';
let ROOT = '';
let ROOT_SESSION: Caller;
let OWNER_B = '';
let OWNER_B_SESSION: Caller;
let ACCOUNT_A = '';
let SESSION_A: Caller;
let CONNECTOR_A: Caller;

async function call(who: Caller, routePath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, {
    method: init.method ?? 'GET',
    headers: { ...who.headers, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string, init: { method?: string; body?: unknown } = {}): Promise<any> =>
  JSON.parse((await call(who, routePath, init)).body);

async function account(role: string): Promise<string> {
  const handle = `pbr-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}
async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}
async function connectorCaller(label: string, accountId: string): Promise<Caller> {
  const handle = `pbr-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'page-before-hide connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({
    principalId, transport: 'any',
    scopes: ['tasks:read', 'projects:read', 'phases:read', 'reports:read', 'principals:read', 'skills:read', 'services:read', 'blueprints:read', 'personalities:read'],
  }, SYSTEM_ACTOR);
  return { label, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` }, bearer: issued.fullKey };
}
async function project(name: string, visibility: 'private' | 'shared', owner: string | null): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}
async function task(title: string, projectId: string | null, creator: string, opts: { id?: string; visibility?: string; restricted?: boolean; accountOwner?: string | null; phaseId?: string | null } = {}): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (id, title, description, status, visibility, project_id, phase_id, creator_principal_id, shepherd_principal_id,
                        restricted_access, account_owner_principal_id)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, 'page-before-hide fixture', 'todo', $3, $4, $5, $6, $6, $7, $8) RETURNING id`,
    [opts.id ?? null, title, opts.visibility ?? 'private', projectId, opts.phaseId ?? null, creator, opts.restricted ?? false, opts.accountOwner ?? null],
  )).rows[0].id);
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

async function mcp(tool: string, args: Record<string, unknown>, who: Caller = CONNECTOR_A): Promise<string> {
  const { toolByName } = require('../mcp/registry');
  try {
    return await toolByName(tool).handler(args, { authorization: who.headers.Authorization, toolName: tool });
  } catch (error: any) {
    return `error ${error?.code ?? ''} ${error?.message ?? String(error)}`;
  }
}

function cli(args: string[], who: Caller = CONNECTOR_A): Promise<string> {
  return new Promise((resolve) => {
    execFile('python3', [CLI, ...args], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: `/tmp/pbr-cli-home-${TERM}`,
        RELAYHALL_API_URL: origin, RELAYHALL_TOKEN: who.bearer as string, PYTHONIOENCODING: 'utf-8',
      },
      timeout: 60_000,
    }, (error, stdout, stderr) => {
      resolve(`exit=${error ? (error as any).code ?? 'error' : 0}\n--stdout--\n${stdout}\n--stderr--\n${stderr}`);
    });
  });
}

/** Read clocks are not answers about rows. */
const clocks = (text: string): string => text
  .replace(/"(evaluatedAt|asOf|compiledAt|generatedAt)":\s*"[^"]*"/g, '"$1":"<read time>"');

type Snapshot = Map<string, string>;
function expectPairs(before: Snapshot, after: Snapshot, prefix: string): void {
  const keys = [...before.keys()].filter((key) => key.startsWith(prefix));
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) expect(`${key}\n${after.get(key)}`).toBe(`${key}\n${before.get(key)}`);
}

beforeAll(async () => {
  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  ROOT = await account('admin');
  ROOT_SESSION = await sessionCaller('root session', ROOT);
  OWNER_B = await account('user');
  OWNER_B_SESSION = await sessionCaller('owner B session', OWNER_B);
  ACCOUNT_A = await account('user');
  SESSION_A = await sessionCaller('account A session', ACCOUNT_A);
  CONNECTOR_A = await connectorCaller('account A connector', ACCOUNT_A);
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

// ── Item 6 ──────────────────────────────────────────────────────────────
describe('item 6: POST /projects/:id/brief {taskId} admits Reports before its 50-handover window', () => {
  const WINDOW = 50;
  let PROJECT = '';
  let TASK = '';
  const VISIBLE: string[] = [];
  const HIDDEN: string[] = [];
  let BEFORE: Snapshot;
  let AFTER: Snapshot;
  const handover = (label: string) => JSON.stringify({ schema_version: 1, decisions: [`decision ${label}`], assumptions: [], alternatives_rejected: [], unresolved_questions: [] });

  const snap = async (): Promise<Snapshot> => {
    const out: Snapshot = new Map();
    for (const who of [SESSION_A, CONNECTOR_A]) {
      const answer = await call(who, `/projects/${PROJECT}/brief`, { method: 'POST', body: { taskId: TASK } });
      out.set(`item6 rest ${who.label}`, `${answer.status} ${clocks(answer.body)}`);
    }
    return out;
  };

  beforeAll(async () => {
    PROJECT = await project(`pbr-brief-${tag()}`, 'shared', ROOT);
    TASK = await task(`brief task ${TERM}`, PROJECT, ROOT);
    for (let i = 0; i < 2; i += 1) {
      VISIBLE.push(String((await pool.query(
        `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility, project_id, task_ids, handover, updated_at)
         VALUES ($1, 'visible handover', 'pbr', 'pbr', $2, 'shared', $3, ARRAY[$4::uuid], $5::jsonb, NOW() - make_interval(hours => $6::int)) RETURNING id`,
        [`visible handover ${i} ${TERM}`, ROOT, PROJECT, TASK, handover(`visible ${i}`), 10 + i])).rows[0].id));
    }
    BEFORE = await snap();
    // k = 51 hidden: PRIVATE Reports of Account B, linked to the same Task in
    // the same Project, with a handover, NEWER than every visible one.
    const hidden = await pool.query(
      `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility, project_id, task_ids, handover)
       SELECT 'hidden handover ' || g || ' ' || $1, 'hidden handover', 'pbr', 'pbr', $2, 'private', $3, ARRAY[$4::uuid], $5::jsonb
         FROM generate_series(1, $6::int) g RETURNING id`,
      [TERM, OWNER_B, PROJECT, TASK, handover('hidden'), WINDOW + 1]);
    HIDDEN.push(...hidden.rows.map((row: any) => String(row.id)));
    AFTER = await snap();
  });

  afterAll(async () => {
    await pool.query('UPDATE reports SET deleted_at = NOW() WHERE id = ANY($1::uuid[])', [[...VISIBLE, ...HIDDEN]]);
  });

  it('the fixture is real: B reads its hidden handovers (and they rank first); A reads the visible and not the hidden', async () => {
    for (const id of HIDDEN.slice(0, 3)) expect((await call(OWNER_B_SESSION, `/reports/${id}`)).status).toBe(200);
    for (const id of VISIBLE) expect((await call(SESSION_A, `/reports/${id}`)).status).toBe(200);
    for (const id of HIDDEN.slice(0, 3)) expect([403, 404]).toContain((await call(SESSION_A, `/reports/${id}`)).status);
    expect((await call(SESSION_A, `/tasks/${TASK}`)).status).toBe(200);
    const brief = AFTER.get('item6 rest account A session') as string;
    expect(brief.startsWith('200 ')).toBe(true);
    expect(BEFORE.get('item6 rest account A session')).toContain('Structured Report Handovers');
    for (const id of VISIBLE) expect(BEFORE.get('item6 rest account A session')).toContain(id);
  });

  it.each([['account A session'], ['account A connector']])('rest %s: byte-identical with 0 and with k hidden handovers', (who) => {
    expectPairs(BEFORE, AFTER, `item6 rest ${who}`);
    for (const id of HIDDEN) expect((AFTER.get(`item6 rest ${who}`) as string).includes(id)).toBe(false);
  });
});

// ── Item 7 ──────────────────────────────────────────────────────────────
describe('item 7: GET /projects/:id/context admits promoted Reports before its 30-row window', () => {
  const WINDOW = 30;
  let PROJECT = '';
  let HIDDEN_TASK = '';
  const VISIBLE: string[] = [];
  const HIDDEN: string[] = [];
  let BEFORE: Snapshot;
  let AFTER: Snapshot;

  const snap = async (): Promise<Snapshot> => {
    const out: Snapshot = new Map();
    for (const who of [SESSION_A, CONNECTOR_A]) {
      const answer = await call(who, `/projects/${PROJECT}/context`);
      out.set(`item7 rest ${who.label}`, `${answer.status} ${clocks(answer.body)}`);
      const brief = await call(who, `/projects/${PROJECT}/brief`, { method: 'POST', body: {} });
      out.set(`item7 rest ${who.label} project brief`, `${brief.status} ${clocks(brief.body)}`);
    }
    out.set('item7 mcp connector relayhall_project_context_get', clocks(await mcp('relayhall_project_context_get', { projectId: PROJECT })));
    out.set('item7 mcp connector relayhall_project_context_get detailed', clocks(await mcp('relayhall_project_context_get', { projectId: PROJECT, response_format: 'detailed' })));
    out.set('item7 mcp connector relayhall_brief_compile projectId', clocks(await mcp('relayhall_brief_compile', { projectId: PROJECT })));
    out.set('item7 cli connector project context --json', clocks(await cli(['project', 'context', PROJECT, '--json'])));
    out.set('item7 cli connector project brief', clocks(await cli(['project', 'brief', PROJECT])));
    return out;
  };

  beforeAll(async () => {
    PROJECT = await project(`pbr-context-${tag()}`, 'shared', ROOT);
    const privateProject = await project(`pbr-context-private-${tag()}`, 'private', OWNER_B);
    HIDDEN_TASK = await task(`context hidden source ${TERM}`, privateProject, OWNER_B);
    for (let i = 0; i < 2; i += 1) {
      VISIBLE.push(String((await pool.query(
        `INSERT INTO reports (title, content, summary, author, author_actor_id, author_principal_id, visibility, project_id, status, updated_at)
         VALUES ($1, 'visible context report', 'visible summary', 'pbr', 'pbr', $2, 'shared', $3, 'active', NOW() - make_interval(hours => $4::int)) RETURNING id`,
        [`visible context ${i} ${TERM}`, ROOT, PROJECT, 10 + i])).rows[0].id));
    }
    BEFORE = await snap();
    // k = 31 hidden: SHARED Reports in the same Project (narrowing 1 admits
    // them) that were AUTO-PROMOTED from a Task of Account B that A cannot
    // read (narrowing 2 hides them), pinned and newest, so they rank first.
    const hidden = await pool.query(
      `INSERT INTO reports (title, content, summary, author, author_actor_id, author_principal_id, visibility, project_id, status,
                            pinned, auto_promoted, source_task_id)
       SELECT 'hidden promoted ' || g || ' ' || $1, 'hidden promoted', 'hidden summary', 'pbr', 'pbr', $2, 'shared', $3, 'active',
              TRUE, TRUE, $4
         FROM generate_series(1, $5::int) g RETURNING id`,
      [TERM, OWNER_B, PROJECT, HIDDEN_TASK, WINDOW + 1]);
    HIDDEN.push(...hidden.rows.map((row: any) => String(row.id)));
    AFTER = await snap();
  });

  afterAll(async () => {
    await pool.query('UPDATE reports SET deleted_at = NOW() WHERE id = ANY($1::uuid[])', [[...VISIBLE, ...HIDDEN]]);
  });

  it('the fixture is real: B reads the promoted Reports; A reads the visible ones and not the promoted ones', async () => {
    for (const id of HIDDEN.slice(0, 3)) expect((await call(OWNER_B_SESSION, `/reports/${id}`)).status).toBe(200);
    for (const id of HIDDEN.slice(0, 3)) expect([403, 404]).toContain((await call(SESSION_A, `/reports/${id}`)).status);
    for (const id of VISIBLE) expect((await call(SESSION_A, `/reports/${id}`)).status).toBe(200);
    const awareness = BEFORE.get('item7 rest account A session project brief') as string;
    expect(awareness.startsWith('200 ')).toBe(true);
    for (const id of VISIBLE) expect(awareness).toContain(id);
    for (const key of ['item7 mcp connector relayhall_brief_compile projectId', 'item7 cli connector project brief']) {
      for (const id of VISIBLE) expect(`${key}: ${(BEFORE.get(key) as string).includes(id)}`).toBe(`${key}: true`);
    }
    expect((AFTER.get('item7 cli connector project context --json') as string).startsWith('exit=0')).toBe(true);
  });

  for (const plane of ['item7 rest account A session', 'item7 rest account A connector', 'item7 mcp connector', 'item7 cli connector']) {
    it(`${plane}: byte-identical with 0 and with k hidden promoted Reports`, () => {
      expectPairs(BEFORE, AFTER, plane);
      for (const [key, value] of AFTER) if (key.startsWith(plane)) for (const id of HIDDEN) expect(value.includes(id)).toBe(false);
    });
  }
});

// ── Item 8 ──────────────────────────────────────────────────────────────
describe('item 8: the Access map class seed admits before its board-wide sample', () => {
  const SAMPLE = ACCESS_MAP_PAGE_LIMIT * 2;
  const VISIBLE: string[] = [];
  const HIDDEN: string[] = [];
  const NOT_BOARD_WIDE: string[] = [];
  let BEFORE: Snapshot;
  /** After B's hidden Tasks only: every class seed must answer as BEFORE. */
  let MID: Snapshot;
  /** After A's own non-board-wide Tasks too: those are VISIBLE to A, so only
   * the `class:authenticated` sample (which must leave them out) is paired. */
  let AFTER: Snapshot;
  /** Ids that sort ahead of every random uuid on the board: hidden first. */
  const lowId = (band: string, i: number): string => `00000000-${band}-4000-8000-${crypto.randomBytes(2).toString('hex')}${String(i).padStart(8, '0')}`;

  const PATHS = ['class:authenticated', 'class:admin', 'class:root'].flatMap((node) => [
    `/access-map/neighbours?node=${node}&edges=board-wide`,
    `/access-map/neighbours?node=${node}&edges=board-wide&limit=5`,
  ]);
  /** Every page of one neighbours read, following `nextCursor`. */
  const walk = async (who: Caller, p: string): Promise<string> => {
    const pages: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 40; i += 1) {
      const answer = await call(who, cursor ? `${p}&cursor=${encodeURIComponent(cursor)}` : p);
      pages.push(`${answer.status} ${clocks(answer.body)}`);
      if (answer.status !== 200) break;
      cursor = JSON.parse(answer.body).nextCursor ?? null;
      if (!cursor) break;
    }
    return pages.join('\n');
  };
  const snap = async (): Promise<Snapshot> => {
    const out: Snapshot = new Map();
    for (const who of [SESSION_A, CONNECTOR_A]) {
      for (const p of PATHS) out.set(`item8 rest ${who.label} ${p}`, await walk(who, p));
    }
    for (const node of ['class:authenticated', 'class:admin']) {
      out.set(`item8 mcp connector ${node}`, clocks(await mcp('relayhall_access_map_neighbours', { node, edges: 'board-wide', response_format: 'detailed' })));
    }
    return out;
  };

  beforeAll(async () => {
    // Fresh low bands for this run: earlier runs' rows are archived below.
    const sharedProject = await project(`pbr-map-shared-${tag()}`, 'shared', ROOT);
    for (let i = 0; i < 3; i += 1) VISIBLE.push(await task(`map visible ${i} ${TERM}`, sharedProject, ROOT, { id: lowId('0002', i), visibility: 'shared' }));
    BEFORE = await snap();
    const privateProject = await project(`pbr-map-private-${tag()}`, 'private', OWNER_B);
    // k hidden from A: B's private Tasks with ids BELOW every visible id,
    // more than the whole sample.
    for (let i = 0; i < SAMPLE + 1; i += 1) HIDDEN.push(await task(`map hidden ${i} ${TERM}`, privateProject, OWNER_B, { id: lowId('0000', i) }));
    MID = await snap();
    // And the second cut: Tasks A CAN read that are not board-wide readable
    // (a private Task A created itself), also ahead of the visible ones.
    for (let i = 0; i < SAMPLE + 1; i += 1) NOT_BOARD_WIDE.push(await task(`map own ${i} ${TERM}`, null, ACCOUNT_A, { id: lowId('0001', i) }));
    AFTER = await snap();
  });

  afterAll(async () => {
    // Archived Tasks are never sampled: later runs start from a clean band.
    await pool.query(`UPDATE tasks SET status = 'archived' WHERE id = ANY($1::uuid[])`, [[...VISIBLE, ...HIDDEN, ...NOT_BOARD_WIDE]]);
  });

  it('the fixture is real: A reads the visible and its own Tasks, not B\'s; the visible ones are in A\'s class:authenticated sample', async () => {
    for (const id of VISIBLE) expect((await call(SESSION_A, `/tasks/${id}`)).status).toBe(200);
    for (const id of NOT_BOARD_WIDE.slice(0, 2)) expect((await call(SESSION_A, `/tasks/${id}`)).status).toBe(200);
    for (const id of HIDDEN.slice(0, 2)) expect([403, 404]).toContain((await call(SESSION_A, `/tasks/${id}`)).status);
    const auth = BEFORE.get(`item8 rest account A session ${PATHS[0]}`) as string;
    expect(auth.startsWith('200 ')).toBe(true);
    for (const id of VISIBLE) expect(auth).toContain(id);
  });

  for (const plane of ['item8 rest account A session', 'item8 rest account A connector', 'item8 mcp connector']) {
    it(`${plane}: every class seed is byte-identical with 0 and with k hidden Tasks ahead of the sample`, () => {
      expectPairs(BEFORE, MID, plane);
      for (const [key, value] of MID) if (key.startsWith(plane)) for (const id of HIDDEN) expect(value.includes(id)).toBe(false);
    });
    it(`${plane}: class:authenticated is byte-identical with k readable-but-not-board-wide Tasks ahead of it too`, () => {
      expectPairs(BEFORE, AFTER, `${plane} ${plane.includes('mcp') ? '' : '/access-map/neighbours?'}${plane.includes('mcp') ? 'class:authenticated' : 'node=class:authenticated'}`);
      for (const [key, value] of AFTER) {
        if (key.startsWith(plane) && key.includes('class:authenticated')) {
          for (const id of [...HIDDEN, ...NOT_BOARD_WIDE]) expect(value.includes(id)).toBe(false);
        }
      }
    });
  }
});

// ── Item 4 ──────────────────────────────────────────────────────────────
describe('item 4: GET /groups/:id/members/:principalId/access — can the owned-objects cut ever count a hidden row?', () => {
  let GROUP = '';
  let STEWARD: Caller;
  let STEWARD_ID = '';
  const OWNED: Array<{ type: string; id: string; shape: string }> = [];

  beforeAll(async () => {
    GROUP = await insertGroupRow(pool, { name: `pbr group ${tag()}`, description: 'page-before-hide drill', featured: false });
    STEWARD_ID = await account('user');
    await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [GROUP, STEWARD_ID, 'local']);
    await pool.query('INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, $3)', [GROUP, STEWARD_ID, 'manager']);
    STEWARD = await sessionCaller('steward session', STEWARD_ID);

    // Every ownable shape the owned list reads, written by Account B (never
    // the steward), in its most closed form: a private Project, a restricted
    // Task, a Task in a restricted Phase of a private Project B owns, a
    // private Report, a Skill, an unpublished Blueprint and a Connector tool.
    const pProject = await project(`pbr-group-private-${tag()}`, 'private', GROUP);
    OWNED.push({ type: 'project', id: pProject, shape: 'private project' });
    const bProject = await project(`pbr-group-b-${tag()}`, 'private', OWNER_B);
    const restrictedPhase = String((await pool.query(
      'INSERT INTO phases (project_id, name, restricted_access) VALUES ($1, $2, TRUE) RETURNING id', [bProject, `pbr-phase-${tag()}`])).rows[0].id);
    OWNED.push({ type: 'task', id: await task(`group restricted ${TERM}`, bProject, OWNER_B, { restricted: true, accountOwner: GROUP }), shape: 'restricted task' });
    OWNED.push({ type: 'task', id: await task(`group restricted phase ${TERM}`, bProject, OWNER_B, { phaseId: restrictedPhase, accountOwner: GROUP }), shape: 'task in a restricted phase' });
    OWNED.push({ type: 'task', id: await task(`group no project ${TERM}`, null, OWNER_B, { accountOwner: GROUP }), shape: 'task without a project' });
    OWNED.push({ type: 'report', id: String((await pool.query(
      `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility, account_owner_principal_id)
       VALUES ($1, 'group report', 'pbr', 'pbr', $2, 'private', $3) RETURNING id`, [`group report ${TERM}`, OWNER_B, GROUP])).rows[0].id), shape: 'private report' });
    const { skillManager } = require('../services/SkillManager');
    const skill = await skillManager.create({ name: `pbr-skill-${tag()}`, description: 'Group skill.', usage_instructions: 'Body.' }, OWNER_B);
    await pool.query('UPDATE skills SET owner_principal_id = $2 WHERE id = $1', [skill.id, GROUP]);
    OWNED.push({ type: 'skill', id: String(skill.id), shape: 'skill' });
    OWNED.push({ type: 'blueprint', id: String((await pool.query(
      `INSERT INTO blueprints (key, owner_principal_id, created_by_principal_id) VALUES ($1, $2, $3) RETURNING id`,
      [`pbr-bp-${tag()}`, GROUP, OWNER_B])).rows[0].id), shape: 'unpublished blueprint' });
    const toolId = crypto.randomUUID();
    const toolPrincipal = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id) VALUES ('service', $1, $1, 'active', $2) RETURNING id`,
      [`pbr-tool-${tag()}`, OWNER_B])).rows[0].id);
    await pool.query(`INSERT INTO services (id, slug, name, kind, status, principal_id) VALUES ($1, $2, $2, 'connector', 'published', $3)`,
      [toolId, `pbr-tool-${tag()}`, toolPrincipal]);
    await pool.query('INSERT INTO connector_tool_settings (service_id, owner_principal_id) VALUES ($1, $2)', [toolId, GROUP]);
    OWNED.push({ type: 'tool', id: toolId, shape: 'connector tool' });
  });

  it('a live steward reads every owned object of every ownable shape (the per-row check removes nothing)', async () => {
    // The steward's login-session actor, as actorFromRequest builds it.
    const { scopesForRole } = require('../utils/identityScopes');
    const actor = { principalId: STEWARD_ID, handle: 'pbr-steward', role: 'user', scopes: scopesForRole('user'),
      authenticated: true, authMethod: 'session', delegation: null };
    const refused: string[] = [];
    for (const row of OWNED) if (!(await canReadObjectForPage(actor, row.type, row.id))) refused.push(row.shape);
    expect(refused).toEqual([]);
  });

  it('the route lists them all, for the steward and for root, and B is not a member', async () => {
    for (const who of [STEWARD, ROOT_SESSION]) {
      const answer = (await json(who, `/groups/${GROUP}/members/${STEWARD_ID}/access`)).access;
      expect(answer.owned.map((row: any) => row.id).sort()).toEqual(OWNED.map((row) => row.id).sort());
      expect(answer.ownedTruncated).toBe(false);
    }
    expect(EXPLORER_LIST_LIMIT).toBe(200);
  });
});


// ── V-85 [2087399]: NativeReviewService.pull & Brief Handover Promotions ────
describe('V-85 [2087399]: NativeReviewService.pull admits before its 50-request window', () => {
  const { reviewDigest } = require('../utils/nativeReview');
  let VERIFIER = '';
  let VERIFIER_CALLER: Caller;
  let SERVICE_ID = '';
  const INELIGIBLE_IDS: string[] = [];
  const VALID_IDS: string[] = [];
  const CREATED_TASKS: string[] = [];
  const CREATED_REPORTS: string[] = [];

  beforeAll(async () => {
    const handle = `pbr-nr-ver-${tag()}`;
    VERIFIER = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'native review pull test', $3::jsonb) RETURNING id`,
      [handle, ACCOUNT_A, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id);
    const issued = await principalService.issueCredential({
      principalId: VERIFIER,
      transport: 'any',
      scopes: ['tasks:read', 'tasks:write', 'services:read', 'services:invoke', 'reports:read', 'reports:write', 'telemetry:write'],
    }, SYSTEM_ACTOR);
    VERIFIER_CALLER = { label: 'pull verifier', principalId: VERIFIER, headers: { Authorization: `Bearer ${issued.fullKey}` }, bearer: issued.fullKey };

    SERVICE_ID = crypto.randomUUID();
    const descriptor = { options: [], telemetry: { tier: 'presence', products: ['claude-code'] }, nativeReview: { protocolVersion: 1, sourceProduct: 'claude-code' } };
    await pool.query(
      `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version)
       VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1)`,
      [SERVICE_ID, `pbr-nr-svc-${tag()}`, VERIFIER],
    );
    await pool.query(
      `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2, $3)`,
      [SERVICE_ID, JSON.stringify(descriptor), reviewDigest(descriptor)],
    );

    const hiddenReport = String((await pool.query(
      `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility)
       VALUES ($1, 'hidden report', 'pbr', 'pbr', $2, 'private') RETURNING id`,
      [`pbr-nr-hidden-rep-${tag()}`, OWNER_B],
    )).rows[0].id);
    const visibleReport = String((await pool.query(
      `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility)
       VALUES ($1, 'visible report', 'pbr', 'pbr', $2, 'shared') RETURNING id`,
      [`pbr-nr-visible-rep-${tag()}`, ACCOUNT_A],
    )).rows[0].id);
    CREATED_REPORTS.push(hiddenReport, visibleReport);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       VALUES ('principal', $1, 'service', $2, 'invoke')`,
      [ACCOUNT_A, SERVICE_ID],
    );

    const baseTime = Date.now() - 120_000;
    // 30 stale pending requests on non-review Tasks + 26 pending requests on
    // review Tasks whose input Reports the verifier cannot read (total 56 > 50).
    for (let i = 0; i < 56; i += 1) {
      const inReview = i >= 30;
      const tId = String((await pool.query(
        `INSERT INTO tasks (title, description, status, visibility, creator_principal_id, owner_principal_id, verifier_principal_id, shepherd_principal_id)
         VALUES ($1, 'ineligible pull task', $2, 'shared', $3, $4, $5, $3) RETURNING id`,
        [`pbr-nr-bad-${i}-${tag()}`, inReview ? 'review' : 'completed', ROOT, OWNER_B, VERIFIER],
      )).rows[0].id);
      const reqId = String((await pool.query(
        `INSERT INTO task_native_reviews (task_id, service_id, descriptor_version, verifier_principal_id, requested_by_principal_id,
                                          request_key, input_digest, criteria, report_ids, review_scope, state, created_at, request_expires_at)
         VALUES ($1, $2, 1, $3, $4, $5, '0000000000000000000000000000000000000000000000000000000000000000', '[]'::jsonb, $6::uuid[], '{}'::jsonb, 'pending', $7, NOW() + interval '1 hour')
         RETURNING id`,
        [tId, SERVICE_ID, VERIFIER, ROOT, crypto.randomUUID(), [inReview ? hiddenReport : visibleReport], new Date(baseTime + i * 100)],
      )).rows[0].id);
      CREATED_TASKS.push(tId);
      INELIGIBLE_IDS.push(reqId);
    }

    // 2 valid requests sorting AFTER the 56 ineligible ones.
    for (let j = 0; j < 2; j += 1) {
      const tId = String((await pool.query(
        `INSERT INTO tasks (title, description, status, visibility, creator_principal_id, owner_principal_id, verifier_principal_id, shepherd_principal_id)
         VALUES ($1, 'eligible pull task', 'review', 'shared', $2, $3, $4, $2) RETURNING id`,
        [`pbr-nr-good-${j}-${tag()}`, ROOT, OWNER_B, VERIFIER],
      )).rows[0].id);
      const reqId = String((await pool.query(
        `INSERT INTO task_native_reviews (task_id, service_id, descriptor_version, verifier_principal_id, requested_by_principal_id,
                                          request_key, input_digest, criteria, report_ids, review_scope, state, created_at, request_expires_at)
         VALUES ($1, $2, 1, $3, $4, $5, '0000000000000000000000000000000000000000000000000000000000000000', '[]'::jsonb, $6::uuid[], '{}'::jsonb, 'pending', $7, NOW() + interval '1 hour')
         RETURNING id`,
        [tId, SERVICE_ID, VERIFIER, ROOT, crypto.randomUUID(), [visibleReport], new Date(baseTime + (60 + j) * 100)],
      )).rows[0].id);
      CREATED_TASKS.push(tId);
      VALID_IDS.push(reqId);
    }
  });

  afterAll(async () => {
    const allReviewIds = [...INELIGIBLE_IDS, ...VALID_IDS];
    if (allReviewIds.length > 0) {
      await pool.query(
        `UPDATE task_native_reviews SET state = 'cancelled', finished_at = NOW() WHERE id = ANY($1::uuid[])`,
        [allReviewIds],
      );
    }
    if (CREATED_TASKS.length > 0) {
      await pool.query(`UPDATE tasks SET status = 'archived' WHERE id = ANY($1::uuid[])`, [CREATED_TASKS]);
    }
    if (CREATED_REPORTS.length > 0) {
      await pool.query(`UPDATE reports SET deleted_at = NOW() WHERE id = ANY($1::uuid[])`, [CREATED_REPORTS]);
    }
    if (SERVICE_ID) {
      await pool.query(`UPDATE services SET status = 'retired', retired_at = NOW() WHERE id = $1`, [SERVICE_ID]);
    }
  });

  it('returns the valid requests past 56 stale/ineligible pending rows and leaks none of the 56', async () => {
    const res = await call(VERIFIER_CALLER, `/services/${SERVICE_ID}/review-requests`);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body);
    const ids = (parsed.result ?? []).map((row: any) => row.id);
    expect(ids).toEqual(VALID_IDS);
    for (const badId of INELIGIBLE_IDS) expect(res.body).not.toContain(badId);
  });
});

describe('V-85 [2087399]: POST /projects/:id/brief enforces Report promotion narrowings 2 & 3 before its 50-handover window', () => {
  let PROJECT = '';
  let T_VISIBLE = '';
  let T_HIDDEN = '';
  let T_UNASSIGNED = '';
  let T_ASSIGNED = '';
  let VIS_ORDINARY = '';
  let VIS_ASSIGNED = '';
  const HIDDEN_PROMOTED: string[] = [];
  const handover = (label: string) => JSON.stringify({
    schema_version: 1, decisions: [`decision ${label}`], assumptions: [], alternatives_rejected: [], unresolved_questions: [],
  });

  beforeAll(async () => {
    PROJECT = await project(`pbr-promo-${tag()}`, 'shared', OWNER_B);
    T_VISIBLE = await task(`promo visible ${TERM}`, PROJECT, ACCOUNT_A, { visibility: 'shared' });
    T_HIDDEN = await task(`promo hidden ${TERM}`, PROJECT, OWNER_B, { visibility: 'private', restricted: true });
    T_UNASSIGNED = await task(`promo unassigned ${TERM}`, PROJECT, OWNER_B, { visibility: 'shared' });
    T_ASSIGNED = await task(`promo assigned ${TERM}`, PROJECT, OWNER_B, { visibility: 'shared' });
    await pool.query(
      `INSERT INTO task_assignments (task_id, claimant_principal_id, shepherd_principal_id)
       VALUES ($1, $2, $3) ON CONFLICT (task_id) DO UPDATE SET claimant_principal_id = EXCLUDED.claimant_principal_id`,
      [T_ASSIGNED, ACCOUNT_A, OWNER_B],
    );

    const now = Date.now();
    // 30 auto_promoted handovers from restricted T_HIDDEN + 25 assigned-only
    // auto_promoted handovers from T_UNASSIGNED (55 total > 50 window), all
    // newer than A's readable handovers and carrying visibility='shared'.
    for (let i = 0; i < 55; i += 1) {
      const isSourceHidden = i < 30;
      const r = await pool.query(
        `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility,
                              project_id, task_ids, handover, auto_promoted, source_task_id, source_outpost_visibility_tier, updated_at)
         VALUES ($1, 'hidden promoted', 'pbr', 'pbr', $2, 'shared', $3, ARRAY[$4::uuid], $5::jsonb, TRUE, $6, $7, $8)
         RETURNING id`,
        [
          `hidden promoted ${i} ${TERM}`,
          OWNER_B,
          PROJECT,
          T_VISIBLE,
          handover(`hidden-promo-${i}`),
          isSourceHidden ? T_HIDDEN : T_UNASSIGNED,
          isSourceHidden ? null : 'assigned-only',
          new Date(now + (60 - i) * 1000),
        ],
      );
      HIDDEN_PROMOTED.push(String(r.rows[0].id));
    }

    VIS_ORDINARY = String((await pool.query(
      `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility, project_id, task_ids, handover, updated_at)
       VALUES ($1, 'ordinary visible', 'pbr', 'pbr', $2, 'shared', $3, ARRAY[$4::uuid], $5::jsonb, $6) RETURNING id`,
      [`visible ordinary ${TERM}`, ACCOUNT_A, PROJECT, T_VISIBLE, handover('visible-ordinary'), new Date(now - 60_000)],
    )).rows[0].id);

    VIS_ASSIGNED = String((await pool.query(
      `INSERT INTO reports (title, content, author, author_actor_id, author_principal_id, visibility,
                            project_id, task_ids, handover, auto_promoted, source_task_id, source_outpost_visibility_tier, updated_at)
       VALUES ($1, 'assigned visible', 'pbr', 'pbr', $2, 'shared', $3, ARRAY[$4::uuid], $5::jsonb, TRUE, $6, 'assigned-only', $7) RETURNING id`,
      [`visible assigned ${TERM}`, OWNER_B, PROJECT, T_VISIBLE, handover('visible-assigned'), T_ASSIGNED, new Date(now - 120_000)],
    )).rows[0].id);

    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
       SELECT 'principal', $1, 'report', id, 'read' FROM unnest($2::uuid[]) id`,
      [ACCOUNT_A, [...HIDDEN_PROMOTED, VIS_ASSIGNED]],
    );
  });

  afterAll(async () => {
    await pool.query('UPDATE reports SET deleted_at = NOW() WHERE id = ANY($1::uuid[])', [[...HIDDEN_PROMOTED, VIS_ORDINARY, VIS_ASSIGNED]]);
    await pool.query(`UPDATE tasks SET status = 'archived' WHERE id = ANY($1::uuid[])`, [[T_VISIBLE, T_HIDDEN, T_UNASSIGNED, T_ASSIGNED]]);
    await pool.query(`UPDATE projects SET status = 'archived' WHERE id = $1`, [PROJECT]);
  });

  it('conceals ungranted auto_promoted and unassigned assigned-only handovers without starving readable handovers', async () => {
    for (const who of [SESSION_A, CONNECTOR_A]) {
      const r = await call(who, `/projects/${PROJECT}/brief`, { method: 'POST', body: { taskId: T_VISIBLE } });
      expect(r.status).toBe(200);
      expect(r.body).toContain(VIS_ORDINARY);
      expect(r.body).toContain('decision visible-ordinary');
      if (who === SESSION_A) {
        expect(r.body).toContain(VIS_ASSIGNED);
        expect(r.body).toContain('decision visible-assigned');
      } else {
        expect(r.body).not.toContain(VIS_ASSIGNED);
      }
      expect(r.body).not.toContain('auto_promoted');
      expect(r.body).not.toContain('source_outpost_visibility_tier');
      for (const hid of HIDDEN_PROMOTED) {
        expect(r.body).not.toContain(hid);
      }
      expect(r.body).not.toContain('hidden-promo-');
    }
  });
});
