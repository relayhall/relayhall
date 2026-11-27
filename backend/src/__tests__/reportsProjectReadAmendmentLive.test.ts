/**
 * Amendment to design v3 §3.2, ratified E1006 (card a4ee4a62), Part 1: A
 * PROJECT READER READS EVERY REPORT OF THE PROJECT, whatever its visibility
 * label, Task Reports and handover Reports included. Reports linked (source
 * Task, Task id array or a live Task Reference) to a restricted Task, or to a
 * Task in a confidential Phase, stay hidden from anyone who cannot read that
 * Task. A Report with NO Project keeps its label: `private` stays closed.
 * Agents are bounded by own ∩ parent: Agent ⊆ Connector ⊆ Account.
 *
 * With it, row 2086790: a Connector acting ALONE read the Reports linked to
 * restricted Tasks its Account reads but it cannot, because the chain
 * intersection built the restricted-link guard for the Account only. Every
 * delegated link whose own() is not `parent` now brings its own guard.
 *
 * ── THE FIXTURE ──
 *
 * The owner owns hidden Projects X, Y and Z. Account A holds a `user` Project
 * role on X and Y; Account M reads X and Y only as a member of a Group holding
 * that role. In X: an open Task `xHub`, a restricted Task `xRestr`, a Task
 * `xInConf` in a confidential Phase; in Y a restricted Task `yRestr`. Every
 * Report is the owner's. FIVE X Reports link no restricted Task: a `private`
 * one, one written `default` (the trigger stores it `private`), a Task Report and
 * a handover Report of `xHub` (both `private`), and a `shared` control. SEVEN X
 * Reports link a restricted Task or a Task in the confidential Phase, all
 * `private`. Three Reports have no Project (`private`, written `default`,
 * `shared`), and one sits in Z.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS when that is unset. Excluded
 * by `testPathIgnorePatterns`; `npm run test:report-link` runs it, and the
 * Project inheritance drill (`scripts/project-task-inheritance-mutations.py`)
 * reddens it by putting the label gate back and by dropping the guards.
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('reportsProjectReadAmendmentLive.test.ts requires RELAYHALL_TEST_DB_URL (a disposable database)');
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciDisposable = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || (!localDisposable && !ciDisposable)) {
  throw new Error('reportsProjectReadAmendmentLive.test.ts requires an explicitly disposable test database');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  RELAYHALL_REPORTS_PROJECT_ACCESS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});

/* eslint-disable @typescript-eslint/no-var-requires */
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { insertGroupRow } = require('./support/groupRows');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(300_000);

type Headers = Record<string, string>;
type Surfaces = Record<string, string[]>;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const READ_SCOPES = ['projects:read', 'phases:read', 'tasks:read', 'reports:read'];
const RUN = `rpra${crypto.randomBytes(5).toString('hex')}`;
const tag = (): string => crypto.randomBytes(4).toString('hex');

/** The X Reports that link no restricted Task: every X reader reads them, whatever their label. */
const OPEN_IN_X = ['X.default.unlinked', 'X.handover.hub', 'X.private.unlinked', 'X.shared.unlinked', 'X.taskReport.hub'];
/** The X Reports linked to a restricted Task or a Task in a confidential Phase: hidden from whoever cannot read that Task. */
const RESTRICTED_IN_X = [
  'X.private.arr=xRestr', 'X.private.hub+arr=xRestr', 'X.private.ref=xRestr', 'X.private.src=xInConf',
  'X.private.src=xRestr', 'X.private.src=yRestr', 'X.taskReport.xRestr',
];
/** No Project: the label decides (rule 5). */
const NO_PROJECT_CLOSED = ['none.default.unlinked', 'none.private.unlinked'];
const NO_PROJECT_OPEN = ['none.shared.unlinked'];
/** What a reader of X (not of Z, not of the restricted Tasks) reads of this fixture. */
const X_READER_READS = [...OPEN_IN_X, ...NO_PROJECT_OPEN].sort();
/** Task-scoped surfaces of xHub cite the Reports linked to xHub. */
const HUB_LINKED_OPEN = ['X.handover.hub', 'X.taskReport.hub'];
const COUNT_MISMATCH = 'count-beyond-list';

