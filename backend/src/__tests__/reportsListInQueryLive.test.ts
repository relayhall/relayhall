/**
 * reportsListInQueryLive.test.ts — E1191 (S-PERF-REPORTS) on a real PostgreSQL.
 *
 * `GET /reports` used to read the id and provenance of EVERY matching Report,
 * authorize the whole set in Node (`filterVisibleReports`), and bind the
 * visible ids back as one `ANY()` for the COUNT and the page, on every page
 * and every "Load more". It now decides visibility IN THE QUERY: the shared
 * report list scope (`authorizedListScope(req, 'report', 'read')`, the same
 * `sqlCondition` the point read runs) and the promotion/outpost narrowings
 * (`reportVisibilitySql`), as one conjunct of the COUNT and of the page
 * (`ReportVisibility.reportListVisibility`).
 *
 * WHAT THIS PROVES, against the OLD path kept callable in the manager:
 *  (1) for six principals (two ordinary Accounts, a third granted read on one
 *      of B's Tasks, an administrator, a bearer with only tasks:read, a bearer
 *      with reports:read) and four filter shapes (none, archived included,
 *      deleted included, a text search), the in-query list returns EXACTLY
 *      the same ids in the same order and the same total as the old path;
 *  (2) concealment: A's list never holds B's private, promoted,
 *      assigned-only-outpost or deleted Report on any page, while B's own list
 *      holds them (the negative control);
 *  (3) the route really runs the new path: the page and the count statements
 *      bind no id array, and `fields=summary` returns no body while the point
 *      read still does.
 *
 * Needs RELAYHALL_TEST_DB_URL on a DISPOSABLE database (base schema + every
 * migration). It never skips.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the Reports list parity drill measures stored rows, so it never skips. '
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
  throw new Error('Reports list parity drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

jest.setTimeout(240_000);

interface App { server: http.Server; origin: string; pool: any; modules: Record<string, any> }

async function startApp(): Promise<App> {
  let modules: Record<string, any> = {};
  jest.isolateModules(() => {
    modules = {
      express: require('express'),
      connection: require('../db/connection'),
      routeRegistry: require('../routeRegistry'),
      auth: require('../middleware/auth'),
      shared: require('../middleware/sharedAuthorization'),
      apiErrors: require('../utils/apiErrors'),
      jsonBodyTypes: require('../utils/jsonBodyTypes'),
      sessions: require('../services/LoginSessionService'),
      reportVisibility: require('../services/ReportVisibility'),
      reportManager: require('../services/ReportManager'),
      identityScopes: require('../utils/identityScopes'),
    };
  });
  const app = modules.express();
  app.use(modules.express.json(modules.jsonBodyTypes.jsonBodyOptions));
  modules.routeRegistry.registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, modules.auth.authMiddleware, modules.shared.sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(modules.apiErrors.apiErrorHandler);
  const server: http.Server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  return {
    server, pool: modules.connection.pool, modules,
    origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  };
}

let APP: App;
const pool = () => APP.pool;

interface Caller { label: string; principalId: string; handle: string; role: string; headers: Record<string, string>; scopes?: string[]; bearer?: boolean }
interface Answer { status: number; json: any }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${APP.origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}
const idem = (): Record<string, string> => ({ 'Idempotency-Key': `rl-${crypto.randomUUID()}` });
const tag = (): string => crypto.randomBytes(5).toString('hex');
const RUN = `rlq${tag()}`;

async function sessionFor(label: string, role: string): Promise<Caller> {
  const handle = `rl-${label}-${tag()}`;
  const result = await pool().query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role]);
  const principalId = String(result.rows[0].id);
  const minted = await APP.modules.sessions.loginSessionService.mint({ principalId });
  return { label, principalId, handle, role, headers: { Cookie: `${APP.modules.sessions.SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function bearerFor(owner: Caller, scopes: string[]): Promise<Caller> {
  const slug = `rl-connector-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug, name: slug, description: 'Reports list parity connector.', kind: 'connector',
    issueCredential: { scopes, label: slug, transport: 'api' },
  });
  expect(registered.status).toBe(201);
  const principal = (await pool().query('SELECT principal_id FROM services WHERE slug = $1', [slug])).rows[0].principal_id;
  return {
    label: slug, principalId: String(principal), handle: slug, role: 'service', scopes, bearer: true,
    headers: { Authorization: `Bearer ${registered.json.onboarding.credential.secretOnce}` },
  };
}

async function makeTask(owner: Caller, title: string, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await call(owner, 'POST', '/tasks', { title, description: 'reports list parity', status: 'todo', ...extra });
  expect(created.status).toBe(201);
  return String(created.json?.task?.id);
}

async function makeProject(owner: Caller, name: string): Promise<string> {
  const created = await call(owner, 'POST', '/projects', { name }, idem());
  expect(created.status).toBe(201);
  return String(created.json.project.id);
}

/** Every page of a caller's list over the ROUTE (an absence is checked over every page). */
async function routePages(who: Caller, query: string): Promise<{ ids: string[]; total: number }> {
  const ids: string[] = [];
  let total = -1;
  for (let offset = 0; offset < 10_000; offset += 7) {
    const answer = await call(who, 'GET', `/reports?${query}${query ? '&' : ''}limit=7&offset=${offset}`);
    expect(answer.status).toBe(200);
    if (total === -1) total = answer.json.total;
    expect(answer.json.total).toBe(total);
    ids.push(...answer.json.reports.map((row: any) => String(row.id)));
    if (!answer.json.hasMore) return { ids, total };
  }
  throw new Error('paging did not terminate');
}

