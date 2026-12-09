/**
 * Card 9e40f835: GET /personalities/:id ADMITS ITS LINKED ROWS.
 *
 * The detail read returned `linkedTasks` (id, title, status, priority, Project
 * name) for EVERY Task naming the Personality, with no Task read check, and
 * `linkedSessions` for every agent session that used it, with no telemetry
 * standing: any caller holding personalities:read, of any Account, read the
 * titles of Tasks it may not read and the sessions of other Accounts.
 *
 * The repair: `linkedTasks` is read through `TaskManagerDB.queryReadableTasks`
 * (the Task list's admission, card fc7ebe9f), so the shared Task read
 * predicate is in the WHERE before the LIMIT, behind the `tasks:read` ceiling;
 * `linkedSessions` is read under `services:read` (the read scope every
 * telemetry surface rides) and narrowed to the caller's Account subtree by
 * `TelemetryReadScope`, in the WHERE before the LIMIT.
 *
 * THE PROPERTY (paired, byte-identical): callers of Account A (which owns
 * nothing here) get the SAME BYTES from GET /personalities/:id (by id and by
 * slug) whether the database holds only the rows they may see, or those plus
 * MORE hidden linked Tasks and sessions than the 50-row window, newer than
 * every visible one (so a window cut before admission would hold hidden rows
 * only). Hidden Tasks: Account B's private Project, and restricted Tasks in a
 * shared Project. Hidden sessions: Account B's, and ones with no principal.
 * Callers: A's login session, A's Connector (personalities:read + tasks:read +
 * services:read) and A's second Connector holding personalities:read ONLY.
 *
 * MCP and the CLI: no MCP tool and no CLI verb returns these fields (MCP's
 * personality resolution reads `personality.id` only), so REST is the plane.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * Writes principals, projects, tasks, sessions and a Personality to a
 * DISPOSABLE database. Excluded from the default jest run; runs inside
 * `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the linked-row admission drill measures SQL over real rows, so it never skips. '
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
  throw new Error('The linked-row admission drill refuses a non-disposable database target');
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
const { personalityService } = require('../services/PersonalityService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');

jest.setTimeout(300_000);

const SYSTEM_ACTOR = { handle: 'personality-links-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');

/** Visible rows per list; the hidden ones outnumber the 50-row window. */
const VISIBLE = 3;
const HIDDEN = 30; // per hidden kind; two kinds each => 60 > 50

interface Caller { label: string; principalId: string; headers: Record<string, string> }

let server: http.Server;
let origin = '';
let PERSONALITY_ID = '';
let PERSONALITY_SLUG = '';
let OWNER_B = '';
let OWNER_B_SESSION: Caller;
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let PONLY_A: Caller;
let SHARED_PROJECT = '';
let PRIVATE_PROJECT = '';
const VISIBLE_TASKS: string[] = [];
const HIDDEN_TASKS: string[] = [];
const VISIBLE_SESSIONS: string[] = [];
const HIDDEN_SESSIONS: string[] = [];
let clock = Date.parse('2026-01-01T00:00:00Z');
const tick = (): string => new Date(clock += 60_000).toISOString();

async function call(who: Caller, routePath: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, { headers: { ...who.headers } });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string): Promise<any> => JSON.parse((await call(who, routePath)).body);

async function account(role: string): Promise<string> {
  const handle = `pl-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const handle = `pl-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'personality links connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function project(name: string, visibility: 'private' | 'shared', owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [name, visibility, owner])).rows[0].id);
}