let server: http.Server;
let origin: string;
const P: Record<string, string> = {};
const T: Record<string, string> = {};
const R: Record<string, string> = {};
const H: Record<string, Headers> = {};
const B: Record<string, Headers> = {};
let X: { id: string };
let label: Record<string, string> = {};
let universe = new Set<string>();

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

async function call(headers: Headers, method: string, routePath: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function mcp(headers: Headers, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await res.text());
  return {
    text: String(json?.result?.content?.map((c: any) => c.text).join('\n') ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

function must(answer: { status: number; text: string }, expected: number): void {
  if (answer.status !== expected) throw new Error(`fixture: expected ${expected}, got ${answer.status}: ${answer.text.slice(0, 300)}`);
}

const names = (ids: string[]): string[] => [...new Set(ids.filter((id) => universe.has(id)).map((id) => label[id]))].sort();
const idsIn = (text: string): string[] => names(text.match(UUID) ?? []);

async function human(name: string, role: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`rpra-${name}-${tag()}`, `RPRA ${name}`, role],
  )).rows[0].id);
}
async function connector(parentId: string, objects: unknown = 'parent'): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'reports amendment fixture', $3::jsonb) RETURNING id`,
    [`rpra-conn-${tag()}`, parentId, JSON.stringify({ scopes: 'parent', objects })],
  )).rows[0].id);
}
const readAll = (resourceType: string): unknown => ({ resourceType, selectorForm: 'all-of-type', selectorIds: [], verbs: ['read'] });
/** An Agent bound by SQL, with own() `parent`: its authority is its chain's. */
async function sqlAgent(parentId: string, taskId: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
    [`rpra-agent-${tag()}`, parentId, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
}
async function session(principalId: string): Promise<Headers> {
  return { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId })).token}` };
}
async function bearer(principalId: string, accountId: string): Promise<Headers> {
  const credential = await principalService.issueCredential(
    { principalId, scopes: READ_SCOPES, transport: 'any' },
    { principalId: accountId, handle: 'rpra-fixture', authMethod: 'system' },
  );
  return { Authorization: `Bearer ${credential.fullKey}` };
}

async function listAll(headers: Headers, query = ''): Promise<string[]> {
  const ids: string[] = [];
  for (let offset = 0; offset < 10_000; offset += 100) {
    const answer = await call(headers, 'GET', `/reports?limit=100&offset=${offset}${query}`);
    if (answer.status !== 200) throw new Error(`GET /reports answered ${answer.status}`);
    const page = answer.json.reports.map((report: any) => String(report.id));
    ids.push(...page);
    if (page.length < 100) break;
  }
  return ids;
}
async function pointRead(headers: Headers, which: string[] = Object.keys(R)): Promise<string[]> {
  const read: string[] = [];
  for (const name of which) {
    if ((await call(headers, 'GET', `/reports/${R[name]}`)).status === 200) read.push(name);
  }
  return read.sort();
}

/**
 * Every surface, as the fixture Reports each cites. `rest` is a session or a
 * bearer for REST; `mcpHeaders` a bearer (MCP takes only `rh_` credentials).
 */