let A: Caller; let B: Caller; let C: Caller; let ADMIN: Caller; let A_TASKS: Caller; let B_REPORTS: Caller;
let RA: string; let RA_SHARED: string; let RB: string; let RB_SHARED: string; let RB_PROMOTED: string; let RB_OUTPOST: string;
let RB_DELETED: string; let RB_ARCHIVED: string; let RB_DELETED_SHARED: string;

beforeAll(async () => {
  APP = await startApp();
  A = await sessionFor('alice', 'user');
  B = await sessionFor('bob', 'user');
  C = await sessionFor('carol', 'user');
  ADMIN = await sessionFor('admin', 'admin');
  A_TASKS = await bearerFor(A, ['tasks:read']);
  B_REPORTS = await bearerFor(B, ['reports:read', 'tasks:read']);

  const PA = await makeProject(A, `RL alpha ${RUN}`);
  const TA = await makeTask(A, `RL alpha task ${RUN}`, { project: PA });
  const report = async (who: Caller, body: Record<string, unknown>): Promise<string> => {
    const created = await call(who, 'POST', '/reports', { content: `${RUN} body`, ...body }, idem());
    expect(created.status).toBe(201);
    return String(created.json.report.id);
  };
  RA = await report(A, { title: `RL alpha private ${RUN}`, project_id: PA, task_ids: [TA], visibility: 'private' });
  RA_SHARED = await report(A, { title: `RL alpha shared ${RUN}`, visibility: 'shared' });

  const PB = await makeProject(B, `RL bravo ${RUN}`);
  await pool().query("UPDATE projects SET visibility = 'private' WHERE id = $1", [PB]);
  const TB = await makeTask(B, `RL bravo task ${RUN}`, { project: PB, shepherdPrincipalId: B.principalId });
  RB = await report(B, { title: `RL bravo private ${RUN}`, project_id: PB, task_ids: [TB], visibility: 'private' });
  RB_SHARED = await report(B, { title: `RL bravo shared ${RUN}`, visibility: 'shared' });
  const insertReport = async (title: string, fields: Record<string, unknown>): Promise<string> => {
    const id = crypto.randomUUID();
    await pool().query(
      `INSERT INTO reports (id, title, content, summary, project_id, task_ids, author, author_actor_id, author_principal_id,
                            origin, auto_promoted, source_task_id, source_outpost_visibility_tier, visibility)
       VALUES ($1, $2, $9, 'bravo', $3, ARRAY[$4]::uuid[], $5, $6::text, $6::uuid, 'task-finish', $7, $4, $8, 'shared')`,
      [id, title, PB, TB, B.handle, B.principalId, fields.autoPromoted === true, fields.tier ?? null, `${RUN} body`]);
    return id;
  };
  RB_PROMOTED = await insertReport(`RL bravo promoted ${RUN}`, { autoPromoted: true });
  RB_OUTPOST = await insertReport(`RL bravo outpost ${RUN}`, { autoPromoted: true, tier: 'assigned-only' });
  RB_DELETED = await insertReport(`RL bravo deleted ${RUN}`, {});
  await pool().query('UPDATE reports SET deleted_at = now() WHERE id = $1', [RB_DELETED]);
  RB_ARCHIVED = await insertReport(`RL bravo archived ${RUN}`, {});
  await pool().query("UPDATE reports SET status = 'archived' WHERE id = $1", [RB_ARCHIVED]);
  // Both private to B: the list's include_archived / include_deleted widen the
  // lifecycle filter, never the visibility (one shared one of each stays below).
  await pool().query("UPDATE reports SET visibility = 'private' WHERE id = ANY($1::uuid[])", [[RB_DELETED, RB_ARCHIVED]]);
  RB_DELETED_SHARED = await insertReport(`RL bravo deleted shared ${RUN}`, {});
  await pool().query('UPDATE reports SET deleted_at = now() WHERE id = $1', [RB_DELETED_SHARED]);
  // This run's Reports carry one tag, so the comparison reads them and not
  // what other suites left in a shared database.
  await pool().query('UPDATE reports SET tags = array_append(tags, $1) WHERE title LIKE $2', [RUN, `%${RUN}%`]);
  // C reads B's Task through a grant (so the promoted Report), and holds no role in its assignment (so not the outpost one).
  await pool().query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read')`,
    [C.principalId, TB]);
});

