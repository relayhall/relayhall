/**
 * Card bb88d00b, items 1-3: THE HUB AND THE FEED ADMIT BEFORE THEY PAGE.
 *
 * The binding rule (E1169 class card): no count, flag, cursor, ordering or
 * bound a list answers with may depend on rows the caller is not admitted to.
 *
 *   1. The approvals hub's verification items (`ApprovalHubService`) took the
 *      500 NEWEST active native reviews board-wide and narrowed them by Task
 *      read afterwards. Past 500 active reviews on Tasks the caller cannot
 *      read, the list came back without the caller's own items: on
 *      `GET /approvals?view=hub`, on `GET /notifications/actions` (its verify
 *      arm is fed by the hub) and on MCP `relayhall_action_items_list`.
 *   2. The hub's skill reviews took the 500 newest review versions and
 *      narrowed them by Skill WRITE afterwards. No login session that holds
 *      skills:admin lacks write on a Skill today (the administrator arm), so
 *      the cut was latent at the routes; it is proved at the service seam
 *      with a constructed viewer and a lowered window.
 *   3. `GET /events` read the next `limit` ledger rows and narrowed them
 *      afterwards: short (even empty) pages when hidden events came first,
 *      and a `nextCursor` that named a HIDDEN event's position whenever the
 *      page ended on one. The Connector notification socket sent the same
 *      cursor in its frames.
 *
 * THE PAIRS. The caller is Account A, which owns nothing here (its login
 * session and its Connector's bearer). The hidden rows belong to a SECOND
 * Account B. Item 1 uses the REAL threshold: 501 hidden active reviews, newer
 * than every visible one. Item 3 places k hidden events AFTER the visible ones
 * (byte-identical answers, cursors included) and, in a second segment, k
 * hidden events BEFORE them (the page must still hold the visible events and
 * its cursor must be a visible event's). Every answer of every plane is
 * compared byte for byte between "n visible + 0 hidden" and "n visible + k
 * hidden". The CLI is not a plane here: it reads neither the hub view, the
 * action items nor the feed.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it,
 * writes to a DISPOSABLE database, and cancels the reviews it filed and
 * retires the Skill versions it submitted when it ends. Excluded from the
 * default jest run; runs inside `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import WebSocket from 'ws';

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
const { skillManager } = require('../services/SkillManager');
const { ApprovalHubService, HUB_LIST_WINDOW } = require('../services/ApprovalHubService');
const { ConnectorNotificationService } = require('../services/ConnectorNotificationService');
const { reviewDigest } = require('../utils/nativeReview');

jest.setTimeout(300_000);

const SYSTEM_ACTOR = { handle: 'page-before-hide-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const TERM = `pbh${tag()}`;
/** n visible rows per list. */
const VISIBLE = 3;
/** Item 1: one past the hub's real window. */
const HIDDEN_REVIEWS = HUB_LIST_WINDOW + 1;
/** Item 3: hidden events per segment (more than every page size asked). */
const HIDDEN_EVENTS = 7;
/** Item 2: the lowered window at the service seam, and one more hidden. */
const SKILL_WINDOW = 3;
const HIDDEN_SKILLS = SKILL_WINDOW + 1;

interface Caller { label: string; principalId: string; headers: Record<string, string>; bearer?: string }

let server: http.Server;
let origin = '';
let socketService: any;
let ROOT = '';
let OWNER_B = '';
let OWNER_B_SESSION: Caller;
let ACCOUNT_A = '';
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
let SHARED_PROJECT = '';
let PRIVATE_PROJECT = '';
let VERIFIER = '';
/** The Tasks' own verifier column: nobody in Account A's subtree. */
let TASK_VERIFIER = '';
let SERVICE_ID = '';
const VISIBLE_TASKS: string[] = [];
const VISIBLE_REVIEWS: string[] = [];
let HIDDEN_TASK_SAMPLE: string[] = [];
const REVIEW_IDS: string[] = [];
/** Feed segment 1 (hidden AFTER visible). */
let FEED_START = '';
const FEED_VISIBLE_CURSORS: string[] = [];
const HIDDEN_EVENT_OBJECTS: string[] = [];