async function surfaces(rest: Headers, mcpHeaders: Headers): Promise<Surfaces> {
  const out: Surfaces = {};
  const listed = await listAll(rest);
  out.list = names(listed);
  out.search = names(await listAll(rest, `&q=${RUN}`));
  const summary = await call(rest, 'GET', '/dashboard/summary');
  expect(summary.status).toBe(200);
  // The count cannot name what it counts: it is the listed Reports, plus a
  // marker (always refused) when it counts Reports the full list does not show.
  out.count = Number(summary.json.summary.reportCount) === new Set(listed).size ? names(listed) : [...names(listed), COUNT_MISMATCH];
  out.point = await pointRead(rest);
  const projectBrief = await call(rest, 'POST', `/projects/${X.id}/brief`, {});
  out.projectBrief = idsIn(String(projectBrief.json?.brief ?? projectBrief.text));
  const restTaskBrief = await call(rest, 'POST', `/tasks/${T.xHub}/brief`, {});
  out.restTaskBrief = idsIn(String(restTaskBrief.json?.brief ?? restTaskBrief.text));
  const taskReports = await call(rest, 'GET', `/tasks/${T.xHub}/reports?limit=50`);
  out.taskReports = taskReports.status === 200 ? idsIn(JSON.stringify(taskReports.json)) : [];
  const found = await mcp(mcpHeaders, 'relayhall_report_search', { q: RUN, limit: 50, response_format: 'detailed' });
  out.mcpSearch = found.isError ? [] : idsIn(found.text);
  const got: string[] = [];
  for (const name of Object.keys(R)) {
    if (!(await mcp(mcpHeaders, 'relayhall_report_get', { reportId: R[name] })).isError) got.push(name);
  }
  out.mcpGet = got.sort();
  const taskReportList = await mcp(mcpHeaders, 'relayhall_task_report_list', { task: T.xHub, limit: 50, response_format: 'detailed' });
  out.mcpTaskReportList = taskReportList.isError ? [] : idsIn(taskReportList.text);
  const taskBrief = await mcp(mcpHeaders, 'relayhall_brief_compile', { taskId: T.xHub, response_format: 'detailed' });
  out.mcpTaskBrief = taskBrief.isError ? [] : idsIn(taskBrief.text);
  const sessionBrief = await mcp(mcpHeaders, 'relayhall_brief_compile', { session: true });
  out.mcpSessionBrief = sessionBrief.isError ? [] : idsIn(sessionBrief.text);
  return out;
}
/** Surfaces that name a Report they were not allowed to, as `surface=name,…`. */
const beyond = (read: Surfaces, allowed: string[]): string => Object.entries(read)
  .map(([surface, cited]) => [surface, cited.filter((name) => !allowed.includes(name))] as [string, string[]])
  .filter(([, extra]) => extra.length > 0)
  .map(([surface, extra]) => `${surface}=${extra.join(',')}`)
  .join('; ');
/** Surfaces missing a Report they must cite, as `surface=name,…`. */
const missing = (read: Surfaces, which: string[], needed: string[]): string => which
  .map((surface) => [surface, needed.filter((name) => !(read[surface] ?? []).includes(name))] as [string, string[]])
  .filter(([, absent]) => absent.length > 0)
  .map(([surface, absent]) => `${surface}=${absent.join(',')}`)
  .join('; ');
const REPORT_SURFACES = ['list', 'search', 'count', 'point', 'mcpSearch', 'mcpGet'];
const TASK_SURFACES = ['taskReports', 'mcpTaskReportList'];