afterAll(async () => {
  if (APP) {
    await new Promise<void>((resolve) => APP.server.close(() => resolve()));
    await APP.pool.end();
  }
});

/** The request shape the shared middleware hands the route, for the in-process comparison. */
function requestOf(who: Caller): any {
  if (who.bearer) {
    return {
      principal: { id: who.principalId, handle: who.handle, kind: 'service', role: 'service' },
      userId: who.handle, authMethod: 'principal_api_key', scopes: who.scopes,
    };
  }
  return {
    principal: { id: who.principalId, handle: who.handle, kind: 'human', role: who.role },
    userId: who.handle, authMethod: 'session', sessionRole: who.role,
    scopes: APP.modules.identityScopes.scopesForRole(who.role),
  };
}

const FILTERS: Array<[string, Record<string, unknown>]> = [
  ['the run tag', { tags: [RUN] }],
  ['archived included', { tags: [RUN], include_archived: true }],
  ['deleted included', { tags: [RUN], include_deleted: true, include_archived: true }],
  ['text search', { q: RUN }],
  ['a page past the first', { tags: [RUN], include_archived: true, include_deleted: true, limit: 3, offset: 3 }],
];

describe('(1) the in-query list and the old Node narrowing return the same Reports', () => {
  const callers = (): Caller[] => [A, B, C, ADMIN, A_TASKS, B_REPORTS];
  it.each(FILTERS)('%s: same ids, same order, same total, for six principals', async (_label, filter) => {
    const manager = new APP.modules.reportManager.ReportManager(pool());
    let nonEmpty = 0;
    for (const who of callers()) {
      const req = requestOf(who);
      const opts = { limit: 100, offset: 0, ...filter };
      const oldPath = await manager.list(opts, (rows: any[]) => APP.modules.reportVisibility.filterVisibleReports(req, rows));
      const newPath = await manager.list(opts, APP.modules.reportVisibility.reportListVisibility(req));
      const ids = (result: any) => result.reports.map((row: any) => row.id);
      expect({ who: who.label, total: newPath.total, hasMore: newPath.hasMore, ids: ids(newPath) })
        .toEqual({ who: who.label, total: oldPath.total, hasMore: oldPath.hasMore, ids: ids(oldPath) });
      if (newPath.total > 0) nonEmpty += 1;
    }
    expect(nonEmpty).toBeGreaterThan(0);
  });

  it('the comparison is not vacuous: the principals see different sets', async () => {
    const manager = new APP.modules.reportManager.ReportManager(pool());
    const sets = new Set<string>();
    for (const who of [A, B, C, ADMIN]) {
      const result = await manager.list({ q: RUN, limit: 100 }, APP.modules.reportVisibility.reportListVisibility(requestOf(who)));
      sets.add(result.reports.map((row: any) => row.id).sort().join(','));
    }
    expect(sets.size).toBe(4);
  });
});

