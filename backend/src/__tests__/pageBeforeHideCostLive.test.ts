/**
 * Card bb88d00b, round 2 (Verifier V-79, B1 and B2): THE PAGE-BEFORE-HIDE
 * REPAIRS STAY BOUNDED WHEN THE HIDDEN ROWS ARE MANY, and the feed's SQL read
 * rule admits exactly what its row-by-row rule admits.
 *
 * Costs are COUNTED, never timed: statements issued and rows the server
 * received from PostgreSQL, through a counting wrapper on the shared pool.
 *
 *   B1. `GET /events` with 20,000 hidden events ahead of the caller's cursor:
 *       ONE feed statement per request at every page size, zero rows read
 *       from the hidden stretch, the caller's own cursor back, and a visible
 *       event behind the stretch returned in that same one statement.
 *   B2. `GET /access-map/neighbours?node=class:authenticated` for a viewer
 *       who reads 3,000 private Tasks of its own, none board-wide: the same
 *       statement count as with none of them.
 *   Knowledge selection with 5,000 sources the caller is not covered for: at
 *       most KNOWLEDGE_CANDIDATE_SCAN_MAX / KNOWLEDGE_CANDIDATE_READ_BATCH
 *       candidate statements, each of the fixed batch size.
 *   PARITY: over a matrix of every arm of the feed rule (live read, owner,
 *       Group owner, Project-inherited Phase, exact and wildcard grants,
 *       globally visible, service owner, approval self scope, blanket), the
 *       SQL page and the row-by-row rule admit the same cursors for a user
 *       session, the same user as a bearer, a Group member and an
 *       administrator session.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it;
 * DISPOSABLE database only. Excluded from the default jest run; runs inside
 * `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the page-before-hide cost drill measures SQL over real rows, so it never skips. '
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
  throw new Error('The page-before-hide cost drill refuses a non-disposable database target');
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
const { sharedAuthorizationMiddleware, actorFromRequest } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { insertGroupRow } = require('./support/groupRows');
const { FeedEventService } = require('../services/FeedEventService');
const { scopesForRole } = require('../utils/identityScopes');
const { KNOWLEDGE_CANDIDATE_READ_BATCH, KNOWLEDGE_CANDIDATE_SCAN_MAX } = require('../services/KnowledgeCandidateAdmission');
const { accessMapService } = require('../services/AccessMapService');

jest.setTimeout(900_000);

const tag = (): string => crypto.randomBytes(5).toString('hex');
const RUN = tag();
/**
 * 20,000, not more: the feed ledger is append-only and this drill shares its
 * database with the suites that follow it in the same full-tier job (the
 * Timeline reads the same ledger under a statement budget). The property is
 * a COUNT (one statement, no hidden row read), which 20,000 proves as well as
 * 100,000: the round-1 shape needs 20,000 statements at limit=1.
 */
const HIDDEN_EVENTS = 20_000;
const OWN_PRIVATE_TASKS = 3_000;
const HIDDEN_SOURCES = 5_000;
/** Statements the session middleware may add or drop between two identical requests. */
const SESSION_NOISE = 6;

interface Caller { label: string; principalId: string; headers: Record<string, string> }

let server: http.Server;
let origin = '';
let ROOT = '';
let OWNER_B = '';
let ACCOUNT_A = '';
let SESSION_A: Caller;
let CONNECTOR_A: Caller;
const WRITTEN_SERVICES: string[] = [];
const OWN_TASKS: string[] = [];

const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|SET LOCAL)\b/i;

/**
 * Every statement the shared pool runs while `fn` runs (directly, or on a
 * checked-out client such as the JIT-off read transactions): its text and
 * the rows it returned. Transaction control is not counted.
 */