async function call(who: Caller, routePath: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, { headers: { ...who.headers } });
  return { status: response.status, body: await response.text() };
}
const json = async (who: Caller, routePath: string): Promise<any> => JSON.parse((await call(who, routePath)).body);

async function account(role: string): Promise<string> {
  const handle = `pbh-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string): Promise<Caller> {
  const handle = `pbh-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'page-before-hide connector', $3::jsonb) RETURNING id`,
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

/** A Task in Review whose verifier is the fixture Connector. */
async function reviewTask(title: string, projectId: string, owner: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id,
                        shepherd_principal_id, verifier_principal_id)
     VALUES ($1, 'page-before-hide fixture', 'review', 'private', $2, $3, $3, $3, $4) RETURNING id`,
    [title, projectId, owner, TASK_VERIFIER])).rows[0].id);
}

const REVIEW_COLUMNS = `task_id, service_id, descriptor_version, verifier_principal_id, requested_by_principal_id,
  request_key, input_digest, review_scope, criteria, report_ids, created_at`;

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
  return toolByName(tool).handler(args, { authorization: who.headers.Authorization, toolName: tool });
}

async function feedEvent(objectId: string, projectId: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO feed_events (name, object_type, object_id, project_id, payload)
     VALUES ('task.updated', 'task', $1, $2, '{}'::jsonb) RETURNING cursor`, [objectId, projectId])).rows[0].cursor);
}

/** Every frame the notification socket sends `who` from `cursor` for ~1.2 s. */
async function socketFrames(who: Caller, cursor: string): Promise<any[]> {
  const frames: any[] = [];
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/events/ws?cursor=${cursor}`,
    { headers: { Authorization: who.headers.Authorization } });
  ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  ws.terminate();
  return frames;
}

/** The socket's answer as a set: every event it delivered, every cursor it named. */
function socketSummary(frames: any[]): string {
  const events = frames.flatMap((frame) => (frame.events ?? []).map((event: any) => `${event.cursor}:${event.objectId}`));
  const cursors = [...new Set(frames.map((frame) => frame.nextCursor))].sort();
  return JSON.stringify({ events, cursors });
}

/** Follow `nextCursor` from `start` at one page size until it stops moving. */
async function walk(who: Caller, start: string, limit: number): Promise<string> {
  const pages: unknown[] = [];
  let cursor = start;
  for (let i = 0; i < 20; i += 1) {
    const page = await json(who, `/events?cursor=${cursor}&limit=${limit}`);
    pages.push({ events: page.events.map((event: any) => `${event.cursor}:${event.objectId}`), nextCursor: page.nextCursor });
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return JSON.stringify(pages);
}

type Snapshot = Map<string, string>;

/** `asOf` is the read's own clock, not an answer about rows: masked. */
const readClock = (text: string): string => text.replace(/"asOf":"[^"]*"/g, '"asOf":"<read time>"')
  .replace(/"waitedSeconds":\d+/g, '"waitedSeconds":"<age>"');

const HUB_PATHS = ['/approvals?view=hub&kind=native-review', '/approvals?view=hub', '/notifications/actions',
  '/notifications/actions/owner'];

async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = new Map();
  for (const who of [SESSION_A, CONNECTOR_A]) {
    for (const routePath of HUB_PATHS) {
      const answer = await call(who, routePath);
      out.set(`hub rest ${who.label} ${routePath}`, `${answer.status} ${readClock(answer.body)}`);
    }
    for (const limit of [1, 2, 3, 50]) {
      const answer = await call(who, `/events?cursor=${FEED_START}&limit=${limit}`);
      out.set(`feed rest ${who.label} limit=${limit}`, `${answer.status} ${answer.body}`);
      out.set(`feed rest ${who.label} walk @${limit}`, await walk(who, FEED_START, limit));
    }
    const tail = FEED_VISIBLE_CURSORS[FEED_VISIBLE_CURSORS.length - 1];
    const after = await call(who, `/events?cursor=${tail}`);
    out.set(`feed rest ${who.label} after the last visible`, `${after.status} ${after.body}`);
  }
  // `asOf` is the read's own clock, not an answer about rows: masked.
  const asOf = (text: string): string => text.replace(/"asOf": "[^"]*"/g, '"asOf": "<read time>"')
    .replace(/waiting [^—]+—/g, 'waiting <age> —').replace(/"waitedSeconds": \d+/g, '"waitedSeconds": <age>');
  out.set('hub mcp connector relayhall_action_items_list', asOf(await mcp('relayhall_action_items_list', {})));
  out.set('hub mcp connector relayhall_action_items_list verify',
    asOf(await mcp('relayhall_action_items_list', { kind: 'verify', response_format: 'detailed' })));
  out.set('feed socket connector', socketSummary(await socketFrames(CONNECTOR_A, FEED_START)));
  return out;
}