async function task(title: string, projectId: string, creator: string, restricted = false): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id,
                        shepherd_principal_id, restricted_access, personality_id, created_at)
     VALUES ($1, $7, 'todo', 'private', $2, $3, $3, $4, $5, $6) RETURNING id`,
    [title, projectId, creator, restricted, PERSONALITY_ID, tick(), `linked-row fixture ${title}`],
  )).rows[0].id);
}

async function agentSession(principalId: string | null): Promise<string> {
  const key = `pl-session-${tag()}`;
  await pool.query(
    `INSERT INTO sessions (session_key, session_id, kind, label, model, personality_id, principal_id, started_at)
     VALUES ($1, $2, 'main', $1, 'probe-model', $3, $4, $5)`,
    [key, crypto.randomUUID(), PERSONALITY_ID, principalId, tick()]);
  return key;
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

type Snapshot = Map<string, string>;
const callers = (): Caller[] => [SESSION_A, CONNECTOR_A, PONLY_A];
const paths = (): string[] => [`/personalities/${PERSONALITY_ID}`, `/personalities/${PERSONALITY_SLUG}`];

async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  for (const who of callers()) {
    for (const routePath of paths()) {
      const answer = await call(who, routePath);
      out.set(`${who.label} ${routePath}`, `${answer.status} ${answer.body}`);
    }
  }
  return out;
}

let BEFORE: Snapshot;
let AFTER: Snapshot;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  const ownerRoot = await account('admin');
  OWNER_B = await account('user');
  OWNER_B_SESSION = await sessionCaller('owner B session', OWNER_B);
  const accountA = await account('user');
  SESSION_A = await sessionCaller('account A session', accountA);
  CONNECTOR_A = await connectorCaller('account A connector', accountA,
    ['personalities:read', 'tasks:read', 'services:read']);
  PONLY_A = await connectorCaller('account A personalities-only connector', accountA, ['personalities:read']);

  PERSONALITY_SLUG = `pl-${tag()}`;
  PERSONALITY_ID = String((await personalityService.create({ slug: PERSONALITY_SLUG, name: 'Linked rows probe' })).id);
  SHARED_PROJECT = await project(`pl-shared-${tag()}`, 'shared', OWNER_B);
  PRIVATE_PROJECT = await project(`pl-private-${tag()}`, 'private', OWNER_B);

  // Visible: Tasks in B's SHARED Project (readable by inheritance) and
  // sessions run by A's own Connector. Written FIRST, so they are the oldest.
  for (let i = 0; i < VISIBLE; i += 1) {
    VISIBLE_TASKS.push(await task(`pl visible ${i}`, SHARED_PROJECT, ownerRoot));
    VISIBLE_SESSIONS.push(await agentSession(CONNECTOR_A.principalId));
  }

  BEFORE = await snapshot();

  // Hidden, NEWER than every visible row, more than the 50-row window:
  // B's private Project, restricted Tasks inside the shared Project; B's
  // sessions and sessions with no principal at all.
  for (let i = 0; i < HIDDEN; i += 1) {
    HIDDEN_TASKS.push(await task(`pl hidden private ${i}`, PRIVATE_PROJECT, OWNER_B));
    HIDDEN_TASKS.push(await task(`pl hidden restricted ${i}`, SHARED_PROJECT, OWNER_B, true));
    HIDDEN_SESSIONS.push(await agentSession(OWNER_B));
    HIDDEN_SESSIONS.push(await agentSession(null));
  }

  AFTER = await snapshot();
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

describe('the fixture is real (not vacuous)', () => {
  it('Account B reads its hidden Tasks, and they fill the 50-row window for it', async () => {
    for (const id of HIDDEN_TASKS.slice(0, 4)) expect((await call(OWNER_B_SESSION, `/tasks/${id}`)).status).toBe(200);
    const linked = (await json(OWNER_B_SESSION, `/personalities/${PERSONALITY_ID}`)).linkedTasks.map((row: any) => row.id);
    expect(linked).toHaveLength(50);
    expect(linked.every((id: string) => HIDDEN_TASKS.includes(id))).toBe(true);
  });

  it('the hidden sessions exist and are newer than every visible one', async () => {
    const rows = (await pool.query(
      'SELECT session_key FROM sessions WHERE personality_id = $1 ORDER BY started_at DESC LIMIT 50', [PERSONALITY_ID])).rows;
    expect(rows.every((row: any) => HIDDEN_SESSIONS.includes(row.session_key))).toBe(true);
  });

  it('Account A reads every visible Task and no hidden one, point by point', async () => {
    for (const id of VISIBLE_TASKS) expect(`${id} ${(await call(CONNECTOR_A, `/tasks/${id}`)).status}`).toBe(`${id} 200`);
    for (const id of HIDDEN_TASKS.slice(0, 4)) expect([403, 404]).toContain((await call(CONNECTOR_A, `/tasks/${id}`)).status);
  });

  it('the full-standing Connector reads exactly the visible linked rows, newest first', () => {
    const body = JSON.parse((AFTER.get(`account A connector /personalities/${PERSONALITY_ID}`) as string).replace(/^200 /, ''));
    expect(body.linkedTasks.map((row: any) => row.id)).toEqual([...VISIBLE_TASKS].reverse());
    expect(body.linkedSessions.map((row: any) => row.session_key)).toEqual([...VISIBLE_SESSIONS].reverse());
    expect(Object.keys(body.linkedTasks[0]).sort())
      .toEqual(['completed_at', 'created_at', 'id', 'priority', 'project', 'status', 'title']);
  });

  it('a personalities:read-only caller reads the Personality but no linked Task or session', () => {
    for (const routePath of paths()) {
      const body = JSON.parse((AFTER.get(`account A personalities-only connector ${routePath}`) as string).replace(/^200 /, ''));
      expect(body.personality.id).toBe(PERSONALITY_ID);
      expect(body.linkedTasks).toEqual([]);
      expect(body.linkedSessions).toEqual([]);
    }
  });
});

describe('only visible rows vs visible + hidden rows give byte-identical answers', () => {
  it.each([['account A session'], ['account A connector'], ['account A personalities-only connector']])('%s', (label) => {
    const keys = [...BEFORE.keys()].filter((key) => key.startsWith(`${label} /`));
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(AFTER.get(key)!.startsWith('200 ')).toBe(true);
      expect(`${key}\n${AFTER.get(key)}`).toBe(`${key}\n${BEFORE.get(key)}`);
    }
  });

  it('no answer names a hidden Task or session', () => {
    for (const [key, value] of AFTER) {
      for (const id of [...HIDDEN_TASKS, ...HIDDEN_SESSIONS]) {
        expect(`${key}: ${value.includes(id)}`).toBe(`${key}: false`);
      }
      expect(`${key}: ${value.includes('pl hidden')}`).toBe(`${key}: false`);
    }
  });
});

describe('V-75 leftover: archived Tasks, subtasks and child Tasks follow the same read admission', () => {
  it('admits visible archived/child Tasks, hides unreadable archived/child Tasks and subtask rows, and stays byte-identical on overflow', async () => {
    const pSlug = `pl-v75-${tag()}`;
    const pId = String((await personalityService.create({ slug: pSlug, name: 'V75 archive and subtask probe' })).id);
    const localPaths = [`/personalities/${pId}`, `/personalities/${pSlug}`];

    const snap = async () => {
      const m = new Map<string, string>();
      for (const who of callers()) {
        for (const rp of localPaths) {
          const ans = await call(who, rp);
          m.set(`${who.label} ${rp}`, `${ans.status} ${ans.body}`);
        }
      }
      return m;
    };

    const insertTaskWithStatus = async (
      title: string,
      projectId: string,
      creator: string,
      status: string,
      opts: { restricted?: boolean; parentId?: string | null } = {},
    ) => String((await pool.query(
      `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id,
                          shepherd_principal_id, restricted_access, personality_id, parent_id, created_at)
       VALUES ($1, $8, $2, 'private', $3, $4, $4, $5, $6, $7, $9) RETURNING id`,
      [title, status, projectId, creator, opts.restricted ?? false, pId, opts.parentId ?? null, `v75 ${title}`, tick()],
    )).rows[0].id);

    const addSubtask = async (taskId: string, idx: number, title: string) => {
      await pool.query(
        `INSERT INTO subtasks (task_id, index, title, status) VALUES ($1, $2, $3, 'empty')`,
        [taskId, idx, title],
      );
    };

    const ownerRoot = String((await pool.query(
      `SELECT id FROM principals WHERE kind = 'human' AND role = 'admin' LIMIT 1`,
    )).rows[0].id);

    const visActive = await insertTaskWithStatus('v75 visible todo', SHARED_PROJECT, ownerRoot, 'todo');
    const visArchived = await insertTaskWithStatus('v75 visible archived', SHARED_PROJECT, ownerRoot, 'archived');
    const visChild = await insertTaskWithStatus('v75 visible child', SHARED_PROJECT, ownerRoot, 'todo', { parentId: visActive });
    await addSubtask(visActive, 0, 'v75 visible subtask step');

    const before = await snap();

    // Hidden rows (more than the 50-row window, newer than visible rows):
    // hidden archived Tasks in PRIVATE_PROJECT & restricted in SHARED_PROJECT, hidden child Tasks, plus subtasks on hidden Tasks.
    const hidArchivedIds: string[] = [];
    const hidChildIds: string[] = [];
    for (let i = 0; i < HIDDEN; i += 1) {
      const hidArch = await insertTaskWithStatus(`pl hidden archived ${i}`, PRIVATE_PROJECT, OWNER_B, 'archived');
      const hidRestrArch = await insertTaskWithStatus(`pl hidden restricted archived ${i}`, SHARED_PROJECT, OWNER_B, 'archived', { restricted: true });
      const hidChild = await insertTaskWithStatus(`pl hidden child ${i}`, SHARED_PROJECT, OWNER_B, 'todo', { restricted: true, parentId: visActive });
      await addSubtask(hidArch, 0, `pl hidden subtask a ${i}`);
      await addSubtask(hidChild, 0, `pl hidden subtask c ${i}`);
      hidArchivedIds.push(hidArch, hidRestrArch);
      hidChildIds.push(hidChild);
    }

    const after = await snap();

    // Paired byte-identical answers for all Account A callers across id and slug paths
    for (const [key, beforeVal] of before) {
      expect(beforeVal.startsWith('200 ')).toBe(true);
      expect(`${key}
