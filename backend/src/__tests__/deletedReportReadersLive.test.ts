/**
 * Card e48fff86 (owner ruling E1247, "A, owner and admins"): A SOFT-DELETED
 * REPORT ANSWERS ONLY ITS OWNER AND ADMINISTRATORS.
 *
 * Owner is the EXISTING Report owner arm: the author or the account owner
 * equal to the caller (on a delegated chain, equal to its Account link).
 * Administrators are the existing administrator admission. Everyone else -
 * a former reader through a grant, a Task role, a Project read or the Task
 * evidence arm - gets EXACTLY what a Report that never existed gives, with or
 * without `include_deleted`, on every plane.
 *
 * THE PROPERTY (paired, byte-identical): for each former reader, every answer
 * of the battery below is the same BYTES while the Report is soft-deleted as
 * after its row is destroyed (the never-existed oracle: the same id, the same
 * links and feed rows, only the Report row gone), and every point read of the
 * deleted id is the same bytes as a point read of an id that never existed.
 * The battery: REST point read with and without include_deleted, the Reports
 * list and its counts under four filters, the Task's Report list and links,
 * object access, the Access map (why), the Access Explorer, the authority
 * preview, the event feed, the Timeline, a PATCH and a report.delete filing on
 * the id; MCP report get/search, Task Report list/links, object access, why
 * and preview; CLI report get, report list and task-reports.
 *
 * Positive controls: before the delete every former reader reads the Report
 * (each admission basis is real); after it, the author, the account owner and
 * an administrator still read it with include_deleted, by session and (owner
 * and account owner) through a Connector of theirs.
 *
 * Both soft-delete paths: the direct DELETE and an approved report.delete
 * change request.
 *
 * Owner ruling E1252 ("Yes, Account counts"), for READ only: the Account
 * behind the Connector or Agent that wrote the Report also counts as owner.
 * Two more worlds have a Connector and an Agent as the author; the Agent is
 * terminated (and its credential revoked) after the delete, and its Account
 * still reads. Their former readers (other Accounts) get the never-existed
 * answer like every other former reader.
 *
 * It connects to `RELAYHALL_TEST_DB_URL` and FAILS (never skips) without it.
 * Writes to a DISPOSABLE database only. Runs inside `npm run test:list-parity`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the deleted Report readers drill measures stored rows, so it never skips. '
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
  throw new Error('The deleted Report readers drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  // Rule 5 (Project read) is one of the four admission bases under test.
  RELAYHALL_REPORTS_PROJECT_ACCESS: 'on',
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
const { stepUpService } = require('../services/StepUpService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(600_000);

const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const SYSTEM_ACTOR = { handle: 'deleted-report-readers-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(6).toString('hex');
const RUN = `drr${tag()}`;
const CONNECTOR_SCOPES = ['reports:read', 'tasks:read', 'projects:read', 'phases:read', 'principals:read'];

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }
interface Reader { basis: string; session: Caller; connector: Caller }
type AuthorKind = 'account' | 'connector' | 'agent';
interface World {
  path: 'direct' | 'change-request';
  authorKind: AuthorKind;
  /** The principal written as the Report's author: the Account itself, or its Connector or Agent. */
  authorPrincipalId: string;
  reportId: string; taskId: string; projectId: string;
  author: Caller; accountOwner: Caller; authorConnector: Caller; accountOwnerConnector: Caller;
  readers: Reader[];
}

let server: http.Server;
let origin = '';
let ADMIN: Caller;

async function call(who: Caller, routePath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = { ...who.headers };
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = `drr-${crypto.randomUUID()}`;
  }
  const response = await fetch(`${origin}${routePath}`, {
    method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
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

/** Read instants (`generatedAt`, `asOf`, `serverTime`) are the only fields no fixture can hold still. */
const withoutReadInstant = (text: string): string => text
  .replace(/("(?:generatedAt|asOf|serverTime|evaluatedAt|now)"\s*:\s*)"[^"]*"/g, '$1"<instant>"');

async function account(role: string): Promise<string> {
  const handle = `drr-account-${tag()}`;
  return String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0].id);
}

async function sessionCaller(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorCaller(label: string, accountId: string): Promise<Caller> {
  const handle = `drr-connector-${tag()}`;
  const principalId = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'deleted report readers connector', $3::jsonb) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes: CONNECTOR_SCOPES, transport: 'any' }, SYSTEM_ACTOR);
  const caller = { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
  const brief = await mcp(issued.fullKey, 'relayhall_brief_compile', { session: true });
  expect(brief.isError).toBe(false);
  return caller;
}

