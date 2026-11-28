/**
 * Row 2086774 (card a4ee4a62): AN AGENT NEVER READS A REPORT ITS PARENT IS REFUSED.
 *
 * An Agent's authority is its own ∩ its parent's. A minted Agent reaches a
 * Report placed in its bound Task's Project through ONE arm, `bound-task-context`
 * (`AuthorizationService.sqlCondition`): the delegation chain caps a bound
 * Agent's project-placed Reports to none, and the Project-Report arm is skipped
 * for it. That arm checked only that the parent Account reads the PROJECT, so an
 * Agent bound to any Task in Project X read every non-private Report in X its
 * parent is refused: Reports linked (source Task, Task id array or live Task
 * Reference) to a restricted Task, to a Task in a confidential Phase, or to a
 * restricted Task in another Project. The repair applies the parent Account's
 * own restricted-link guard (`computeReportRestrictedGuard`, B4) inside the arm,
 * and the same guard in the dormant in-memory twin (`authorizeResource`).
 *
 * ── THE FIXTURE ──
 *
 * Account A holds a `user` Project role on hidden Projects X and Y. In X: an
 * open Task `xHub`, a restricted Task `xRestr`, and a Task `xInConf` in a
 * confidential Phase; in Y a restricted Task `yRestr`; Z is a hidden Project A
 * cannot read. A session-mints Agent S on `xHub` through the real step-up and
 * mint routes. Eighteen Reports cover every placement and link; SIX of them sit
 * in X and are refused to A (404) by the restricted-link guard alone.
 *
 * ── WHAT IS MEASURED ──
 *
 * Agent S reads none of the six on REST list, search, count and point read, the
 * Project Brief, and MCP `relayhall_report_search` / `relayhall_report_get`
 * (each was red before the repair). Controls: S still reads the X Reports A
 * reads; an Agent bound to the restricted Task itself (an SQL fixture: no mint
 * path binds an Agent to a Task its parent cannot read) does not read that
 * Task's Reports on the Report surfaces either, the guard granting the bound
 * Task's own links no exemption; an Agent whose parent DOES read the restricted
 * Tasks still reads all six (the guard is the parent's, not a blanket refusal);
 * root, A, A's Connector and a no-access Account read exactly what they read
 * before; and the in-memory twin decides every fixture Report as SQL does.
 *
 * ── ROW 2086782: EVERY LINK OF THE CHAIN ──
 *
 * The arm bounded the Agent by its root Account only. Three-link chains
 * (Account -> Connector -> Agent on xHub) now measure that a narrower Connector
 * bounds its Agent on every surface above: one that reads no X Report, one that
 * cannot read the restricted Tasks its Account reads, and a narrow Connector
 * under the admin. Controls: the direct Agent, an Agent under a Connector equal
 * to its Account, and admin parents read as before; the twin bounds the same way.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS when that is unset. Excluded
 * by `testPathIgnorePatterns`; `npm run test:report-link` runs it, and the
 * Project inheritance drill (`scripts/project-task-inheritance-mutations.py`)
 * reddens it by removing the guard from the SQL arm and from the twin.
 */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('agentReportGuardLive.test.ts requires RELAYHALL_TEST_DB_URL (a disposable database)');
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/i.test(TEST_DB_NAME);
const ciDisposable = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || (!localDisposable && !ciDisposable)) {
  throw new Error('agentReportGuardLive.test.ts requires an explicitly disposable test database');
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
const { sharedAuthorizationMiddleware, actorFromRequest } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { stepUpService } = require('../services/StepUpService');
const { authorizationService } = require('../services/AuthorizationService');
const { authorizationRepository } = require('../services/AuthorizationRepository');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
/* eslint-enable @typescript-eslint/no-var-requires */

jest.setTimeout(300_000);

type Headers = Record<string, string>;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const READ_SCOPES = ['projects:read', 'phases:read', 'tasks:read', 'reports:read'];
const RUN = `lfx${crypto.randomBytes(5).toString('hex')}`;
const tag = (): string => crypto.randomBytes(4).toString('hex');
const ACTOR_PROBE = '/__agent-report-guard/actor';

/** The six X Reports parent A is refused by the restricted-link guard alone. */
const HIDDEN = ['X.arr=xRestr', 'X.ref=xRestr', 'X.src=hub+arr=xRestr', 'X.src=xInConf', 'X.src=xRestr', 'X.src=yRestr'];
/** Linked to BOTH the bound Task and a restricted Task: the Task-scoped surfaces of the bound Task cite it. */
const BOTH = 'X.arr=hub+xRestr';
/** The X Reports parent A reads: since amendment E1006 the private one too (a label does not narrow a Project read). */
const PARENT_READS_IN_X = ['X.private.src=hub', 'X.src=hub', 'X.unlinked'];
/** Row 2086782: the X Reports linked to a restricted Task or a Task in a confidential Phase. */
const RESTRICTED_LINKED_IN_X = [...HIDDEN, BOTH].sort();
/** Row 2086782: the Agents bound to xHub under a three-link chain or directly under the admin. */
const CHAIN_AGENTS = ['agentNarrow', 'agentTaskless', 'agentRootNarrow', 'agentConnA', 'agentRootConn', 'agentRootDirect'];

let server: http.Server;
let origin: string;
const P: Record<string, string> = {};
const T: Record<string, string> = {};
const R: Record<string, string> = {};
const H: Record<string, Headers> = {};
let X: { id: string };
let label: Record<string, string> = {};
let universe = new Set<string>();

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  // Test-only probe: the server-built actor of a bearer, for the twin comparison.
  app.get(ACTOR_PROBE, authMiddleware, (req: any, res: any) => { res.json({ actor: actorFromRequest(req) }); });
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
const leakedOf = (read: string[]): string => read.filter((name) => HIDDEN.includes(name)).sort().join(',');

async function human(name: string, role: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`arg-${name}-${tag()}`, `ARG ${name}`, role],
  )).rows[0].id);
}
async function connector(parentId: string, objects: unknown = 'parent'): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'agent report guard fixture', $3::jsonb) RETURNING id`,
    [`arg-conn-${tag()}`, parentId, JSON.stringify({ scopes: 'parent', objects })],
  )).rows[0].id);
}
const readAll = (resourceType: string): unknown => ({ resourceType, selectorForm: 'all-of-type', selectorIds: [], verbs: ['read'] });
/** An Agent bound by SQL: no mint path binds an Agent to a Task its parent cannot read. */
async function sqlAgent(parentId: string, taskId: string): Promise<string> {
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
    [`arg-agent-${tag()}`, parentId, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
}
async function session(principalId: string): Promise<Headers> {
  return { Cookie: `${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({ principalId })).token}` };
}
async function bearer(principalId: string, accountId: string): Promise<Headers> {
  const credential = await principalService.issueCredential(
    { principalId, scopes: READ_SCOPES, transport: 'any' },
    { principalId: accountId, handle: 'arg-fixture', authMethod: 'system' },
  );
  return { Authorization: `Bearer ${credential.fullKey}` };
}

async function listRead(headers: Headers, query = ''): Promise<string[]> {
  const answer = await call(headers, 'GET', `/reports?limit=100${query}`);
  if (answer.status !== 200) throw new Error(`GET /reports answered ${answer.status}`);
  return names(answer.json.reports.map((report: any) => String(report.id)));
}
async function pointRead(headers: Headers, which: string[] = Object.keys(R)): Promise<string[]> {
  const read: string[] = [];
  for (const name of which) {
    if ((await call(headers, 'GET', `/reports/${R[name]}`)).status === 200) read.push(name);
  }
  return read.sort();
}

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;

  P.owner = await human('owner', 'user');
  P.root = await human('root', 'admin');
  P.A = await human('parent', 'user');
  P.noacc = await human('noacc', 'user');
  P.connA = await connector(P.A);
  P.connOwner = await connector(P.owner);
  H.owner = await session(P.owner);
  H.root = await session(P.root);
  H.A = await session(P.A);
  H.noacc = await session(P.noacc);

  const post = async (path: string, body: unknown, key: string): Promise<any> => {
    const answer = await call(H.owner, 'POST', path, body);
    must(answer, 201);
    return answer.json[key];
  };
  X = await post('/projects', { name: `ARG X ${RUN}`, is_hidden: true }, 'project');
  const Y = await post('/projects', { name: `ARG Y ${RUN}`, is_hidden: true }, 'project');
  const Z = await post('/projects', { name: `ARG Z ${RUN}`, is_hidden: true }, 'project');
  for (const project of [X, Y]) {
    must(await call(H.owner, 'POST', `/object-access/project/${project.id}/grants`, {
      upserts: [{ subjectType: 'account', subjectId: P.A, role: 'user' }],
    }), 200);
  }
  const xConf = await post('/phases', { projectId: X.id, name: `ARG X confidential ${RUN}` }, 'phase');
  must(await call(H.owner, 'PATCH', `/phases/${xConf.id}/access`, { restricted: true, reason: 'agent report guard fixture', revision: xConf.revision }), 200);
  const task = async (title: string, project: string, phaseId?: string, restricted = false): Promise<string> => {
    const created = await post('/tasks', { title: `ARG ${title} ${RUN}`, project, ...(phaseId ? { phaseId } : {}) }, 'task');
    if (restricted) must(await call(H.owner, 'PATCH', `/tasks/${created.id}/access`, { restricted: true, reason: 'agent report guard fixture' }), 200);
    return String(created.id);
  };
  T.xHub = await task('x-hub', X.id);
  T.xRestr = await task('x-restricted', X.id, undefined, true);
  T.xInConf = await task('x-in-confidential-phase', X.id, xConf.id);
  T.yRestr = await task('y-restricted', Y.id, undefined, true);
  T.zOpen = await task('z-open', Z.id);

  const report = async (name: string, projectId: string | null, visibility: string, taskIds: string[], sourceTaskId: string | null): Promise<void> => {
    R[name] = String((await pool.query(
      `INSERT INTO reports (title, content, author, author_principal_id, project_id, visibility, task_ids, source_task_id, origin, status)
       VALUES ($1, 'agent report guard fixture', 'owner', $2, $3, $4, $5::uuid[], $6, 'api', 'active') RETURNING id`,
      [`${RUN} ${name}`, P.owner, projectId, visibility, taskIds, sourceTaskId],
    )).rows[0].id);
  };
  await report('X.unlinked', X.id, 'default', [], null);
  await report('X.src=hub', X.id, 'default', [], T.xHub);
  await report('X.src=xRestr', X.id, 'default', [], T.xRestr);
  await report('X.arr=xRestr', X.id, 'default', [T.xRestr], null);
  await report('X.ref=xRestr', X.id, 'default', [], null);
  await pool.query(
    `INSERT INTO task_references (task_id, kind, target_id, target_uri, label, metadata, created_by_principal_id)
     VALUES ($1, 'report', $2, $3, 'linked', '{}'::jsonb, $4)`,
    [T.xRestr, R['X.ref=xRestr'], `/reports/${R['X.ref=xRestr']}`, P.owner],
  );
  await report('X.src=xInConf', X.id, 'default', [], T.xInConf);
  await report('X.src=yRestr', X.id, 'default', [], T.yRestr);
  await report('X.src=hub+arr=xRestr', X.id, 'default', [T.xRestr], T.xHub);
  await report('X.private.src=hub', X.id, 'private', [], T.xHub);
  await report(BOTH, X.id, 'default', [T.xHub, T.xRestr], null);
  await report('Y.unlinked', Y.id, 'default', [], null);
  await report('Y.src=yRestr', Y.id, 'default', [], T.yRestr);
  await report('Y.src=hub', Y.id, 'default', [], T.xHub);
  await report('Z.unlinked', Z.id, 'default', [], null);
  await report('Z.src=zOpen', Z.id, 'default', [], T.zOpen);
  await report('none.shared.src=xRestr', null, 'shared', [], T.xRestr);
  await report('none.shared.src=hub', null, 'shared', [], T.xHub);
  await report('none.shared.src=hub+arr=xRestr', null, 'shared', [T.xRestr], T.xHub);
  await report('none.shared.unlinked', null, 'shared', [], null);
  label = Object.fromEntries(Object.entries(R).map(([name, id]) => [id, name]));
  universe = new Set(Object.values(R));

  // Agent S: minted by A through the real step-up and session-mint routes on the open Task.
  const stepUp = await stepUpService.mint(P.A, 'agent.mint', T.xHub, 'password');
  const minted = await call({ ...H.A, 'Idempotency-Key': crypto.randomUUID() }, 'POST', '/delegation/agent-mints', {
    targetTaskId: T.xHub, requestedScopes: READ_SCOPES, stepUpToken: stepUp.token,
  });
  must(minted, 201);
  P.agentS = String(minted.json.pack.principalId);
  H.agentS = { Authorization: `Bearer ${minted.json.pack.secretOnce}` };
  H.connA = await bearer(P.connA, P.A);
  P.agentRestr = await sqlAgent(P.connA, T.xRestr);
  H.agentRestr = await bearer(P.agentRestr, P.A);
  // A delegation chain is live only while every link holds a live credential.
  H.connOwner = await bearer(P.connOwner, P.owner);
  P.agentOwner = await sqlAgent(P.connOwner, T.xHub);
  H.agentOwner = await bearer(P.agentOwner, P.owner);
  // Row 2086782: three-link chains, Account -> Connector -> Agent on xHub.
  // connNarrow (under A) reads Tasks only: no X Report at all.
  // connTaskless (under the owner) reads Projects and Reports but no Task, so
  // it cannot read the restricted Tasks its Account reads.
  // connRootNarrow (under the admin) reads Tasks only.
  // connA and connRoot carry own() `parent`: equal to their Accounts.
  P.connNarrow = await connector(P.A, [readAll('task')]);
  P.connTaskless = await connector(P.owner, [readAll('project'), readAll('report')]);
  P.connRootNarrow = await connector(P.root, [readAll('task')]);
  P.connRoot = await connector(P.root);
  for (const [conn, account] of [['connNarrow', 'A'], ['connTaskless', 'owner'], ['connRootNarrow', 'root'], ['connRoot', 'root']]) {
    H[conn] = await bearer(P[conn], P[account]);
  }
  for (const [agent, parent, account] of [
    ['agentNarrow', 'connNarrow', 'A'], ['agentTaskless', 'connTaskless', 'owner'], ['agentRootNarrow', 'connRootNarrow', 'root'],
    ['agentConnA', 'connA', 'A'], ['agentRootConn', 'connRoot', 'root'], ['agentRootDirect', 'root', 'root'],
  ]) {
    P[agent] = await sqlAgent(P[parent], T.xHub);
    H[agent] = await bearer(P[agent], P[account]);
  }
  for (const who of ['agentS', 'agentRestr', 'agentOwner', ...CHAIN_AGENTS]) {
    const bootstrap = await mcp(H[who], 'relayhall_brief_compile', { session: true });
    if (bootstrap.isError) throw new Error(`fixture: ${who} bootstrap refused: ${bootstrap.text.slice(0, 200)}`);
  }

  // Anchor: the six are refused to A, and only by the restricted-link guard
  // (A reads the open X Reports beside them), so the fixture cannot be vacuous.
  expect(await pointRead(H.A, [...HIDDEN, ...PARENT_READS_IN_X])).toEqual(PARENT_READS_IN_X);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('an Agent never reads a Report its parent Account is refused (row 2086774)', () => {
  test('REST list: the bound Agent lists none of the six', async () => {
    expect(`list leaked: ${leakedOf(await listRead(H.agentS))}`).toBe('list leaked: ');
  });

  test('REST search: the bound Agent finds none of the six', async () => {
    expect(`search leaked: ${leakedOf(await listRead(H.agentS, `&q=${RUN}`))}`).toBe('search leaked: ');
  });

  test('REST count: the dashboard Report count counts none of the six', async () => {
    const summary = await call(H.agentS, 'GET', '/dashboard/summary');
    expect(summary.status).toBe(200);
    const listed = (await call(H.agentS, 'GET', '/reports?limit=100')).json.reports.map((report: any) => String(report.id));
    const listedOutsideTheSix = listed.filter((id: string) => !HIDDEN.includes(label[id])).length;
    expect(`hidden counted: ${Number(summary.json.summary.reportCount) - listedOutsideTheSix}`).toBe('hidden counted: 0');
  });

  test('REST point read: every one of the six answers the bound Agent 404', async () => {
    expect(`point leaked: ${leakedOf(await pointRead(H.agentS, HIDDEN))}`).toBe('point leaked: ');
  });

  test('Project Brief: the bound Agent\'s Brief of its Project cites none of the six', async () => {
    const brief = await call(H.agentS, 'POST', `/projects/${X.id}/brief`, {});
    expect(brief.status).toBe(200);
    expect(`project brief leaked: ${leakedOf(idsIn(String(brief.json?.brief ?? brief.text)))}`).toBe('project brief leaked: ');
  });

  test('MCP relayhall_report_search: the bound Agent finds none of the six', async () => {
    const found = await mcp(H.agentS, 'relayhall_report_search', { q: RUN, limit: 50, response_format: 'detailed' });
    expect(found.isError).toBe(false);
    expect(`mcp search leaked: ${leakedOf(idsIn(found.text))}`).toBe('mcp search leaked: ');
  });

  test('MCP relayhall_report_get: every one of the six is refused to the bound Agent', async () => {
    const got: string[] = [];
    for (const name of HIDDEN) {
      if (!(await mcp(H.agentS, 'relayhall_report_get', { reportId: R[name] })).isError) got.push(name);
    }
    expect(`mcp get leaked: ${got.sort().join(',')}`).toBe('mcp get leaked: ');
  });

  // The bound Task's OWN links follow the parent's guard too: an Agent bound to
  // the restricted Task its parent cannot read does not read that Task's
  // Reports (nor the other four) on the Report surfaces. Its Task-scoped
  // surfaces (`/tasks/{id}/reports`, the session Brief) are the bound-Task arm's
  // and are not changed here; no mint path produces this Agent.
  test('an Agent bound to a restricted Task its parent cannot read does not read that Task\'s Reports either', async () => {
    const listed = await listRead(H.agentRestr, `&q=${RUN}`);
    const pointed = await pointRead(H.agentRestr, HIDDEN);
    expect(`restricted-bound leaked: ${leakedOf([...new Set([...listed, ...pointed])])}`).toBe('restricted-bound leaked: ');
    expect(listed.filter((name) => name.startsWith('X.'))).toEqual(PARENT_READS_IN_X);
  });
});

// The Task-scoped surfaces (a Task's Report list, its Brief, the session Brief)
// read a Task's linked Reports through the SAME Report read predicate, so they
// leaked through the bound-task-context arm too and close with it.
describe('Task-scoped surfaces carry nothing the parent Account is refused', () => {
  const refusedToParent = async (): Promise<string[]> => {
    const parentReads = await pointRead(H.A);
    return Object.keys(R).filter((name) => !parentReads.includes(name));
  };
  const leakedTo = (cited: string[], refused: string[]): string => [...new Set(cited)].filter((name) => refused.includes(name)).sort().join(',');

  test("GET /tasks/{id}/reports: the bound Task's Report list cites nothing the parent is refused", async () => {
    const root = await call(H.root, 'GET', `/tasks/${T.xHub}/reports?limit=50`);
    expect(idsIn(JSON.stringify(root.json))).toContain(BOTH);
    const refused = await refusedToParent();
    const agent = await call(H.agentS, 'GET', `/tasks/${T.xHub}/reports?limit=50`);
    expect(agent.status).toBe(200);
    const restricted = await call(H.agentRestr, 'GET', `/tasks/${T.xRestr}/reports?limit=50`);
    const restrictedCited = restricted.status === 200 ? idsIn(JSON.stringify(restricted.json)) : [];
    expect(`task reports leaked: ${leakedTo([...idsIn(JSON.stringify(agent.json)), ...restrictedCited], refused)}`).toBe('task reports leaked: ');
  });

  test("MCP relayhall_task_report_list: the bound Task's Report list cites nothing the parent is refused", async () => {
    const refused = await refusedToParent();
    const listed = await mcp(H.agentS, 'relayhall_task_report_list', { task: T.xHub, limit: 50, response_format: 'detailed' });
    const restricted = await mcp(H.agentRestr, 'relayhall_task_report_list', { task: T.xRestr, limit: 50, response_format: 'detailed' });
    const cited = [...(listed.isError ? [] : idsIn(listed.text)), ...(restricted.isError ? [] : idsIn(restricted.text))];
    expect(`mcp task reports leaked: ${leakedTo(cited, refused)}`).toBe('mcp task reports leaked: ');
  });

  test("brief_compile (task and session): the bound Agent's Briefs cite nothing the parent is refused", async () => {
    const refused = await refusedToParent();
    const cited: string[] = [];
    const taskBrief = await mcp(H.agentS, 'relayhall_brief_compile', { taskId: T.xHub, response_format: 'detailed' });
    expect(taskBrief.isError).toBe(false);
    cited.push(...idsIn(taskBrief.text));
    const restTaskBrief = await call(H.agentS, 'POST', `/tasks/${T.xHub}/brief`, {});
    cited.push(...idsIn(String(restTaskBrief.json?.brief ?? restTaskBrief.text)));
    for (const who of ['agentS', 'agentRestr']) {
      const sessionBrief = await mcp(H[who], 'relayhall_brief_compile', { session: true });
      expect(sessionBrief.isError).toBe(false);
      cited.push(...idsIn(sessionBrief.text));
    }
    expect(`briefs leaked: ${leakedTo([...new Set(cited)], refused)}`).toBe('briefs leaked: ');
  });
});

describe('controls: what the guard must not take away', () => {
  test('the bound Agent still reads the Reports of its Project that its parent reads', async () => {
    const inX = (read: string[]): string[] => read.filter((name) => name.startsWith('X.') && !HIDDEN.includes(name) && name !== BOTH);
    expect(inX(await listRead(H.agentS))).toEqual(PARENT_READS_IN_X);
    expect(inX(await listRead(H.agentS, `&q=${RUN}`))).toEqual(PARENT_READS_IN_X);
    expect(await pointRead(H.agentS, PARENT_READS_IN_X)).toEqual(PARENT_READS_IN_X);
    const found = await mcp(H.agentS, 'relayhall_report_search', { q: RUN, limit: 50, response_format: 'detailed' });
    expect(inX(idsIn(found.text))).toEqual(PARENT_READS_IN_X);
  });

  test('an Agent whose parent reads the restricted Tasks still reads all six (the guard is the parent\'s)', async () => {
    expect(await pointRead(H.agentOwner, HIDDEN)).toEqual([...HIDDEN].sort());
    expect((await listRead(H.agentOwner, `&q=${RUN}`)).filter((name) => HIDDEN.includes(name))).toEqual([...HIDDEN].sort());
  });

  test('root, the parent, its Connector and a no-access Account read exactly what they read before', async () => {
    const everything = Object.keys(R).sort();
    const parentReads = ['X.private.src=hub', 'X.src=hub', 'X.unlinked', 'Y.src=hub', 'Y.unlinked', 'none.shared.src=hub', 'none.shared.unlinked'];
    const anyoneReads = ['none.shared.src=hub', 'none.shared.unlinked'];
    for (const [who, expected] of [['root', everything], ['A', parentReads], ['connA', parentReads], ['noacc', anyoneReads]] as Array<[string, string[]]>) {
      expect({ who, point: await pointRead(H[who]) }).toEqual({ who, point: expected });
      expect({ who, search: await listRead(H[who], `&q=${RUN}`) }).toEqual({ who, search: expected });
    }
  });
});

describe('the in-memory twin decides as the SQL arm does', () => {
  // The twin is fed what the SQL arm reads: the Report row, the bound Task's
  // Project and every linked Task as a resolved Task resource. A's Project role
  // is a Project read the in-memory evaluator cannot see, so it is handed to
  // the twin as the equivalent Project read grant.
  async function twinInputs(who: string): Promise<{ actor: any; grants: any[]; resources: Record<string, any> }> {
    const probe = await call(H[who], 'GET', ACTOR_PROBE);
    expect(probe.status).toBe(200);
    expect(probe.json.actor.delegation.links[0].kind).toBe('agent');
    const resolve = (type: string, id: string): Promise<any> => (authorizationRepository as any).resolve(type, id);
    const resources: Record<string, any> = {};
    for (const [name, id] of Object.entries(R)) {
      const linked = (await pool.query(
        `SELECT source_task_id AS task_id FROM reports WHERE id = $1 AND source_task_id IS NOT NULL
         UNION SELECT unnest(task_ids) FROM reports WHERE id = $1
         UNION SELECT task_id FROM task_references WHERE kind = 'report' AND target_id = $1 AND unlinked_at IS NULL`,
        [id],
      )).rows.map((row: any) => String(row.task_id)) as string[];
      resources[name] = {
        ...(await resolve('report', id)),
        boundTaskProjectId: X.id,
        linkedTasks: await Promise.all(linked.map((taskId) => resolve('task', taskId))),
      };
    }
    return { actor: probe.json.actor, grants: [{ resourceType: 'project', resourceId: X.id, verb: 'read' }], resources };
  }

  test('the twin conceals the six from the bound Agent, and admits nothing when it is not told the links', async () => {
    const { actor, grants, resources } = await twinInputs('agentS');
    const twinReads = Object.keys(resources).filter((name) => authorizationService.authorizeResource(actor, 'read', resources[name], grants).allowed);
    expect(`twin leaked: ${leakedOf(twinReads)}`).toBe('twin leaked: ');
    expect(twinReads.sort()).toEqual(PARENT_READS_IN_X);
    const { linkedTasks: _untold, ...untold } = resources['X.unlinked'];
    expect(authorizationService.authorizeResource(actor, 'read', untold, grants).allowed).toBe(false);
  });

  // The twin is the `bound-task-context` arm alone: it governs the Reports
  // placed in the bound Task's Project, and on the delegated plane it decides
  // nothing else in memory (everything else falls through to SQL).
  test('for every Report in the bound Project and three bound Agents, the twin and SQL agree', async () => {
    const disagreements: string[] = [];
    for (const who of ['agentS', 'agentRestr', 'agentOwner']) {
      const { actor, grants, resources } = await twinInputs(who);
      const sqlAllowed: Set<string> = await authorizationRepository.authorizedIds(actor, 'report', Object.values(R), 'read');
      for (const [name, resource] of Object.entries(resources)) {
        if (!name.startsWith('X.')) continue;
        const twin = authorizationService.authorizeResource(actor, 'read', resource, grants).allowed;
        const sql = sqlAllowed.has(R[name]);
        if (twin !== sql) disagreements.push(`${who} ${name}: twin ${twin} sql ${sql}`);
      }
    }
    expect(`disagreements: ${disagreements.join('; ')}`).toBe('disagreements: ');
  });
});

// ── Row 2086782: own ∩ parent across the WHOLE chain ──
// The arm bounded a bound Agent by its root Account only, so an Agent minted
// under a narrower Connector read what the Connector cannot. Each intermediate
// link now applies the same two gates as the Account, built for that link's
// own authority (its own() over its parent): Project readability and the
// restricted-link guard.
const COUNT_MISMATCH = 'X.count-beyond-list';
const inX = (read: string[]): string[] => [...new Set(read)].filter((name) => name.startsWith('X.')).sort();
const X_NAMES = (): string[] => Object.keys(R).filter((name) => name.startsWith('X.')).sort();
/** Every Report surface this suite measures, as the X Reports each cites to one Agent bound to xHub. */
async function xReadsBySurface(who: string): Promise<Array<[string, string[]]>> {
  const out: Array<[string, string[]]> = [];
  out.push(['list', inX(await listRead(H[who]))]);
  out.push(['search', inX(await listRead(H[who], `&q=${RUN}`))]);
  const summary = await call(H[who], 'GET', '/dashboard/summary');
  expect(summary.status).toBe(200);
  // Every page of the list: a shared database holds other suites' Reports too.
  const listedIds: string[] = [];
  for (let offset = 0; offset < 10_000; offset += 100) {
    const page = (await call(H[who], 'GET', `/reports?limit=100&offset=${offset}`)).json.reports.map((report: any) => String(report.id));
    listedIds.push(...page);
    if (page.length < 100) break;
  }
  // The count cannot name what it counts: it is the listed X Reports, plus a
  // marker (always refused) when it counts Reports the full list does not show.
  const listedInX = inX(names(listedIds));
  out.push(['count', Number(summary.json.summary.reportCount) === new Set(listedIds).size ? listedInX : [...listedInX, COUNT_MISMATCH]]);
  out.push(['point', await pointRead(H[who], X_NAMES())]);
  const projectBrief = await call(H[who], 'POST', `/projects/${X.id}/brief`, {});
  out.push(['projectBrief', inX(idsIn(String(projectBrief.json?.brief ?? projectBrief.text)))]);
  const found = await mcp(H[who], 'relayhall_report_search', { q: RUN, limit: 50, response_format: 'detailed' });
  out.push(['mcpSearch', found.isError ? [] : inX(idsIn(found.text))]);
  const got: string[] = [];
  for (const name of X_NAMES()) {
    if (!(await mcp(H[who], 'relayhall_report_get', { reportId: R[name] })).isError) got.push(name);
  }
  out.push(['mcpGet', got.sort()]);
  const taskReports = await call(H[who], 'GET', `/tasks/${T.xHub}/reports?limit=50`);
  out.push(['taskReports', taskReports.status === 200 ? inX(idsIn(JSON.stringify(taskReports.json))) : []]);
  const taskReportList = await mcp(H[who], 'relayhall_task_report_list', { task: T.xHub, limit: 50, response_format: 'detailed' });
  out.push(['mcpTaskReportList', taskReportList.isError ? [] : inX(idsIn(taskReportList.text))]);
  const taskBrief = await mcp(H[who], 'relayhall_brief_compile', { taskId: T.xHub, response_format: 'detailed' });
  out.push(['mcpTaskBrief', taskBrief.isError ? [] : inX(idsIn(taskBrief.text))]);
  const restTaskBrief = await call(H[who], 'POST', `/tasks/${T.xHub}/brief`, {});
  out.push(['restTaskBrief', inX(idsIn(String(restTaskBrief.json?.brief ?? restTaskBrief.text)))]);
  const sessionBrief = await mcp(H[who], 'relayhall_brief_compile', { session: true });
  out.push(['mcpSessionBrief', sessionBrief.isError ? [] : inX(idsIn(sessionBrief.text))]);
  return out;
}
const leaksOf = (surfaces: Array<[string, string[]]>, refused: (name: string) => boolean): string => surfaces
  .map(([surface, read]) => [surface, read.filter((name) => name === COUNT_MISMATCH || refused(name))] as [string, string[]])
  .filter(([, read]) => read.length > 0)
  .map(([surface, read]) => `${surface}=${read.join(',')}`)
  .join('; ');
const RESTRICTED_TASKS = (): string[] => [T.xRestr, T.xInConf, T.yRestr];

describe('every intermediate Connector bounds its Agent, not the Account alone (row 2086782)', () => {
  test("an Agent under a Connector that reads none of its Project's Reports reads none on any surface", async () => {
    // Anchor: the Connector reads no X Report, while its Account reads two.
    expect(await pointRead(H.connNarrow, X_NAMES())).toEqual([]);
    expect(await pointRead(H.A, X_NAMES())).toEqual(PARENT_READS_IN_X);
    expect(`narrow leaked: ${leaksOf(await xReadsBySurface('agentNarrow'), () => true)}`).toBe('narrow leaked: ');
  });

  test('an Agent under a Connector that cannot read the restricted Tasks reads none of their Reports on any surface', async () => {
    // Anchor: the Account reads the restricted Tasks; its Connector does not.
    for (const task of RESTRICTED_TASKS()) {
      expect({ task, account: (await call(H.owner, 'GET', `/tasks/${task}`)).status }).toEqual({ task, account: 200 });
      expect({ task, connector: (await call(H.connTaskless, 'GET', `/tasks/${task}`)).status }).toEqual({ task, connector: 404 });
    }
    const surfaces = await xReadsBySurface('agentTaskless');
    expect(`taskless leaked: ${leaksOf(surfaces, (name) => RESTRICTED_LINKED_IN_X.includes(name))}`).toBe('taskless leaked: ');
    // The Connector's guard is not a blanket refusal: the open X Reports stay.
    expect(Object.fromEntries(surfaces).list).toEqual(PARENT_READS_IN_X);
  });

  test("an admin Account's narrower Connector bounds its Agent as well", async () => {
    expect(await pointRead(H.connRootNarrow, X_NAMES())).toEqual([]);
    expect(`admin-narrow leaked: ${leaksOf(await xReadsBySurface('agentRootNarrow'), () => true)}`).toBe('admin-narrow leaked: ');
  });
});

describe('chain controls: what the per-link bound must not take away (row 2086782)', () => {
  test('Account -> Agent with no Connector is unchanged', async () => {
    const surfaces = Object.fromEntries(await xReadsBySurface('agentS'));
    for (const surface of ['list', 'search', 'point', 'mcpSearch', 'mcpGet']) {
      expect({ surface, read: surfaces[surface] }).toEqual({ surface, read: PARENT_READS_IN_X });
    }
  });

  test("a Connector equal to its Account changes nothing: its Agent reads in X what the Account's direct Agent reads", async () => {
    const direct = Object.fromEntries(await xReadsBySurface('agentS'));
    const viaConnector = Object.fromEntries(await xReadsBySurface('agentConnA'));
    for (const surface of ['list', 'search', 'count', 'point', 'projectBrief', 'mcpSearch', 'mcpGet', 'taskReports', 'mcpTaskReportList', 'mcpTaskBrief', 'restTaskBrief']) {
      expect({ surface, read: viaConnector[surface] }).toEqual({ surface, read: direct[surface] });
    }
  });

  // Amendment E1006: the label no longer narrows the bound Task's Project, so
  // an admin parent's Agent reads every X Report, the private one included.
  test('admin parents behave as before: through an equal Connector or directly, the Agent reads every X Report', async () => {
    const open = X_NAMES();
    for (const who of ['agentRootConn', 'agentRootDirect']) {
      const surfaces = Object.fromEntries(await xReadsBySurface(who));
      for (const surface of ['list', 'search', 'point', 'mcpSearch', 'mcpGet']) {
        expect({ who, surface, read: surfaces[surface] }).toEqual({ who, surface, read: open });
      }
    }
  });
});

describe('the in-memory twin bounds by every link as the SQL arm does (row 2086782)', () => {
  async function twinOf(who: string): Promise<{ actor: any; grants: any[]; resources: Record<string, any> }> {
    const probe = await call(H[who], 'GET', ACTOR_PROBE);
    expect(probe.status).toBe(200);
    const resolve = (type: string, id: string): Promise<any> => (authorizationRepository as any).resolve(type, id);
    const resources: Record<string, any> = {};
    for (const name of X_NAMES()) {
      const id = R[name];
      const linked = (await pool.query(
        `SELECT source_task_id AS task_id FROM reports WHERE id = $1 AND source_task_id IS NOT NULL
         UNION SELECT unnest(task_ids) FROM reports WHERE id = $1
         UNION SELECT task_id FROM task_references WHERE kind = 'report' AND target_id = $1 AND unlinked_at IS NULL`,
        [id],
      )).rows.map((row: any) => String(row.task_id)) as string[];
      resources[name] = {
        ...(await resolve('report', id)),
        boundTaskProjectId: X.id,
        linkedTasks: await Promise.all(linked.map((taskId) => resolve('task', taskId))),
      };
    }
    return { actor: probe.json.actor, grants: [{ resourceType: 'project', resourceId: X.id, verb: 'read' }], resources };
  }

  test("the twin admits nothing a narrower Connector's authority refuses", async () => {
    const leaks: string[] = [];
    for (const [who, refused] of [
      ['agentNarrow', X_NAMES()], ['agentTaskless', RESTRICTED_LINKED_IN_X], ['agentRootNarrow', X_NAMES()],
    ] as Array<[string, string[]]>) {
      const { actor, grants, resources } = await twinOf(who);
      expect(actor.delegation.links.length).toBe(3);
      const read = Object.keys(resources).filter((name) => refused.includes(name)
        && authorizationService.authorizeResource(actor, 'read', resources[name], grants).allowed);
      if (read.length) leaks.push(`${who}:${read.sort().join(',')}`);
    }
    expect(`chain twin leaked: ${leaks.join('; ')}`).toBe('chain twin leaked: ');
  });

  test('for every Report in the bound Project and every chain Agent, the twin and SQL agree', async () => {
    const disagreements: string[] = [];
    for (const who of CHAIN_AGENTS) {
      const { actor, grants, resources } = await twinOf(who);
      const sqlAllowed: Set<string> = await authorizationRepository.authorizedIds(actor, 'report', Object.values(R), 'read');
      for (const [name, resource] of Object.entries(resources)) {
        const twin = authorizationService.authorizeResource(actor, 'read', resource, grants).allowed;
        if (twin !== sqlAllowed.has(R[name])) disagreements.push(`${who} ${name}: twin ${twin} sql ${sqlAllowed.has(R[name])}`);
      }
    }
    expect(`chain disagreements: ${disagreements.join('; ')}`).toBe('chain disagreements: ');
  });
});