${after.get(key)}`).toBe(`${key}
${beforeVal}`);
    }

    // Visible archived + child Tasks ARE included (includeArchived: true on linkedTasks)
    const connAfter = JSON.parse(after.get(`account A connector /personalities/${pId}`)!.replace(/^200 /, ''));
    expect(connAfter.linkedTasks.map((row: any) => row.id)).toEqual([visChild, visArchived, visActive]);
    expect(connAfter.linkedTasks.find((row: any) => row.id === visArchived)?.status).toBe('archived');

    // Positive control: Owner B reads its hidden archived/child rows filling the 50-row window
    const ownerBLinked = (await json(OWNER_B_SESSION, `/personalities/${pId}`)).linkedTasks.map((row: any) => row.id);
    expect(ownerBLinked).toHaveLength(50);
    const allHidden = new Set([...hidArchivedIds, ...hidChildIds]);
    expect(ownerBLinked.every((id: string) => allHidden.has(id))).toBe(true);

    // No Account A response names any hidden archived Task, child Task, or subtask title
    for (const [key, value] of after) {
      for (const hid of [...hidArchivedIds, ...hidChildIds]) {
        expect(`${key}: ${value.includes(hid)}`).toBe(`${key}: false`);
      }
      expect(`${key}: ${value.includes('pl hidden')}`).toBe(`${key}: false`);
    }
  });
});