async function grant(grantee: string, type: string, id: string, verb: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, $2, $3, $4) ON CONFLICT DO NOTHING`, [grantee, type, id, verb]);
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

/**
 * One Report, admitted to four former readers by four different arms:
 *  - grant:          an exact `report` read grant;
 *  - task-role:      the Shepherd of the Task that references the Report
 *                    (the Task-role audience, rule 3);
 *  - project-read:   a `project` read grant on the Report's private Project
 *                    (rule 5, Reports follow Projects);
 *  - task-evidence:  the Assignee of the Report's source Task (origin
 *                    `task-report`, referenced by its author).
 * The author and the account owner are different people. The Report is the
 * Task's progress Report, so it is evidence of record: the administrator is
 * the Task's Verifier, which gives it E767 standing on the linked Task to
 * delete it directly and to decide the author's change request.
 */
async function world(pathName: World['path'], authorKind: AuthorKind): Promise<World> {
  const authorId = await account('user');
  const accountOwnerId = await account('user');
  const author = await sessionCaller(`${pathName} ${authorKind} author Account`, authorId);
  const accountOwner = await sessionCaller(`${pathName} account owner`, accountOwnerId);
  const projectId = String((await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
    [`drr-${pathName}-${RUN}`, authorId])).rows[0].id);
  const ids = { grant: await account('user'), taskRole: await account('user'), projectRead: await account('user'), taskEvidence: await account('user') };
  const taskId = String((await pool.query(
    `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, owner_principal_id,
                        shepherd_principal_id, verifier_principal_id, account_owner_principal_id)
     VALUES ($1, 'deleted report readers fixture', 'todo', 'private', $2, $3, $4, $5, $6, $3) RETURNING id`,
    [`drr task ${pathName} ${RUN}`, projectId, authorId, ids.taskEvidence, ids.taskRole, ADMIN.principalId])).rows[0].id);
  // E1252: the principal written as author. A Connector of the Account, or an
  // Agent under that Connector bound to the Task (the chain Agent -> Connector
  // -> Account by parent_principal_id).
  let authorPrincipalId = authorId;
  if (authorKind !== 'account') {
    authorPrincipalId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
       VALUES ('service', $1, $1, 'active', $2, 'deleted report author connector', $3::jsonb) RETURNING id`,
      [`drr-author-connector-${tag()}`, authorId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
  }
  if (authorKind === 'agent') {
    authorPrincipalId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
       VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
      [`drr-author-agent-${tag()}`, authorPrincipalId, taskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
    await principalService.issueCredential({ principalId: authorPrincipalId, scopes: CONNECTOR_SCOPES, transport: 'any' }, SYSTEM_ACTOR);
  }
  const reportId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO reports (id, title, content, summary, project_id, task_ids, author, author_actor_id, author_principal_id,
                          account_owner_principal_id, origin, source_task_id, visibility, tags)
     VALUES ($1, $2, $3, 'drr summary', $4, ARRAY[$5]::uuid[], $6, $7::text, $7::uuid, $8, 'task-report', $5, 'private', ARRAY[$9]::text[])`,
    [reportId, `drr ${pathName} ${authorKind} report ${RUN}`, `${RUN} body`, projectId, taskId, `drr-author-${pathName}`, authorPrincipalId, accountOwnerId, RUN]);
  await pool.query(
    `INSERT INTO task_references (task_id, kind, target_id, label, created_by_principal_id)
     VALUES ($1, 'report', $2, 'drr evidence', $3)`, [taskId, reportId, authorPrincipalId]);
  await grant(ids.grant, 'report', reportId, 'read');
  await grant(ids.projectRead, 'project', projectId, 'read');
  const readers: Reader[] = [];
  for (const [basis, principalId] of [['grant', ids.grant], ['task-role', ids.taskRole],
    ['project-read', ids.projectRead], ['task-evidence', ids.taskEvidence]] as const) {
    readers.push({
      basis,
      session: await sessionCaller(`${pathName} ${authorKind} ${basis} reader`, principalId),
      connector: await connectorCaller(`${pathName} ${authorKind} ${basis} connector`, principalId),
    });
  }
  return {
    path: pathName, authorKind, authorPrincipalId, reportId, taskId, projectId, author, accountOwner, readers,
    // The author Account's OWN Connector (not the one that wrote the Report).
    authorConnector: await connectorCaller(`${pathName} ${authorKind} author Account connector`, authorId),
    accountOwnerConnector: await connectorCaller(`${pathName} ${authorKind} account owner connector`, accountOwnerId),
  };
}

type Snapshot = Map<string, string>;

/** Every answer a former reader can get that might carry the Report, keyed by plane and request. */
async function battery(w: World, reader: Reader, reportId: string): Promise<Snapshot> {
  const out: Snapshot = new Map();
  const who = reader.session;
  const rest = async (routePath: string, init: { method?: string; body?: unknown } = {}) => {
    const answer = await call(who, routePath, init);
    out.set(`rest ${init.method ?? 'GET'} ${routePath.split(reportId).join('<report>')}`, withoutReadInstant(`${answer.status} ${answer.body}`));
  };
  await rest(`/reports/${reportId}`);
  await rest(`/reports/${reportId}?include_deleted=true`);
  for (const query of [
    `q=${RUN}`, `q=${RUN}&include_deleted=true&include_archived=true`,
    `tags=${RUN}&include_deleted=true&limit=1`, `taskId=${w.taskId}&include_deleted=true`,
    `project_id=${w.projectId}&include_deleted=true&fields=summary`,
  ]) await rest(`/reports?${query}`);
  await rest(`/tasks/${w.taskId}/reports`);
  await rest(`/tasks/${w.taskId}/report-links?include=unlinked`);
  await rest(`/object-access/report/${reportId}`);
  await rest(`/access-map/why?principal=${who.principalId}&object=report:${reportId}`);
  await rest(`/access-map/neighbours?node=report:${reportId}`);
  await rest(`/access-explorer/objects/report/${reportId}`);
  await rest('/principals/me/effective-access?resourceType=report&limit=50');
  await rest('/events?limit=200');
  await rest(`/notifications/timeline?q=${RUN}`);
  await rest(`/reports/${reportId}`, { method: 'PATCH', body: { title: 'drr retitle' } });
  await rest('/approvals/requests', {
    method: 'POST',
    body: { targetType: 'report.delete', targetId: reportId, change: { mode: 'hard' }, reason: 'drr: purge this Report entirely, please.' },
  });

  const token = reader.connector.token as string;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const answer = await mcp(token, name, args);
    out.set(`mcp ${name} ${JSON.stringify(args).split(reportId).join('<report>')}`, withoutReadInstant(`${answer.isError} ${answer.text}`));
  };
  await tool('relayhall_report_get', { reportId });
  await tool('relayhall_report_get', { reportId, includeDeleted: true });
  await tool('relayhall_report_search', { q: RUN, response_format: 'detailed' });
  await tool('relayhall_report_search', { q: RUN, includeDeleted: true, response_format: 'detailed' });
  await tool('relayhall_report_search', { tags: [RUN], limit: 1 });
  await tool('relayhall_task_report_list', { task: w.taskId, response_format: 'detailed' });
  await tool('relayhall_task_report_links_list', { task: w.taskId, includeUnlinked: true });
  await tool('relayhall_access_object_get', { objectType: 'report', objectId: reportId });
  await tool('relayhall_access_map_why', { principal: reader.connector.principalId, object: `report:${reportId}` });
  await tool('relayhall_access_preview', { resourceType: 'report', limit: 50 });

  for (const args of [['report', 'get', reportId], ['report', 'get', reportId, '--include-deleted'], ['report', 'list', '--tags', RUN],
    ['report', 'list', '--tags', RUN, '--include-deleted'], ['task-reports', w.taskId]]) {
    const run = await cli(token, args);
    out.set(`cli ${args.join(' ').split(reportId).join('<report>')}`, withoutReadInstant(`${run.code} ${run.stdout}${run.stderr}`));
  }
  return out;
}

const NEVER_EXISTED = '0e480fff-86e4-4247-8000-000000000001';

/** The point reads of an id, keyed so the deleted id and a never-existed id compare. */
async function pointReads(reader: Reader, reportId: string): Promise<string[]> {
  const out: string[] = [];
  for (const suffix of ['', '?include_deleted=true']) {
    const answer = await call(reader.session, `/reports/${reportId}${suffix}`);
    out.push(`${answer.status} ${answer.body}`);
    const bearer = await call(reader.connector, `/reports/${reportId}${suffix}`);
    out.push(`${bearer.status} ${bearer.body}`);
  }
  for (const route of [`/object-access/report/${reportId}`, `/access-explorer/objects/report/${reportId}`]) {
    const answer = await call(reader.session, route);
    out.push(`${answer.status} ${answer.body}`);
  }
  out.push((await mcp(reader.connector.token as string, 'relayhall_report_get', { reportId })).text.split(reportId).join('<id>'));
  out.push((await mcp(reader.connector.token as string, 'relayhall_report_get', { reportId, includeDeleted: true })).text.split(reportId).join('<id>'));
  out.push((await mcp(reader.connector.token as string, 'relayhall_access_object_get', { objectType: 'report', objectId: reportId })).text.split(reportId).join('<id>'));
  return out;
}

async function softDeleteDirect(w: World): Promise<void> {
  const answer = await call(ADMIN, `/reports/${w.reportId}`, { method: 'DELETE' });
  expect(`${answer.status} ${answer.body}`).toBe('200 {"success":true,"mode":"soft"}');
}

async function softDeleteByChangeRequest(w: World): Promise<void> {
  const filed = await call(w.author, '/approvals/requests', {
    method: 'POST',
    body: { targetType: 'report.delete', targetId: w.reportId, change: { mode: 'soft' }, reason: 'drr: retire this Report through a change request.' },
  });
  expect(filed.status).toBe(202);
  const approvalId = String(JSON.parse(filed.body).approval.id);
  const token = (await stepUpService.mint(ADMIN.principalId, 'approval.decide', approvalId, 'password')).token;
  const decided = await call(ADMIN, `/approvals/${approvalId}/approve`, { method: 'POST', body: { stepUpToken: token } });
  expect(decided.status).toBe(200);
}

const stateOf = async (reportId: string): Promise<'live' | 'soft-deleted' | 'gone'> => {
  const row = (await pool.query('SELECT deleted_at FROM reports WHERE id = $1', [reportId])).rows[0];
  return row ? (row.deleted_at ? 'soft-deleted' : 'live') : 'gone';
};

beforeAll(async () => {
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  ADMIN = await sessionCaller('administrator', await account('admin'));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

/** E1252 (d): the Agent that wrote the Report is terminated and its credential revoked. */
async function terminateAuthorAgent(w: World): Promise<void> {
  await pool.query(`UPDATE principals SET status = 'terminated', terminated_at = now() WHERE id = $1`, [w.authorPrincipalId]);
  await pool.query('UPDATE principal_credentials SET revoked_at = now() WHERE principal_id = $1 AND revoked_at IS NULL', [w.authorPrincipalId]);
}

describe.each([
  ['the direct DELETE, written by its Account', 'direct' as const, 'account' as const, softDeleteDirect],
  ['an approved report.delete change request, written by its Account', 'change-request' as const, 'account' as const, softDeleteByChangeRequest],
  ['the direct DELETE, written by a Connector (E1252 a)', 'direct' as const, 'connector' as const, softDeleteDirect],
  ['the direct DELETE, written by an Agent later terminated (E1252 b, d)', 'direct' as const, 'agent' as const,
    async (w: World) => { await softDeleteDirect(w); await terminateAuthorAgent(w); }],
])('E1247 deleted Report readers, soft-deleted by %s', (_label, pathName, authorKind, softDelete) => {
  let W: World;
  const DELETED = new Map<string, Snapshot>();
  const NEVER = new Map<string, Snapshot>();

  beforeAll(async () => {
    W = await world(pathName, authorKind);
  });

  it('control: before the delete every former reader reads the Report (Task-role arms never pass down a chain, so only the grant and Project readers\' Connectors do)', async () => {
    for (const reader of W.readers) {
      const callers = ['grant', 'project-read'].includes(reader.basis) ? [reader.session, reader.connector] : [reader.session];
      for (const who of callers) {
        const answer = await call(who, `/reports/${W.reportId}`);
        expect(`${reader.basis} ${who.label} ${answer.status}`).toBe(`${reader.basis} ${who.label} 200`);
      }
    }
  });

  it('the soft delete lands', async () => {
    await softDelete(W);
    expect(await stateOf(W.reportId)).toBe('soft-deleted');
    for (const reader of W.readers) DELETED.set(reader.basis, await battery(W, reader, W.reportId));
  });

  it('positive control: the author, the account owner and an administrator still read it with include_deleted', async () => {
    for (const who of [W.author, W.accountOwner, ADMIN, W.authorConnector, W.accountOwnerConnector]) {
      const point = await call(who, `/reports/${W.reportId}?include_deleted=true`);
      expect(`${who.label} ${point.status}`).toBe(`${who.label} 200`);
      expect(JSON.parse(point.body).report.id).toBe(W.reportId);
      const list = await call(who, `/reports?tags=${RUN}&include_deleted=true&limit=100`);
      expect(JSON.parse(list.body).reports.map((row: any) => row.id)).toContain(W.reportId);
      // Without include_deleted it stays out of the owner's answers too.
      const plain = await call(who, `/reports/${W.reportId}`);
      expect(`${who.label} ${plain.status}`).toBe(`${who.label} 404`);
    }
    if (W.authorKind === 'agent') {
      const agent = (await pool.query('SELECT status FROM principals WHERE id = $1', [W.authorPrincipalId])).rows[0];
      expect(agent.status).toBe('terminated');
    }
  });

  it('positive control on MCP and CLI: the author Account and the account owner read it through their Connectors with includeDeleted', async () => {
    for (const who of [W.authorConnector, W.accountOwnerConnector]) {
      const got = await mcp(who.token as string, 'relayhall_report_get', { reportId: W.reportId, includeDeleted: true });
      expect(`${who.label} ${got.isError}`).toBe(`${who.label} false`);
      expect(got.text).toContain(`${RUN} body`);
      const plain = await mcp(who.token as string, 'relayhall_report_get', { reportId: W.reportId });
      expect(`${who.label} ${plain.isError}`).toBe(`${who.label} true`);
      const search = await mcp(who.token as string, 'relayhall_report_search', { tags: [RUN], includeDeleted: true, response_format: 'detailed', limit: 100 });
      expect(search.text).toContain(W.reportId);
      const run = await cli(who.token as string, ['report', 'get', W.reportId, '--include-deleted']);
      expect(`${who.label} ${run.code}`).toBe(`${who.label} 0`);
      expect(run.stdout).toContain(W.reportId);
      const listed = await cli(who.token as string, ['report', 'list', '--tags', RUN, '--include-deleted', '--limit', '100']);
      expect(listed.stdout).toContain(W.reportId.slice(0, 8));
    }
  });

  it('a former reader gets the same point answer for the deleted id as for an id that never existed', async () => {
    for (const reader of W.readers) {
      const deleted = (await pointReads(reader, W.reportId)).map((text) => text.split(W.reportId).join('<id>'));
      const never = (await pointReads(reader, NEVER_EXISTED)).map((text) => text.split(NEVER_EXISTED).join('<id>'));
      expect({ basis: reader.basis, answers: deleted }).toEqual({ basis: reader.basis, answers: never });
    }
  });

  it('every former reader gets the same bytes on every plane as when the Report never existed', async () => {
    // The never-existed oracle: the same id, every link and feed row kept,
    // only the Report row destroyed (what a hard delete does).
    await pool.query('DELETE FROM reports WHERE id = $1', [W.reportId]);
    expect(await stateOf(W.reportId)).toBe('gone');
    for (const reader of W.readers) NEVER.set(reader.basis, await battery(W, reader, W.reportId));
    for (const reader of W.readers) {
      const deleted = DELETED.get(reader.basis)!;
      const never = NEVER.get(reader.basis)!;
      expect([...deleted.keys()]).toEqual([...never.keys()]);
      for (const key of deleted.keys()) {
        expect({ basis: reader.basis, key, answer: deleted.get(key) }).toEqual({ basis: reader.basis, key, answer: never.get(key) });
      }
    }
  });

  it('the comparison is not vacuous: the battery read real answers', async () => {
    const sample = DELETED.get('project-read')!;
    // The project reader reads the Task, so its Task Report list is a real 200.
    expect(sample.get(`rest GET /tasks/${W.taskId}/reports`)).toMatch(/^200 /);
    expect(sample.get(`rest GET /reports?q=${RUN}&include_deleted=true&include_archived=true`)).toMatch(/^200 /);
    expect([...sample.values()].filter((text) => /^(200|false) /.test(text)).length).toBeGreaterThan(8);
  });
});

describe('E1252 unprojected private Report with NULL account_owner written by Connector or terminated Agent', () => {
  it.each(['connector', 'agent'] as const)(
    '%s author: the Account behind it reads after soft delete (even with no Project, no account_owner and no grant), while write is refused and a former reader sees never-existed',
    async (authorKind) => {
      const accountId = await account('user');
      const authorSession = await sessionCaller(`e1252-unproj-${authorKind}-acct`, accountId);
      const authorConn = await connectorCaller(`e1252-unproj-${authorKind}-conn`, accountId);
      const otherId = await account('user');
      const otherSession = await sessionCaller(`e1252-unproj-${authorKind}-other`, otherId);
      const connectorId = String((await pool.query(
        `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
         VALUES ('service', $1, $1, 'active', $2, 'e1252 unprojected connector', $3::jsonb) RETURNING id`,
        [`drr-e1252-conn-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
      let authorPrincipalId = connectorId;
      if (authorKind === 'agent') {
        const boundTaskId = String((await pool.query(
          `INSERT INTO tasks (title, description, status, visibility, project_id, creator_principal_id, account_owner_principal_id)
           VALUES ($1, 'e1252 unprojected bound task', 'todo', 'private', NULL, $2, $2) RETURNING id`,
          [`drr-e1252-task-${tag()}`, otherId])).rows[0].id);
        authorPrincipalId = String((await pool.query(
          `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
           VALUES ('agent', $1, $1, 'active', 'user', $2, $3, $4::jsonb) RETURNING id`,
          [`drr-e1252-agent-${tag()}`, connectorId, boundTaskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })])).rows[0].id);
        await principalService.issueCredential({ principalId: authorPrincipalId, scopes: CONNECTOR_SCOPES, transport: 'any' }, SYSTEM_ACTOR);
      }
      const reportId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO reports (id, title, content, summary, project_id, task_ids, author, author_actor_id, author_principal_id,
                              account_owner_principal_id, origin, visibility, tags)
         VALUES ($1, $2, $3, 'e1252 unprojected', NULL, '{}'::uuid[], $4, $5::text, $5::uuid, NULL, 'task-finish', 'private', ARRAY[$6]::text[])`,
        [reportId, `drr e1252 unproj ${authorKind} ${RUN}`, `${RUN} e1252-unproj body`, `drr-e1252-${authorKind}`, authorPrincipalId, RUN]);
      await grant(otherId, 'report', reportId, 'read');

      expect((await call(otherSession, `/reports/${reportId}`)).status).toBe(200);
      const del = await call(ADMIN, `/reports/${reportId}`, { method: 'DELETE' });
      expect(del.status).toBe(200);
      if (authorKind === 'agent') {
        await pool.query(`UPDATE principals SET status = 'terminated', terminated_at = now() WHERE id = $1`, [authorPrincipalId]);
        await pool.query('UPDATE principal_credentials SET revoked_at = now() WHERE principal_id = $1 AND revoked_at IS NULL', [authorPrincipalId]);
      }

      // Account behind the Connector/Agent reads it with include_deleted across REST, MCP and CLI.
      for (const who of [authorSession, authorConn]) {
        const got = await call(who, `/reports/${reportId}?include_deleted=true`);
        expect(`${who.label} ${got.status}`).toBe(`${who.label} 200`);
        expect(JSON.parse(got.body).report.id).toBe(reportId);
        const list = await call(who, `/reports?tags=${RUN}&include_deleted=true&limit=100`);
        expect(JSON.parse(list.body).reports.map((row: any) => row.id)).toContain(reportId);
        expect((await call(who, `/reports/${reportId}`)).status).toBe(404);
      }
      const mcpGot = await mcp(authorConn.token as string, 'relayhall_report_get', { reportId, includeDeleted: true });
      expect(mcpGot.isError).toBe(false);
      expect(mcpGot.text).toContain(`${RUN} e1252-unproj body`);
      const cliGot = await cli(authorConn.token as string, ['report', 'get', reportId, '--include-deleted']);
      expect(cliGot.code).toBe(0);
      expect(cliGot.stdout).toContain(reportId);

      // E1252 covers READ only: write is refused (403, not admitted as owner), while former reader gets 404 (never-existed).
      expect((await call(authorSession, `/reports/${reportId}`, { method: 'PATCH', body: { title: 'nope' } })).status).toBe(403);
      const otherDel = await call(otherSession, `/reports/${reportId}?include_deleted=true`);
      const otherNever = await call(otherSession, `/reports/${NEVER_EXISTED}?include_deleted=true`);
      expect(otherDel.status).toBe(404);
      expect(otherDel.body.split(reportId).join('<id>')).toBe(otherNever.body.split(NEVER_EXISTED).join('<id>'));
    },
  );
});