const cache: Record<string, Surfaces> = {};
async function surfacesOf(who: string): Promise<Surfaces> {
  if (!cache[who]) cache[who] = await surfaces(H[who] ?? B[who], B[who]);
  return cache[who];
}

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  P.owner = await human('owner', 'user');
  P.A = await human('reader', 'user');
  P.M = await human('member', 'user');
  P.noacc = await human('noacc', 'user');
  for (const who of ['owner', 'A', 'M', 'noacc']) H[who] = await session(P[who]);
  const G = await insertGroupRow(pool, { name: `RPRA group ${RUN}`, createdByPrincipalId: P.owner });
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [G, P.M]);

  const post = async (path: string, body: unknown, key: string): Promise<any> => {
    const answer = await call(H.owner, 'POST', path, body);
    must(answer, 201);
    return answer.json[key];
  };
  X = await post('/projects', { name: `RPRA X ${RUN}`, is_hidden: true }, 'project');
  const Y = await post('/projects', { name: `RPRA Y ${RUN}`, is_hidden: true }, 'project');
  const Z = await post('/projects', { name: `RPRA Z ${RUN}`, is_hidden: true }, 'project');
  for (const project of [X, Y]) {
    must(await call(H.owner, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: P.A, role: 'user' }, { subjectType: 'group', subjectId: G, role: 'user' }],
    }), 200);
  }
  const xConf = await post('/phases', { projectId: X.id, name: `RPRA X confidential ${RUN}` }, 'phase');
  must(await call(H.owner, 'PATCH', `/phases/${xConf.id}/access`, { restricted: true, reason: 'reports amendment fixture', revision: xConf.revision }), 200);
  const task = async (title: string, project: string, phaseId?: string, restricted = false): Promise<string> => {
    const created = await post('/tasks', { title: `RPRA ${title} ${RUN}`, project, ...(phaseId ? { phaseId } : {}) }, 'task');
    if (restricted) must(await call(H.owner, 'PATCH', `/tasks/${created.id}/access`, { restricted: true, reason: 'reports amendment fixture' }), 200);
    return String(created.id);
  };
  T.xHub = await task('x-hub', X.id);
  T.xRestr = await task('x-restricted', X.id, undefined, true);
  T.xInConf = await task('x-in-confidential-phase', X.id, xConf.id);
  T.yRestr = await task('y-restricted', Y.id, undefined, true);

  const report = async (
    name: string, projectId: string | null, visibility: string, taskIds: string[], sourceTaskId: string | null,
    extra: { origin?: string; handover?: unknown } = {},
  ): Promise<void> => {
    R[name] = String((await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, source_task_id, origin, status, handover)
       VALUES ($1, 'reports amendment fixture', 'owner', $2, $3, $4, $5::uuid[], $6, $7, 'active', $8::jsonb) RETURNING id`,
      [`${RUN} ${name}`, P.owner, projectId, visibility, taskIds, sourceTaskId, extra.origin ?? 'api', extra.handover === undefined ? null : JSON.stringify(extra.handover)],
    )).rows[0].id);
  };
  await report('X.private.unlinked', X.id, 'private', [], null);
  await report('X.default.unlinked', X.id, 'default', [], null);
  await report('X.shared.unlinked', X.id, 'shared', [], null);
  await report('X.taskReport.hub', X.id, 'private', [T.xHub], T.xHub, { origin: 'task-report' });
  await report('X.handover.hub', X.id, 'private', [T.xHub], T.xHub, { handover: { schema_version: 1, decisions: ['Keep the fixture small.'], assumptions: [], alternatives_rejected: [], unresolved_questions: [] } });
  await report('X.private.src=xRestr', X.id, 'private', [], T.xRestr);
  await report('X.private.arr=xRestr', X.id, 'private', [T.xRestr], null);
  await report('X.private.ref=xRestr', X.id, 'private', [], null);
  await pool.query(
    `INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id)
     VALUES ($1, 'report', $2, $3, 'linked', '{}'::jsonb, $4)`,
    [T.xRestr, R['X.private.ref=xRestr'], `/reports/${R['X.private.ref=xRestr']}`, P.owner],
  );
  await report('X.private.src=xInConf', X.id, 'private', [], T.xInConf);
  await report('X.private.src=yRestr', X.id, 'private', [], T.yRestr);
  await report('X.private.hub+arr=xRestr', X.id, 'private', [T.xRestr], T.xHub);
  await report('X.taskReport.xRestr', X.id, 'private', [T.xRestr], T.xRestr, { origin: 'task-report' });
  await report('none.private.unlinked', null, 'private', [], null);
  await report('none.default.unlinked', null, 'default', [], null);
  await report('none.shared.unlinked', null, 'shared', [], null);
  await report('Z.private.unlinked', Z.id, 'private', [], null);
  label = Object.fromEntries(Object.entries(R).map(([name, id]) => [id, name]));
  universe = new Set(Object.values(R));

  // MCP takes only `rh_` credentials and an Account holds none: an Account
  // reaches MCP through its Connector with own() `parent` (its own authority),
  // and every link of a chain holds a live credential.
  for (const who of ['owner', 'A', 'M', 'noacc']) {
    P[`conn${who}`] = await connector(P[who]);
    B[who] = await bearer(P[`conn${who}`], P[who]);
  }
  B.connA = B.A;
  P.connAProject = await connector(P.A, [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [X.id], verbs: ['read'] }]);
  P.connTaskless = await connector(P.owner, [readAll('project'), readAll('report')]);
  for (const [conn, account] of [['connAProject', 'A'], ['connTaskless', 'owner']]) B[conn] = await bearer(P[conn], P[account]);
  for (const [agent, parent, account] of [['agentA', 'connA', 'A'], ['agentTaskless', 'connTaskless', 'owner']]) {
    P[agent] = await sqlAgent(P[parent], T.xHub);
    B[agent] = await bearer(P[agent], P[account]);
  }
  for (const who of ['owner', 'A', 'M', 'noacc', 'connAProject', 'connTaskless', 'agentA', 'agentTaskless']) {
    const bootstrap = await mcp(B[who], 'relayhall_brief_compile', { session: true });
    if (bootstrap.isError) throw new Error(`fixture: ${who} bootstrap refused: ${bootstrap.text.slice(0, 200)}`);
  }

  // Anchors, so no assertion below can pass vacuously: the labels as stored
  // (the trigger stores `default` as `private`), A and M read X but not the
  // restricted Tasks, and the owner reads every one of them.
  const stored = (await pool.query(`SELECT id::text, visibility FROM reports WHERE id = ANY($1::uuid[])`, [Object.values(R)])).rows;
  const privateNow = stored.filter((row: any) => row.visibility === 'private').map((row: any) => label[row.id]).sort();
  expect(privateNow).toEqual(Object.keys(R).filter((name) => !name.includes('.shared.')).sort());
  for (const who of ['A', 'M']) {
    expect({ who, project: (await call(H[who], 'GET', `/projects/${X.id}`)).status }).toEqual({ who, project: 200 });
    for (const taskId of [T.xRestr, T.xInConf, T.yRestr]) {
      expect({ who, taskId, task: (await call(H[who], 'GET', `/tasks/${taskId}`)).status }).toEqual({ who, taskId, task: 404 });
      expect({ taskId, owner: (await call(H.owner, 'GET', `/tasks/${taskId}`)).status }).toEqual({ taskId, owner: 200 });
    }
  }
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('a Project reader reads every Report of the Project whatever its label (amendment E1006, §3.2 rule 6)', () => {
  test('Account Project reader: every open X Report, private ones and Task Reports included, on the REST and MCP Report surfaces', async () => {
    const read = await surfacesOf('A');
    expect(`A missing: ${missing(read, REPORT_SURFACES, OPEN_IN_X)}`).toBe('A missing: ');
  });

  test('Group member Project reader: every open X Report on the REST and MCP Report surfaces', async () => {
    const read = await surfacesOf('M');
    expect(`M missing: ${missing(read, REPORT_SURFACES, OPEN_IN_X)}`).toBe('M missing: ');
  });

  test("Task-scoped surfaces: the Project reader's list of xHub's Reports cites its private Task and handover Reports", async () => {
    for (const who of ['A', 'M']) {
      const read = await surfacesOf(who);
      expect(`${who} task surfaces missing: ${missing(read, TASK_SURFACES, HUB_LINKED_OPEN)}`).toBe(`${who} task surfaces missing: `);
    }
  });

  test('Briefs (Project, REST Task, MCP task and session) cite nothing a Project reader may not read', async () => {
    for (const who of ['A', 'M']) {
      const read = await surfacesOf(who);
      const briefs = Object.fromEntries(['projectBrief', 'restTaskBrief', 'mcpTaskBrief', 'mcpSessionBrief'].map((surface) => [surface, read[surface]]));
      expect(`${who} briefs beyond: ${beyond(briefs, X_READER_READS)}`).toBe(`${who} briefs beyond: `);
    }
  });

  test('restricted-linked Reports stay hidden from Project readers who cannot read the Task, on every surface', async () => {
    for (const who of ['A', 'M']) {
      const read = await surfacesOf(who);
      expect(`${who} beyond: ${beyond(read, X_READER_READS)}`).toBe(`${who} beyond: `);
    }
  });

  test('Reports with no Project keep their label: private (and default, stored private) stay closed; shared is open', async () => {
    for (const who of ['A', 'M', 'noacc']) {
      const read = await surfacesOf(who);
      const closed = Object.entries(read)
        .map(([surface, cited]) => [surface, cited.filter((name) => NO_PROJECT_CLOSED.includes(name))] as [string, string[]])
        .filter(([, names]) => names.length > 0)
        .map(([surface, names]) => `${surface}=${names.join(',')}`)
        .join('; ');
      expect(`${who} closed read: ${closed}`).toBe(`${who} closed read: `);
      expect({ who, point: read.point.filter((name) => name.startsWith('none.')) }).toEqual({ who, point: NO_PROJECT_OPEN });
    }
    // A no-access Account reads only the shared no-Project Report.
    expect((await surfacesOf('noacc')).point).toEqual(NO_PROJECT_OPEN);
  });

  test('controls: the owner reads every fixture Report; a Project reader exactly the open X Reports and the shared one', async () => {
    expect(await pointRead(H.owner)).toEqual(Object.keys(R).sort());
    for (const who of ['A', 'M']) {
      expect({ who, point: (await surfacesOf(who)).point }).toEqual({ who, point: X_READER_READS });
    }
  });
});

describe('Agents ⊆ Connector ⊆ Account (own ∩ parent)', () => {
  const inX = (read: string[]): string[] => read.filter((name) => name.startsWith('X.'));
  /** Surfaces whose X Reports are not exactly the open X Reports, as `surface=read`. */
  const differs = (read: Surfaces, which: string[]): string => which
    .filter((surface) => inX(read[surface]).join(',') !== OPEN_IN_X.join(','))
    .map((surface) => `${surface}=${inX(read[surface]).join(',')}`)
    .join('; ');
  const notSubset = (inner: Surfaces, outer: Surfaces, which: string[]): string => which
    .map((surface) => [surface, inner[surface].filter((name) => !outer[surface].includes(name))] as [string, string[]])
    .filter(([, extra]) => extra.length > 0)
    .map(([surface, extra]) => `${surface}=${extra.join(',')}`)
    .join('; ');

  test("an Agent under a `parent` Connector reads in X exactly what its Account reads, private Reports included", async () => {
    const account = await surfacesOf('A');
    const conn = await surfacesOf('connA');
    const agent = await surfacesOf('agentA');
    expect(`connector beyond account: ${notSubset(conn, account, REPORT_SURFACES)}`).toBe('connector beyond account: ');
    expect(`agent beyond connector: ${notSubset(agent, conn, REPORT_SURFACES)}`).toBe('agent beyond connector: ');
    expect(`agentA in X: ${differs(agent, ['list', 'search', 'point', 'mcpSearch', 'mcpGet'])}`).toBe('agentA in X: ');
  });

  test("a Connector capped to Project X by own() reads X's private Reports and nothing past a restricted link", async () => {
    const read = await surfacesOf('connAProject');
    expect(`connAProject in X: ${differs(read, ['list', 'search', 'point', 'mcpGet'])}`).toBe('connAProject in X: ');
    expect(`connAProject beyond account: ${notSubset(read, await surfacesOf('A'), REPORT_SURFACES)}`).toBe('connAProject beyond account: ');
  });
});

describe('row 2086790: a Connector acting alone reads no Report linked to a restricted Task it cannot read', () => {
  test('connTaskless (Projects and Reports, no Task) reads none of the seven restricted-linked Reports on any surface', async () => {
    // Anchors: its Account reads the seven and the restricted Tasks; the Connector reads none of those Tasks.
    expect(await pointRead(H.owner, RESTRICTED_IN_X)).toEqual([...RESTRICTED_IN_X].sort());
    for (const taskId of [T.xRestr, T.xInConf, T.yRestr]) {
      expect({ taskId, connector: (await call(B.connTaskless, 'GET', `/tasks/${taskId}`)).status }).toEqual({ taskId, connector: 404 });
    }
    const read = await surfacesOf('connTaskless');
    const leaked = Object.entries(read)
      .map(([surface, cited]) => [surface, cited.filter((name) => RESTRICTED_IN_X.includes(name) || name === COUNT_MISMATCH)] as [string, string[]])
      .filter(([, names]) => names.length > 0)
      .map(([surface, names]) => `${surface}=${names.join(',')}`)
      .join('; ');
    expect(`connTaskless leaked: ${leaked}`).toBe('connTaskless leaked: ');
  });

  test('the guard is not a blanket refusal: connTaskless still reads every open X Report, and its Agent reads no more than it', async () => {
    const conn = await surfacesOf('connTaskless');
    expect(`connTaskless missing: ${missing(conn, ['list', 'search', 'point', 'mcpGet'], OPEN_IN_X)}`).toBe('connTaskless missing: ');
    const agent = await surfacesOf('agentTaskless');
    const extra = REPORT_SURFACES
      .map((surface) => [surface, agent[surface].filter((name) => !conn[surface].includes(name))] as [string, string[]])
      .filter(([, names]) => names.length > 0)
      .map(([surface, names]) => `${surface}=${names.join(',')}`)
      .join('; ');
    expect(`agentTaskless beyond connTaskless: ${extra}`).toBe('agentTaskless beyond connTaskless: ');
  });
});