describe('(2) concealment over the route, on every page', () => {
  it("A never sees B's private, promoted, outpost, archived or deleted Report", async () => {
    const { ids, total } = await routePages(A, `q=${RUN}&include_archived=true&include_deleted=true`);
    expect(ids.length).toBe(total);
    for (const hidden of [RB, RB_PROMOTED, RB_OUTPOST, RB_ARCHIVED, RB_DELETED]) expect(ids).not.toContain(hidden);
    expect(ids).toEqual(expect.arrayContaining([RA, RA_SHARED, RB_SHARED]));
    // Card e48fff86 (owner ruling E1247): a deleted Report answers only its
    // owner and administrators. A read B's `shared` label used to give A is
    // closed on the tombstone, include_deleted or not.
    expect(ids).not.toContain(RB_DELETED_SHARED);
  });

  it('E1247: the owner and an administrator still list the deleted shared Report with include_deleted', async () => {
    for (const who of [B, ADMIN]) {
      const { ids } = await routePages(who, `q=${RUN}&include_archived=true&include_deleted=true`);
      expect(ids).toContain(RB_DELETED_SHARED);
    }
  });

  it('without include_deleted nobody lists a deleted Report, its owner included', async () => {
    for (const who of [A, B]) {
      const { ids } = await routePages(who, `q=${RUN}&include_archived=true`);
      expect(ids).not.toContain(RB_DELETED);
      expect(ids).not.toContain(RB_DELETED_SHARED);
    }
  });

  it('C, who reads the source Task, sees the promoted Report and never the assigned-only outpost one', async () => {
    const { ids } = await routePages(C, `q=${RUN}`);
    expect(ids).toContain(RB_PROMOTED);
    expect(ids).not.toContain(RB_OUTPOST);
    expect(ids).not.toContain(RB);
  });

  it("negative control: B's own list holds every one of them", async () => {
    const { ids } = await routePages(B, `q=${RUN}&include_archived=true&include_deleted=true`);
    expect(ids).toEqual(expect.arrayContaining([RB, RB_SHARED, RB_PROMOTED, RB_OUTPOST, RB_ARCHIVED, RB_DELETED]));
  });
});

describe('(3) the route runs the in-query path and projects the list', () => {
  it('one list statement, binding no Report id, carries the visibility conjunct', async () => {
    // The COUNT and the page run on the read-only executor (reportRead); the
    // spy calls through and records what the route sent it.
    const spy = jest.spyOn(APP.modules.reportVisibility.reportRead, 'query');
    let seen: Array<{ text: string; params: unknown[] }> = [];
    try {
      const answer = await call(A, 'GET', `/reports?q=${RUN}&limit=5`);
      expect(answer.status).toBe(200);
      seen = spy.mock.calls.map(([text, params]: any[]) => ({ text: String(text), params: Array.isArray(params) ? params : [] }));
    } finally {
      spy.mockRestore();
    }
    const listStatements = seen.filter((s) => /COUNT\(\*\)|LIMIT \$/.test(s.text));
    // ONE statement answers the total and the page.
    expect(listStatements.length).toBe(1);
    expect(listStatements[0].text).toContain('WITH matched AS MATERIALIZED');
    // The old path bound the visible Report ids as one array; no statement
    // binds any Report id now (the shared predicate binds its own arrays).
    const reportIds = new Set((await pool().query('SELECT id::text AS id FROM reports')).rows.map((row: any) => row.id));
    for (const statement of listStatements) {
      const boundReportIds = statement.params.filter((value) => Array.isArray(value) && value.some((item) => reportIds.has(String(item))));
      expect(boundReportIds).toEqual([]);
      expect(statement.text).toContain('r.id IN (SELECT r.id FROM reports r');
    }
  });

  it('fields=summary leaves every body out; the default list and the point read keep it', async () => {
    const summary = await call(A, 'GET', `/reports?q=${RUN}&fields=summary&limit=100`);
    expect(summary.status).toBe(200);
    expect(summary.json.reports.length).toBeGreaterThan(0);
    for (const row of summary.json.reports) {
      expect(row).not.toHaveProperty('content');
      expect(row).toHaveProperty('summary');
      expect(row).toHaveProperty('title');
    }
    const full = await call(A, 'GET', `/reports?q=${RUN}&limit=100`);
    expect(full.json.reports.map((row: any) => row.id)).toEqual(summary.json.reports.map((row: any) => row.id));
    expect(full.json.reports.every((row: any) => typeof row.content === 'string')).toBe(true);
    // Same rows, same fields, except the body.
    const strip = (row: any) => { const { content: _c, ...rest } = row; return rest; };
    expect(summary.json.reports).toEqual(full.json.reports.map(strip));
    const point = await call(A, 'GET', `/reports/${RA}`);
    expect(point.status).toBe(200);
    expect(point.json.report.content).toBe(`${RUN} body`);
  });

  it('an unknown fields value is refused, not silently ignored', async () => {
    const answer = await call(A, 'GET', '/reports?fields=everything');
    expect(answer.status).toBe(400);
    expect(answer.json.code).toBe('INVALID_FIELDS');
  });
});