let BEFORE: Snapshot;
let AFTER: Snapshot;

beforeAll(async () => {
  server = http.createServer(buildApp());
  socketService = new ConnectorNotificationService(server, 20);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  ROOT = await account('admin');
  TASK_VERIFIER = await account('user');
  OWNER_B = await account('user');
  OWNER_B_SESSION = await sessionCaller('owner B session', OWNER_B);
  ACCOUNT_A = await account('user');
  SESSION_A = await sessionCaller('account A session', ACCOUNT_A);
  CONNECTOR_A = await connectorCaller('account A connector', ACCOUNT_A);

  // The verifier Connector and its native-review Service (descriptor v1).
  const verifierHandle = `pbh-verifier-${tag()}`;
  VERIFIER = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'page-before-hide verifier', $3::jsonb) RETURNING id`,
    [verifierHandle, ACCOUNT_A, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  SERVICE_ID = crypto.randomUUID();
  const descriptor = { options: [], telemetry: { tier: 'presence', products: ['claude-code'] }, nativeReview: { protocolVersion: 1, sourceProduct: 'claude-code' } };
  await pool.query(
    `INSERT INTO services (id, slug, name, kind, status, principal_id, telemetry_tier, current_descriptor_version)
     VALUES ($1, $2, $2, 'connector', 'published', $3, 'presence', 1)`, [SERVICE_ID, `pbh-verify-${tag()}`, VERIFIER]);
  await pool.query('INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2, $3)',
    [SERVICE_ID, JSON.stringify(descriptor), reviewDigest(descriptor)]);

  SHARED_PROJECT = await project(`pbh-shared-${tag()}`, 'shared', ROOT);
  PRIVATE_PROJECT = await project(`pbh-private-${tag()}`, 'private', OWNER_B);

  // n visible: Tasks in Review in the shared Project (readable by inheritance),
  // each with an active native review, OLDER than every hidden one.
  for (let i = 0; i < VISIBLE; i += 1) {
    const taskId = await reviewTask(`visible ${i} ${TERM}`, SHARED_PROJECT, ROOT);
    VISIBLE_TASKS.push(taskId);
    VISIBLE_REVIEWS.push(String((await pool.query(
      `INSERT INTO task_native_reviews (${REVIEW_COLUMNS})
       VALUES ($1, $2, 1, $3, $4, gen_random_uuid(), repeat('a', 64), '{}'::jsonb, '[]'::jsonb, '{}'::uuid[],
               NOW() - make_interval(hours => $5::int)) RETURNING id`,
      [taskId, SERVICE_ID, VERIFIER, ROOT, 10 - i])).rows[0].id));
  }
  REVIEW_IDS.push(...VISIBLE_REVIEWS);

  // Feed segment 1: n visible events, read from the ledger's current end.
  FEED_START = String((await pool.query('SELECT COALESCE(max(cursor), 0)::text AS c FROM feed_events')).rows[0].c);
  for (const taskId of VISIBLE_TASKS) FEED_VISIBLE_CURSORS.push(await feedEvent(taskId, SHARED_PROJECT));

  BEFORE = await snapshot();

  // k hidden, owned by Account B: 501 Tasks in Review in B's private Project,
  // each with an active native review NEWER than every visible one, and k
  // hidden feed events AFTER the visible ones.
  const hidden = await pool.query(
    `WITH t AS (
       INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id,
                          shepherd_principal_id, verifier_principal_id)
       SELECT 'hidden ' || g || ' ' || $1, 'page-before-hide fixture', 'review', 'private', $2, $3, $3, $3, $7::uuid
         FROM generate_series(1, $5::int) g
       RETURNING id)
     INSERT INTO task_native_reviews (${REVIEW_COLUMNS})
     SELECT t.id, $6, 1, $4, $3, gen_random_uuid(), repeat('b', 64), '{}'::jsonb, '[]'::jsonb, '{}'::uuid[], NOW()
       FROM t RETURNING id, task_id`,
    [TERM, PRIVATE_PROJECT, OWNER_B, VERIFIER, HIDDEN_REVIEWS, SERVICE_ID, TASK_VERIFIER]);
  REVIEW_IDS.push(...hidden.rows.map((row: any) => String(row.id)));
  HIDDEN_TASK_SAMPLE = hidden.rows.slice(0, HIDDEN_EVENTS).map((row: any) => String(row.task_id));
  for (const taskId of HIDDEN_TASK_SAMPLE) {
    HIDDEN_EVENT_OBJECTS.push(taskId);
    await feedEvent(taskId, PRIVATE_PROJECT);
  }

  AFTER = await snapshot();
});

afterAll(async () => {
  // Leave no active review behind for other suites on this database.
  if (REVIEW_IDS.length) {
    await pool.query(`UPDATE task_native_reviews SET state = 'cancelled', finished_at = NOW() WHERE id = ANY($1::uuid[])`, [REVIEW_IDS]);
  }
  socketService?.shutdown();
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

describe('the fixture is real (not vacuous)', () => {
  it('Account B reads its hidden reviews and they rank first for it', async () => {
    const hub = await json(OWNER_B_SESSION, '/approvals?view=hub&kind=native-review');
    const mine = hub.approvals.filter((item: any) => String(item.targetTaskTitle ?? '').includes(TERM));
    expect(mine.length).toBe(HUB_LIST_WINDOW);
    expect(String(mine[0].targetTaskTitle)).toMatch(/^hidden /);
  });

  it('Account A reads every visible Task and no hidden one', async () => {
    for (const id of VISIBLE_TASKS) expect((await call(SESSION_A, `/tasks/${id}`)).status).toBe(200);
    for (const id of HIDDEN_TASK_SAMPLE) expect([403, 404]).toContain((await call(SESSION_A, `/tasks/${id}`)).status);
  });

  it('there are more than the window of active reviews, all newer than the visible ones', async () => {
    const counts = (await pool.query(
      `SELECT count(*)::int AS n, min(created_at) AS oldest FROM task_native_reviews
        WHERE id = ANY($1::uuid[]) AND state = 'pending' AND request_expires_at > NOW()`, [REVIEW_IDS.slice(VISIBLE)])).rows[0];
    expect(counts.n).toBe(HIDDEN_REVIEWS);
    const newestVisible = (await pool.query('SELECT max(created_at) AS t FROM task_native_reviews WHERE id = ANY($1::uuid[])', [VISIBLE_REVIEWS])).rows[0].t;
    expect(new Date(counts.oldest).getTime()).toBeGreaterThan(new Date(newestVisible).getTime());
  });

  it('every plane really answered with the visible rows', () => {
    const hub = JSON.parse((AFTER.get(`hub rest account A session /approvals?view=hub&kind=native-review`) as string).replace(/^200 /, ''));
    expect(hub.approvals.map((item: any) => item.id).sort()).toEqual([...VISIBLE_REVIEWS].sort());
    const actions = JSON.parse((AFTER.get('hub rest account A session /notifications/actions') as string).replace(/^200 /, ''));
    for (const id of VISIBLE_TASKS) expect(JSON.stringify(actions.items)).toContain(id);
    const tool = AFTER.get('hub mcp connector relayhall_action_items_list verify') as string;
    for (const id of VISIBLE_TASKS) expect(tool).toContain(id);
    const feed = JSON.parse((AFTER.get('feed rest account A session limit=50') as string).replace(/^200 /, ''));
    expect(feed.events.map((event: any) => event.cursor)).toEqual(FEED_VISIBLE_CURSORS);
    const socket = JSON.parse(AFTER.get('feed socket connector') as string);
    expect(socket.events.length).toBeGreaterThanOrEqual(VISIBLE);
  });
});

describe('n visible + 0 hidden and n visible + k hidden give byte-identical answers', () => {
  const groups = ['hub rest account A session', 'hub rest account A connector', 'hub mcp connector',
    'feed rest account A session', 'feed rest account A connector', 'feed socket connector'];
  for (const group of groups) {
    it(group, () => {
      const keys = [...BEFORE.keys()].filter((key) => key.startsWith(group));
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(`${key}\n${AFTER.get(key)}`).toBe(`${key}\n${BEFORE.get(key)}`);
    });
  }

  it('no answer names a hidden Task or a hidden event cursor', async () => {
    const hiddenCursors = (await pool.query(
      `SELECT cursor::text AS c FROM feed_events WHERE object_id = ANY($1::uuid[])`, [HIDDEN_EVENT_OBJECTS])).rows.map((row: any) => row.c);
    expect(hiddenCursors.length).toBe(HIDDEN_EVENTS);
    for (const [key, value] of AFTER) {
      for (const id of HIDDEN_TASK_SAMPLE) expect(`${key}: ${value.includes(id)}`).toBe(`${key}: false`);
      for (const cursor of hiddenCursors) expect(`${key}: ${value.includes(`"${cursor}"`)}`).toBe(`${key}: false`);
    }
  });
});

describe('item 3: hidden events BEFORE the visible ones do not shorten a page or move its cursor', () => {
  let START = '';
  const VISIBLE_AFTER: string[] = [];

  beforeAll(async () => {
    START = String((await pool.query('SELECT COALESCE(max(cursor), 0)::text AS c FROM feed_events')).rows[0].c);
    for (const taskId of HIDDEN_TASK_SAMPLE) await feedEvent(taskId, PRIVATE_PROJECT);
    for (const taskId of VISIBLE_TASKS) VISIBLE_AFTER.push(await feedEvent(taskId, SHARED_PROJECT));
  });

  for (const who of ['session', 'connector']) {
    it.each([[1], [2], [3]])(`${who}: a page of %i holds the first visible events and ends on a visible cursor`, async (limit) => {
      const caller = who === 'session' ? SESSION_A : CONNECTOR_A;
      const page = await json(caller, `/events?cursor=${START}&limit=${limit}`);
      const want = VISIBLE_AFTER.slice(0, limit);
      expect(page.events.map((event: any) => event.cursor)).toEqual(want);
      expect(page.nextCursor).toBe(want[want.length - 1]);
    });

    it(`${who}: walking at a page of 1 reaches every visible event once, then stays put`, async () => {
      const caller = who === 'session' ? SESSION_A : CONNECTOR_A;
      const pages = JSON.parse(await walk(caller, START, 1));
      expect(pages.flatMap((page: any) => page.events)).toEqual(VISIBLE_AFTER.map((cursor, i) => `${cursor}:${VISIBLE_TASKS[i]}`));
      expect(pages[pages.length - 1]).toEqual({ events: [], nextCursor: VISIBLE_AFTER[VISIBLE_AFTER.length - 1] });
    });
  }
});

describe('item 2: the hub skill reviews admit (Skill write) before the window', () => {
  const VISIBLE_VERSIONS: string[] = [];
  const HIDDEN_VERSIONS: string[] = [];
  let AUTHOR = '';
  let VIEWER = '';

  /** A Skill whose version 1 its author submitted for review. */
  async function skillInReview(label: string): Promise<{ skillId: string; versionId: string }> {
    const skill = await skillManager.create({ name: `pbh-${label}-${tag()}`, description: 'Page-before-hide skill.', usage_instructions: 'Body.' }, AUTHOR);
    const revision = String((await pool.query('SELECT revision FROM skills WHERE id = $1', [skill.id])).rows[0].revision);
    const version = await skillManager.transition(skill.id, '1', 'review', AUTHOR, undefined, revision);
    return { skillId: String(skill.id), versionId: String(version.id) };
  }

  /** A human holding skills:admin WITHOUT the administrator arm: the only
   * standing under which the write filter removes a row. No login session has
   * it today, so this is the service seam, not a route. */
  const viewer = () => {
    const scopes = ['skills:read', 'skills:write', 'skills:admin'];
    return {
      principalId: VIEWER, isRoot: false, administratorOk: false, principalKind: 'human', scopes,
      actor: { principalId: VIEWER, handle: 'pbh-skill-viewer', role: 'user', scopes, authenticated: true, authMethod: 'session' },
      authMethod: 'session', sessionId: null, handle: 'pbh-skill-viewer',
    };
  };
  const list = async (): Promise<string> => JSON.stringify(
    (await new ApprovalHubService(SKILL_WINDOW).list(viewer(), { status: 'pending', kind: 'skill-publish' }))
      .filter((item: any) => [...VISIBLE_VERSIONS, ...HIDDEN_VERSIONS].includes(item.id)));

  let SKILL_BEFORE = '';
  let SKILL_AFTER = '';

  beforeAll(async () => {
    AUTHOR = await account('user');
    VIEWER = await account('user');
    for (let i = 0; i < 2; i += 1) {
      const { skillId, versionId } = await skillInReview(`visible-${i}`);
      VISIBLE_VERSIONS.push(versionId);
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'skill', $2, 'write')`,
        [VIEWER, skillId]);
    }
    SKILL_BEFORE = await list();
    for (let i = 0; i < HIDDEN_SKILLS; i += 1) HIDDEN_VERSIONS.push((await skillInReview(`hidden-${i}`)).versionId);
    SKILL_AFTER = await list();
  });

  afterAll(async () => {
    for (const versionId of [...VISIBLE_VERSIONS, ...HIDDEN_VERSIONS]) {
      await pool.query(
        `INSERT INTO skill_version_events (skill_version_id, status, actor_principal_id, note) VALUES ($1, 'retired', $2, 'page-before-hide cleanup')`,
        [versionId, AUTHOR]).catch(() => undefined);
    }
  });

  it('the fixture is real: the hidden versions are newer, more than the window, and not writable by the viewer', async () => {
    expect(HIDDEN_VERSIONS.length).toBeGreaterThan(SKILL_WINDOW);
    const rows = (await pool.query('SELECT id::text AS id, skill_id::text AS skill_id FROM skill_versions WHERE id = ANY($1::uuid[])', [HIDDEN_VERSIONS])).rows;
    const { authorizationRepository } = require('../services/AuthorizationRepository');
    const writable = await authorizationRepository.authorizedIds(viewer().actor, 'skill', rows.map((row: any) => row.skill_id), 'write');
    expect(writable.size).toBe(0);
    expect(JSON.parse(SKILL_AFTER).map((item: any) => item.id).sort()).toEqual([...VISIBLE_VERSIONS].sort());
  });

  it('the list is byte-identical with 0 and with k hidden review versions', () => {
    expect(SKILL_AFTER).toBe(SKILL_BEFORE);
  });
});