async function counted<T>(fn: () => Promise<T>): Promise<{ value: T; statements: Array<{ text: string; rows: number }> }> {
  const statements: Array<{ text: string; rows: number }> = [];
  const record = (args: any[], result: any) => {
    const text = typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '');
    if (!TRANSACTION_CONTROL.test(text)) statements.push({ text, rows: Array.isArray(result?.rows) ? result.rows.length : 0 });
  };
  const originalQuery = pool.query.bind(pool);
  const originalConnect = pool.connect.bind(pool);
  const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (...args: any[]) => {
    const result = await (originalQuery as any)(...args);
    record(args, result);
    return result;
  });
  const connectSpy = jest.spyOn(pool, 'connect').mockImplementation(async (...args: any[]) => {
    // A callback-style checkout (the pool's own internals) passes through uncounted.
    if (typeof args[args.length - 1] === 'function') return (originalConnect as any)(...args);
    const client = await (originalConnect as any)(...args);
    const clientQuery = client.query.bind(client);
    client.query = async (...queryArgs: any[]) => {
      const result = await clientQuery(...queryArgs);
      record(queryArgs, result);
      return result;
    };
    const release = client.release.bind(client);
    client.release = (...releaseArgs: any[]) => { client.query = clientQuery; client.release = release; return release(...releaseArgs); };
    return client;
  });
  try {
    return { value: await fn(), statements };
  } finally {
    querySpy.mockRestore();
    connectSpy.mockRestore();
  }
}

async function call(who: Caller, routePath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: string }> {
  const response = await fetch(`${origin}${routePath}`, {
    method: init.method ?? 'GET',
    headers: { ...who.headers, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: await response.text() };
}

async function account(role: string): Promise<string> {
  const handle = `pbc-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}
async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}
async function connectorCaller(label: string, accountId: string): Promise<Caller> {
  const handle = `pbc-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'page-before-hide cost connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({
    principalId, transport: 'any',
    scopes: ['tasks:read', 'projects:read', 'phases:read', 'reports:read', 'principals:read', 'knowledge-contents:read', 'services:read'],
  }, { handle: 'page-before-hide-cost', authMethod: 'system' });
  return { label, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}
async function project(visibility: 'private' | 'shared', owner: string | null): Promise<string> {
  return String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', $2, $3) RETURNING id`,
    [`pbc-${visibility}-${tag()}`, visibility, owner])).rows[0].id);
}
async function task(projectId: string | null, creator: string, visibility = 'private'): Promise<string> {
  return String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, shepherd_principal_id)
     VALUES ($1, 'page-before-hide cost fixture', 'todo', $2, $3, $4, $4) RETURNING id`,
    [`pbc task ${tag()}`, visibility, projectId, creator])).rows[0].id);
}
async function feed(name: string, objectType: string, objectId: string, extra: { project?: string | null; owner?: string | null; global?: boolean } = {}): Promise<string> {
  return String((await pool.query(
    `INSERT INTO feed_events (name, object_type, object_id, project_id, owner_principal_id, globally_visible, payload)
     VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb) RETURNING cursor`,
    [name, objectType, objectId, extra.project ?? null, extra.owner ?? null, extra.global ?? false])).rows[0].cursor);
}
/** The actor the production middleware builds for `who` (null when it refuses the caller). */
async function middlewareActor(who: Caller): Promise<any | null> {
  captured.delete(who.principalId);
  await call(who, '/tasks?limit=1');
  return captured.get(who.principalId) ?? null;
}

/** A live Warrant `holder` holds, anchored on a Task (the Access Explorer drill's fixture shape). */
async function warrantHeldBy(holder: string, anchorTask: string, createdBy: string): Promise<string> {
  const profile = String((await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`pbc-ceiling-${tag()}`, 'page-before-hide parity warrant ceiling'])).rows[0].id);
  const version = String((await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profile])).rows[0].id);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [version, profile]);
  const warrant = String((await pool.query(
    `INSERT INTO warrants (name, holder_principal_id, created_by_principal_id, ceiling_profile_version_id, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 day') RETURNING id`,
    [`pbc warrant ${tag()}`, holder, createdBy, version])).rows[0].id);
  await pool.query(`INSERT INTO warrant_anchors (warrant_id, anchor_type, anchor_id) VALUES ($1, 'task', $2)`, [warrant, anchorTask]);
  return warrant;
}

/** An Agent of `parent`, bound to a Task, minted under `warrant`, with its own credential. */
async function agentUnder(parent: string, boundTask: string, warrant: string): Promise<Caller> {
  const handle = `pbc-agent-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression,
                             source_tag, minted_under_warrant_id)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb, $1, $5) RETURNING id`,
    [handle, parent, boundTask, JSON.stringify({ scopes: ['tasks:read'], objects: [] }), warrant])).rows[0].id);
  const issued = await principalService.issueCredential({
    principalId, scopes: ['tasks:read'], expiresAt: new Date(Date.now() + 3600_000), transport: 'any',
  }, { handle: 'page-before-hide-cost', authMethod: 'system' });
  return { label: 'agent under a warrant', principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

const head = async (): Promise<string> => String((await pool.query('SELECT COALESCE(max(cursor), 0)::text AS c FROM feed_events')).rows[0].c);

/** The actor the production middleware built for each principal, captured on a real request. */
const captured = new Map<string, any>();

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, (req: any, _res: any, next: any) => {
      const actor = actorFromRequest(req);
      if (actor.principalId) captured.set(actor.principalId, actor);
      next();
    }, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

beforeAll(async () => {
  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  ROOT = await account('admin');
  OWNER_B = await account('user');
  ACCOUNT_A = await account('user');
  SESSION_A = await sessionCaller('account A session', ACCOUNT_A);
  CONNECTOR_A = await connectorCaller('account A connector', ACCOUNT_A);
});

afterAll(async () => {
  if (WRITTEN_SERVICES.length) await pool.query(`UPDATE services SET status = 'retired', retired_at = NOW() WHERE id = ANY($1::uuid[])`, [WRITTEN_SERVICES]);
  if (OWN_TASKS.length) await pool.query(`UPDATE tasks SET status = 'archived' WHERE id = ANY($1::uuid[])`, [OWN_TASKS]);
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  await pool.end();
});

// ── B1 ──────────────────────────────────────────────────────────────────
describe('B1: GET /events stays one statement across 20,000 hidden events', () => {
  let START = '';
  let VISIBLE_TASK = '';
  let VISIBLE_CURSOR = '';

  beforeAll(async () => {
    const hidden = await task(await project('private', OWNER_B), OWNER_B);
    const shared = await project('shared', ROOT);
    VISIBLE_TASK = await task(shared, ROOT);
    START = await head();
    // 20,000 hidden events: ordinary and transition events on B's private
    // Task, none of which any arm admits to A.
    await pool.query(
      `INSERT INTO feed_events (name, object_type, object_id, owner_principal_id, payload)
       SELECT CASE WHEN g % 10 = 0 THEN 'task.deleted' ELSE 'task.updated' END, 'task', $1, $2, '{}'::jsonb
         FROM generate_series(1, $3::int) g`,
      [hidden, OWNER_B, HIDDEN_EVENTS]);
  });

  for (const who of ['session', 'connector']) {
    it.each([[1], [50], [500]])(`${who}: limit=%i over the hidden stretch is ONE feed statement, reads no hidden row, and keeps the caller's cursor`, async (limit) => {
      const caller = who === 'session' ? SESSION_A : CONNECTOR_A;
      const { value, statements } = await counted(() => call(caller, `/events?cursor=${START}&limit=${limit}`));
      const feedStatements = statements.filter((s) => s.text.includes('FROM feed_events'));
      expect(value.status).toBe(200);
      expect(JSON.parse(value.body)).toEqual({ success: true, events: [], nextCursor: START });
      expect(feedStatements.length).toBe(1);
      // The one statement returns its ledger-head row only: no hidden row leaves PostgreSQL.
      expect(feedStatements[0].rows).toBe(1);
    });
  }

  it('a visible event behind the stretch is returned by the same single statement', async () => {
    VISIBLE_CURSOR = await feed('task.updated', 'task', VISIBLE_TASK);
    for (const caller of [SESSION_A, CONNECTOR_A]) {
      const { value, statements } = await counted(() => call(caller, `/events?cursor=${START}&limit=1`));
      const page = JSON.parse(value.body);
      expect(page.events.map((event: any) => event.cursor)).toEqual([VISIBLE_CURSOR]);
      expect(page.nextCursor).toBe(VISIBLE_CURSOR);
      const feedStatements = statements.filter((s) => s.text.includes('FROM feed_events'));
      expect(feedStatements.map((s) => s.rows)).toEqual([1]);
    }
  });
});

// ── B2 ──────────────────────────────────────────────────────────────────
describe('B2: the class:authenticated sample costs the same with 3,000 non-board-wide Tasks of the viewer', () => {
  const PATH = '/access-map/neighbours?node=class:authenticated&edges=board-wide';
  let BASE: { statements: number; rows: number; body: string };

  const measure = async (): Promise<{ statements: number; rows: number; body: string }> => {
    accessMapService.clearCacheForTests();
    const { value, statements } = await counted(() => call(SESSION_A, PATH));
    expect(value.status).toBe(200);
    return {
      statements: statements.length,
      rows: statements.reduce((sum, s) => sum + s.rows, 0),
      body: value.body.replace(/"evaluatedAt":"[^"]*"/, '"evaluatedAt":"<t>"'),
    };
  };

  beforeAll(async () => {
    BASE = await measure();
    // 3,000 private Tasks the viewer reads (it created them), none board-wide,
    // with ids ahead of every other Task on the board.
    const rows = await pool.query(
      `INSERT INTO tasks (id, title, description, status, visibility, creator_principal_id, shepherd_principal_id)
       SELECT ('00000000-0003-4' || $3 || '-8000-' || lpad(to_hex(g), 12, '0'))::uuid, 'pbc own ' || g, 'cost fixture', 'todo', 'private', $1, $1
         FROM generate_series(1, $2::int) g
       RETURNING id`,
      [ACCOUNT_A, OWN_PRIVATE_TASKS, crypto.randomBytes(2).toString('hex').slice(0, 3)]);
    OWN_TASKS.push(...rows.rows.map((row: any) => String(row.id)));
  });

  it('the viewer reads its own Tasks (the fixture is real)', async () => {
    expect((await call(SESSION_A, `/tasks/${OWN_TASKS[0]}`)).status).toBe(200);
  });

  it('same answer, same statement count, same rows read', async () => {
    const after = await measure();
    expect(after.body).toBe(BASE.body);
    // The request's own statements are the same; the login-session middleware
    // (last-seen and touch throttling) varies by a few between two requests.
    // The cost this drill exists for is thousands of node loads, one per Task.
    expect(Math.abs(after.statements - BASE.statements)).toBeLessThanOrEqual(SESSION_NOISE);
    expect(Math.abs(after.rows - BASE.rows)).toBeLessThanOrEqual(SESSION_NOISE);
    for (const id of OWN_TASKS.slice(0, 5)) expect(after.body.includes(id)).toBe(false);
  });
});

// ── Knowledge ───────────────────────────────────────────────────────────
describe('knowledge selection reads at most its scan bound of candidate rows, in fixed batches', () => {
  const DESCRIPTOR = JSON.stringify({ options: [], knowledgeSource: { compartments: ['docs'], classes: [{ key: 'notes', content: 'docs' }] } });

  beforeAll(async () => {
    const rows = await pool.query(
      `WITH s AS (
         INSERT INTO services (slug, name, description, kind, status, runtime_mode, knowledge_query_endpoint,
                               knowledge_claims_mode, knowledge_core_credential_ref, current_descriptor_version)
         SELECT 'aab-pbc-' || $1 || '-' || lpad(g::text, 5, '0'), 'aab-pbc-' || $1 || '-' || lpad(g::text, 5, '0'), 'cost source',
                'service', 'published', 'direct', 'https://pbc-' || g || '.invalid/knowledge/search', 'none', 'PBC_UNSET_REFERENCE', 1
           FROM generate_series(1, $2::int) g
         RETURNING id)
       INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash)
       SELECT s.id, 1, $3::jsonb, $4 FROM s RETURNING service_id`,
      [RUN, HIDDEN_SOURCES, DESCRIPTOR, crypto.createHash('sha256').update(DESCRIPTOR).digest('hex')]);
    WRITTEN_SERVICES.push(...rows.rows.map((row: any) => String(row.service_id)));
  });

  it(`a caller covered for none reads at most ${'KNOWLEDGE_CANDIDATE_SCAN_MAX'} candidate rows`, async () => {
    const { value, statements } = await counted(() => call(SESSION_A, '/knowledge-queries', { method: 'POST', body: { protocol_version: 2, q: `pbc ${RUN}` } }));
    expect(value.status).toBe(200);
    const loads = statements.filter((s) => s.text.includes('sorts_before_board'));
    expect(loads.length).toBeLessThanOrEqual(KNOWLEDGE_CANDIDATE_SCAN_MAX / KNOWLEDGE_CANDIDATE_READ_BATCH);
    expect(loads.every((s) => s.rows <= KNOWLEDGE_CANDIDATE_READ_BATCH)).toBe(true);
    expect(loads.reduce((sum, s) => sum + s.rows, 0)).toBeLessThanOrEqual(KNOWLEDGE_CANDIDATE_SCAN_MAX);
  });
});

// ── Parity ──────────────────────────────────────────────────────────────
/**
 * V-85 C1: every arm of the rule has a fixture that ONE wrong SQL arm would
 * admit, so a mutant of any arm diverges from the row-by-row rule:
 *   - a transition event on a TASK carrying a readable Project (the Project
 *     arm is Phase-only);
 *   - a transition event covered only by an EXPIRED grant;
 *   - an ORDINARY event whose recorded owner is the caller (owner, Group and
 *     grant arms are transition-only);
 *   - a transition event owned by a Group the caller is NOT a member of;
 *   - EXACT grants (direct and through a Group) and a WILDCARD grant;
 *   - real approval rows (the caller's own and another Account's), asserted
 *     present;
 * read by callers whose actors the production middleware built: a user
 * session, its Connector bearer, an Agent under a Warrant, a Group member, an
 * administrator session; plus two synthetic shapes the middleware is not
 * driven for here (a CLI session and an administrator bearer).
 */
describe('the feed SQL rule admits exactly what the row-by-row rule admits', () => {
  let START = '';
  let END = '';
  const actors: Record<string, any> = {};
  const service = new FeedEventService(pool);
  const APPROVALS: string[] = [];
  let GROUP_OWNED = '';
  let OTHER_GROUP_OWNED = '';
  let DISABLED_GROUP_OWNED = '';

  async function approval(requester: string, targetTask: string): Promise<string> {
    // No fallback: a failed insert fails the drill (V-85 C1).
    const id = String((await pool.query(
      `INSERT INTO approvals (kind, status, requester_principal_id, requested_scopes, pending_expires_at, session_evidence, target_task_id)
       VALUES ('agent-mint', 'pending', $1, '["tasks:read"]'::jsonb, NOW() + INTERVAL '1 day', '{}'::jsonb, $2) RETURNING id`,
      [requester, targetTask])).rows[0].id);
    APPROVALS.push(id);
    return id;
  }

  beforeAll(async () => {
    const member = await account('user');
    const group = await insertGroupRow(pool, { name: `pbc group ${tag()}`, description: 'cost parity', featured: false });
    const otherGroup = await insertGroupRow(pool, { name: `pbc other group ${tag()}`, description: 'cost parity, no members of ours', featured: false });
    await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [group, member, 'local']);
    await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [group, ACCOUNT_A, 'local']);
    await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [otherGroup, OWNER_B, 'local']);
    // A DISABLED Group the member and Account A belong to: its recorded ownership
    // reaches nobody (the clause-6 use-tier fragment needs an active Group). The
    // row-by-row rule (the basis the webhook worker and the wake loop read)
    // answers this through its own query, so a row-by-row rule that skipped the
    // fragment would admit what the SQL page refuses.
    const disabledGroup = await insertGroupRow(pool, { name: `pbc disabled group ${tag()}`, description: 'cost parity, disabled', featured: false });
    await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [disabledGroup, member, 'local']);
    await pool.query('INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, $3)', [disabledGroup, ACCOUNT_A, 'local']);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [disabledGroup]);
    const admin = await account('admin');

    const shared = await project('shared', ROOT);
    const privateB = await project('private', OWNER_B);
    const sharedPhase = String((await pool.query('INSERT INTO phases (project_id, name) VALUES ($1, $2) RETURNING id', [shared, `pbc-phase-${tag()}`])).rows[0].id);
    const readable = await task(shared, ROOT);
    const hidden = await task(privateB, OWNER_B);
    const hiddenGranted = await task(privateB, OWNER_B);
    await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read')`, [ACCOUNT_A, hiddenGranted]);
    const hiddenGroupGranted = await task(privateB, OWNER_B);
    await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('group', $1, 'task', $2, 'read')`, [group, hiddenGroupGranted]);
    const hiddenExpired = await task(privateB, OWNER_B);
    await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at) VALUES ('principal', $1, 'task', $2, 'read', NOW() - INTERVAL '1 hour')`, [ACCOUNT_A, hiddenExpired]);
    // A wildcard read grant on Reports for the Group member only.
    await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'report', NULL, 'read')`, [member]);

    // Callers the production middleware builds (an Agent of A under a Warrant A holds).
    const memberSession = await sessionCaller('group member session', member);
    const adminSession = await sessionCaller('admin session', admin);
    const warrant = await warrantHeldBy(ACCOUNT_A, readable, admin);
    const agent = await agentUnder(ACCOUNT_A, readable, warrant);
    for (const [name, who] of [['user session', SESSION_A], ['user connector bearer', CONNECTOR_A], ['agent under a warrant', agent],
      ['group member session', memberSession], ['admin session', adminSession]] as Array<[string, Caller]>) {
      actors[name] = await middlewareActor(who);
      expect(`${name}: ${actors[name] ? 'built' : 'refused'}`).toBe(`${name}: built`);
    }
    expect(actors['agent under a warrant'].delegation?.links?.length ?? 0).toBeGreaterThan(1);
    const synthetic = (principalId: string, role: string, authMethod: string) => ({
      principalId, handle: `pbc-${role}`, role, scopes: scopesForRole(role), authenticated: true, authMethod, delegation: null,
    });
    actors['user cli session (synthetic)'] = synthetic(ACCOUNT_A, 'user', 'cli_session');
    actors['admin bearer (synthetic)'] = synthetic(admin, 'admin', 'principal_api_key');

    const approvalMine = await approval(ACCOUNT_A, readable);
    const approvalOther = await approval(OWNER_B, hidden);
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM approvals WHERE id = ANY($1::uuid[])', [APPROVALS])).rows[0].n)).toBe(2);

    const gone = crypto.randomUUID();
    START = await head();
    await feed('task.updated', 'task', readable, { project: shared });
    await feed('task.updated', 'task', hidden, { project: privateB, owner: OWNER_B });
    await feed('task.deleted', 'task', gone, { owner: ACCOUNT_A });
    await feed('task.deleted', 'task', gone, { owner: OWNER_B });
    await feed('task.acl_changed', 'task', hiddenGranted, { owner: OWNER_B });
    await feed('task.updated', 'task', hiddenGranted, { owner: OWNER_B });
    await feed('task.deleted', 'task', hiddenGroupGranted, { owner: OWNER_B });
    GROUP_OWNED = await feed('task.deleted', 'task', gone, { owner: group });
    // (a) a transition on a TASK with a Project the callers read: never the Project arm.
    await feed('task.deleted', 'task', hidden, { project: shared, owner: OWNER_B });
    // (b) a transition covered only by an EXPIRED grant.
    await feed('task.deleted', 'task', hiddenExpired, { owner: OWNER_B });
    // (c) an ORDINARY event whose recorded owner is the caller.
    await feed('task.updated', 'task', hidden, { owner: ACCOUNT_A });
    // (d) a transition owned by a Group none of our callers belongs to.
    OTHER_GROUP_OWNED = await feed('task.deleted', 'task', gone, { owner: otherGroup });
    // (e) a transition owned by a DISABLED Group the callers belong to.
    DISABLED_GROUP_OWNED = await feed('task.deleted', 'task', gone, { owner: disabledGroup });
    // Wildcard: a Report tombstone only the member's wildcard grant reaches.
    await feed('report.deleted', 'report', crypto.randomUUID(), { owner: OWNER_B });
    await feed('phase.deleted', 'phase', crypto.randomUUID(), { project: shared });
    await feed('phase.deleted', 'phase', crypto.randomUUID(), { project: privateB });
    await feed('phase.updated', 'phase', sharedPhase, { project: shared });
    await feed('skill.deleted', 'skill', crypto.randomUUID(), { global: true });
    await feed('report.deleted', 'report', crypto.randomUUID(), { global: false, owner: OWNER_B });
    await feed('project.updated', 'project', shared);
    await feed('project.updated', 'project', privateB);
    await feed('service.units_sync_requested', 'service', crypto.randomUUID(), { owner: ACCOUNT_A });
    await feed('service.units_sync_requested', 'service', crypto.randomUUID(), { owner: OWNER_B });
    await feed('approval.requested', 'approval', approvalMine);
    await feed('approval.requested', 'approval', approvalOther);
    END = await head();
  });

  afterAll(async () => {
    if (APPROVALS.length) await pool.query(`UPDATE approvals SET status = 'denied', decided_at = NOW(), denial_reason = 'page-before-hide parity fixture' WHERE id = ANY($1::uuid[])`, [APPROVALS]).catch(() => undefined);
  });

  const NAMES = ['user session', 'user connector bearer', 'agent under a warrant', 'group member session', 'admin session',
    'user cli session (synthetic)', 'admin bearer (synthetic)'];
  const windowOf = (events: any[]) => events.filter((e) => BigInt(e.cursor) <= BigInt(END)).map((e) => `${e.cursor}:${e.name}`);

  it.each(NAMES.map((name) => [name]))('%s: the SQL page and the row-by-row rule admit the same events', async (name) => {
    const actor = actors[name];
    const sql = await service.listSince(actor, START, 500);
    const rowByRow = await service.listSince(actor, START, 500, { basis: 'scanned' });
    expect(windowOf(sql.events)).toEqual(windowOf(rowByRow.events));
  });

  // The row-by-row rule is the basis the webhook delivery worker and the
  // Connector wake loop read (`basis: 'scanned'`); GET /events never reaches it.
  // These two read it directly, so each of its two Group-owner steps (the
  // recorded owner admitted, and the use-tier fragment that decides it) is
  // asserted on that basis alone.
  const scanned = async (name: string) =>
    windowOf((await service.listSince(actors[name], START, 500, { basis: 'scanned' })).events);

  it("the row-by-row rule admits a Group-owned transition to the Group's members, and not another Group's", async () => {
    for (const name of ['group member session', 'user session']) {
      const events = await scanned(name);
      expect(`${name}: ${events.includes(`${GROUP_OWNED}:task.deleted`)}`).toBe(`${name}: true`);
      expect(`${name}: ${events.includes(`${OTHER_GROUP_OWNED}:task.deleted`)}`).toBe(`${name}: false`);
    }
  });

  it("the row-by-row rule admits a disabled Group's recorded ownership to nobody, its members included", async () => {
    for (const name of ['group member session', 'user session', 'user cli session (synthetic)']) {
      const events = await scanned(name);
      expect(`${name}: ${events.includes(`${DISABLED_GROUP_OWNED}:task.deleted`)}`).toBe(`${name}: false`);
    }
  });

  it('the matrix is not vacuous: real approvals, and the arms admit and refuse differently across callers', async () => {
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM approvals WHERE id = ANY($1::uuid[])', [APPROVALS])).rows[0].n)).toBeGreaterThan(0);
    const admitted = async (name: string) => windowOf((await service.listSince(actors[name], START, 500)).events);
    const all = Object.fromEntries(await Promise.all(NAMES.map(async (name) => [name, await admitted(name)])));
    const total = Number(BigInt(END) - BigInt(START));
    expect(all['admin session'].length).toBeGreaterThan(all['admin bearer (synthetic)'].length);
    expect(all['user session'].some((e: string) => e.endsWith(':approval.requested'))).toBe(true);
    expect(all['user connector bearer'].some((e: string) => e.endsWith(':approval.requested'))).toBe(false);
    expect(all['user session'].length).toBeGreaterThan(all['agent under a warrant'].length);
    expect(all['group member session'].some((e: string) => e.endsWith(':report.deleted'))).toBe(true);
    expect(all['user session'].length).toBeLessThan(total);
  });
});
