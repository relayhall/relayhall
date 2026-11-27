/**
 * Card 62fc7bef — task-activity contract v2: "an agent wrote to this Task in
 * the last nine minutes", measured against a REAL PostgreSQL through the
 * PRODUCTION MCP server (`POST /mcp`, real `tools/call`) and the PRODUCTION
 * router (`GET /tasks/agent-writes`, and the MCP read tool through the same
 * route).
 *
 * WHAT IS MEASURED, by describe block:
 *  paints          a Connector's and an Agent's real writes paint their Task,
 *                  named as the Sessions page names them; a write to one Task
 *                  never paints another;
 *  paints nothing  reads, a taskId brief and a native list (rows exist, not
 *                  board writes); dry runs; a refused write; a call that ended
 *                  in error after it had written; housekeeping by name; a
 *                  tier-none Connector; a REST write; a pre-194 row (NULL);
 *  boundary        8:59 old is active and 9:00 is stale, on the real query
 *                  with a fixed clock; 101 ids are 400; a broken query is the
 *                  fixed 503;
 *  concealment     an unreadable id is omitted exactly as an absent one is;
 *                  another Account's viewer reads `hidden`; a viewer without
 *                  the telemetry read ceiling reads `hidden`; the same Account
 *                  with it reads the name — over REST and over MCP.
 *
 * NEVER SKIPS. Without RELAYHALL_TEST_DB_URL it throws, and it refuses a
 * deployment database: this suite writes. Load database/init.sql into a
 * disposable database, run npm run migrate, and point the URL at it.
 *
 * The mutation drill `scripts/task-agent-writes-mutations.py` names the
 * tests below by their full names; renaming one is a drill change.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

// ─────────────────────────── the database contract ───────────────────────────

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: agent writes are action-log rows read back through the '
    + 'production MCP server and router, so this suite never skips. Load database/init.sql into a disposable '
    + 'database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The agent-writes suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 13).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { resetTelemetryPepperCache } = require('../utils/telemetryPepper');
const { mcpActionLog } = require('../services/McpActionLog');
const { taskAgentWritesService } = require('../services/TaskAgentWritesService');
const { TELEMETRY_STALE_MS } = require('../services/TelemetryService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

// ──────────────────────────────── the app ────────────────────────────────────

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; cacheControl: string | null }

async function call(who: Caller, method: string, routePath: string, body?: unknown,
  extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, cacheControl: response.headers.get('cache-control') };
}

async function mcp(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idemKey = (label: string): string => `taw-${label}-${crypto.randomUUID()}`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ─────────────────────────────── fixtures ────────────────────────────────────

const SYSTEM_ACTOR = { handle: 'task-agent-writes-suite', authMethod: 'system' as const };
const MCP_SCOPES = ['tasks:read', 'tasks:write', 'principals:read', 'reports:read', 'reports:write'];

interface Tenant { accountId: string; reader: Caller; projectId: string }
interface McpCaller { principalId: string; token: string; displayName: string }

async function makeTenant(label: string): Promise<Tenant> {
  const account = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $2, 'active', 'user') RETURNING id`,
    [`taw-${label}-${tag()}`, `Agent writes suite ${label}`],
  );
  const accountId = String(account.rows[0].id);
  const minted = await loginSessionService.mint({ principalId: accountId });
  const reader = { principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
  const project = await call(reader, 'POST', '/projects', { name: `Agent writes suite ${label} ${tag()}` });
  expect(project.status).toBe(201);
  return { accountId, reader, projectId: String(project.json.project.id) };
}

/** A Connector under `accountId` whose registry descriptor declares `tier`. */
async function makeConnector(accountId: string, displayName: string, tier: 'presence' | 'full' | 'none',
  scopes: string[] = MCP_SCOPES): Promise<McpCaller> {
  const principal = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $2, 'active', $3, 'Agent writes suite connector', $4::jsonb) RETURNING id`,
    [`taw-connector-${tag()}`, displayName, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const principalId = String(principal.rows[0].id);
  const descriptor = { telemetry: { tier, products: ['claude-code'] } };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $2, 'Agent writes suite', 'connector', 'published', $3, 1) RETURNING id`,
    [`taw-conn-${tag()}`, displayName, principalId],
  );
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
     VALUES ($1, 1, $2::jsonb, $3, NULL)`,
    [String(service.rows[0].id), JSON.stringify(descriptor),
      crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')],
  );
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'mcp' }, SYSTEM_ACTOR);
  return { principalId, token: issued.fullKey, displayName };
}

/** A run Agent under `connector`, bound to `taskId` as its implementer. */
async function makeAgent(connector: McpCaller, taskId: string): Promise<McpCaller> {
  const row = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, role, status, parent_principal_id, bound_task_id,
                             bound_task_role, own_expression, source_tag)
     VALUES ('agent', $1, 'Agent writes suite agent', NULL, 'active', $2, $3, 'implementer', $4::jsonb, $5)
     RETURNING id`,
    [`taw-agent-${tag()}`, connector.principalId, taskId, JSON.stringify({ scopes: MCP_SCOPES, objects: 'parent' }),
      `agent-mint:taw-${tag()}`],
  );
  const principalId = String(row.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes: MCP_SCOPES, transport: 'mcp' }, SYSTEM_ACTOR);
  return { principalId, token: issued.fullKey, displayName: 'Agent writes suite agent' };
}

async function makeTask(owner: Tenant, title: string): Promise<string> {
  const created = await call(owner.reader, 'POST', '/tasks',
    { title, description: 'Agent writes suite', status: 'todo', project: owner.projectId });
  expect(created.status).toBe(201);
  return String(created.json?.task?.id);
}

async function grantTask(principalId: string, taskId: string, verb: 'read' | 'write'): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb)
     VALUES ('principal', $1, 'task', $2, $3)`, [principalId, taskId, verb]);
}

async function bootstrap(who: McpCaller): Promise<void> {
  const answer = await mcp(who.token, 'relayhall_brief_compile', { session: true });
  expect([answer.isError, answer.text.slice(0, 0)]).toEqual([false, '']);
}

async function append(who: McpCaller, taskId: string, extra: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  return mcp(who.token, 'relayhall_task_stream_append',
    { task: taskId, content: `agent writes suite note ${tag()}`, idempotencyKey: idemKey('append'), ...extra });
}

// ─────────────────────────────── readers ─────────────────────────────────────

interface LogRow { tool_name: string; target_id: string | null; outcome: string; board_write: boolean | null }

/** The action-log rows naming a Task, oldest first, once the fire-and-forget writer has settled. */
async function settledRows(taskId: string): Promise<LogRow[]> {
  const read = async (): Promise<LogRow[]> => (await pool.query(
    `SELECT tool_name, target_id, outcome, board_write FROM mcp_action_log
      WHERE target_type = 'task' AND target_id = $1 ORDER BY observed_at, id`, [taskId])).rows;
  let previous = await read();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await sleep(60);
    const current = await read();
    if (mcpActionLog.stats().inFlight === 0 && current.length === previous.length) return current;
    previous = current;
  }
  throw new Error('the action-log writer never settled');
}

async function writes(who: Caller, ids: string[]): Promise<Answer> {
  return call(who, 'GET', `/tasks/agent-writes?ids=${ids.join(',')}`);
}

/** The one row for `taskId` in an answer, or undefined when it was omitted. */
function rowFor(answer: Answer, taskId: string): any {
  return (answer.json?.writes as any[] | undefined)?.find((row) => row.taskId === taskId);
}

/** Insert one action-log row directly: a fixture for states no real call can produce on demand. */
async function insertRow(connector: McpCaller, accountId: string, taskId: string, fields: {
  outcome?: 'ok' | 'error'; errorCode?: string | null; boardWrite: boolean | null; observedAt?: Date;
}): Promise<void> {
  const ref = `rhp_${crypto.randomBytes(20).toString('base64url').slice(0, 27)}`;
  await pool.query(
    `INSERT INTO mcp_action_log (session_ref, connector_id, account_id, agent_id, tool_name, target_type, target_id,
                                 outcome, error_code, duration_ms, observed_at, board_write)
     VALUES ($1, $2, $3, NULL, 'relayhall_task_stream_append', 'task', $4, $5, $6, 1, $7, $8)`,
    [ref, connector.principalId, accountId, taskId, fields.outcome ?? 'ok', fields.errorCode ?? null,
      fields.observedAt ?? new Date(), fields.boardWrite]);
}

// ────────────────────────────── the world ────────────────────────────────────

let A: Tenant;
let B: Tenant;
let ALPHA: McpCaller;    // Account A, tier presence, the MCP scopes (no services:read)
let LABELER: McpCaller;  // Account A, tier presence, the MCP scopes plus services:read
let BRAVO: McpCaller;    // Account B, tier full
let SILENT: McpCaller;   // Account A, tier none

beforeAll(async () => {
  resetTelemetryPepperCache();
  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  server.keepAliveTimeout = 0;
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);

  A = await makeTenant('alpha');
  B = await makeTenant('bravo');
  ALPHA = await makeConnector(A.accountId, `Agent Writes Alpha ${tag()}`, 'presence');
  LABELER = await makeConnector(A.accountId, `Agent Writes Labeler ${tag()}`, 'presence', [...MCP_SCOPES, 'services:read']);
  BRAVO = await makeConnector(B.accountId, `Agent Writes Bravo ${tag()}`, 'full');
  SILENT = await makeConnector(A.accountId, `Agent Writes Silent ${tag()}`, 'none');
  for (const caller of [ALPHA, LABELER, BRAVO, SILENT]) await bootstrap(caller);
});

afterAll(async () => {
  try {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    await pool.end();
  }
});

// ═══════════════════════════════ paints ══════════════════════════════════════

describe('agent writes paint', () => {
  it('a Connector stream append paints its Task, named by the Connector, and never paints another Task', async () => {
    const written = await makeTask(A, `Written ${tag()}`);
    const untouched = await makeTask(A, `Untouched ${tag()}`);
    const before = Date.now();
    expect((await append(ALPHA, written)).isError).toBe(false);
    expect((await settledRows(written)).map((row) => [row.tool_name, row.outcome, row.board_write]))
      .toEqual([['relayhall_task_stream_append', 'ok', true]]);

    const answer = await writes(A.reader, [written, untouched]);
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe('no-store');
    expect(answer.json.success).toBe(true);
    expect(answer.json.staleAfterMs).toBe(TELEMETRY_STALE_MS);
    expect(answer.json.staleAfterMs).toBe(540_000);
    expect(Math.abs(Date.parse(answer.json.observedAt) - Date.now())).toBeLessThan(60_000);
    expect(answer.json.writes).toHaveLength(2);
    const row = rowFor(answer, written);
    expect({ state: row.state, by: row.by }).toEqual({ state: 'active', by: { kind: 'connector', label: ALPHA.displayName } });
    expect(Date.parse(row.at)).toBeGreaterThanOrEqual(before - 5_000);
    expect(rowFor(answer, untouched)).toEqual({ taskId: untouched, state: 'none', at: null, by: null });
    // Only the closed fields: no principal id, tool name, argument or payload.
    expect(Object.keys(row).sort()).toEqual(['at', 'by', 'state', 'taskId']);
    const body = JSON.stringify(answer.json);
    for (const leak of [ALPHA.principalId, A.accountId, 'relayhall_task_stream_append', 'agent writes suite note']) {
      expect(body).not.toContain(leak);
    }
  });

  it('an Agent stream append paints its Task, named "<connector> run agent"', async () => {
    const taskId = await makeTask(A, `Agent run ${tag()}`);
    const agent = await makeAgent(ALPHA, taskId);
    await bootstrap(agent);
    const appended = await append(agent, taskId);
    expect([appended.isError, appended.text.slice(0, 0)]).toEqual([false, '']);
    expect((await settledRows(taskId)).map((row) => [row.tool_name, row.board_write]))
      .toEqual([['relayhall_task_stream_append', true]]);
    const stored = await pool.query('SELECT agent_id, connector_id FROM mcp_action_log WHERE target_id = $1', [taskId]);
    expect(stored.rows.map((r: any) => [String(r.agent_id), String(r.connector_id)])).toEqual([[agent.principalId, ALPHA.principalId]]);

    const answer = await writes(A.reader, [taskId]);
    expect(rowFor(answer, taskId)).toMatchObject({ state: 'active', by: { kind: 'agent', label: `${ALPHA.displayName} run agent` } });
  });
});

// ═══════════════════════════ paints nothing ══════════════════════════════════

describe('agent writes paint nothing', () => {
  it('reads: task_get, a taskId brief and a native list leave ok rows that are not board writes', async () => {
    const taskId = await makeTask(A, `Reads ${tag()}`);
    expect((await mcp(ALPHA.token, 'relayhall_task_get', { task: taskId })).isError).toBe(false);
    expect((await mcp(ALPHA.token, 'relayhall_brief_compile', { taskId })).isError).toBe(false);
    const listed = await mcp(ALPHA.token, 'relayhall_task_native_execution', { task: taskId, action: 'list' });
    expect([listed.isError, listed.text.slice(0, 0)]).toEqual([false, '']);
    expect((await settledRows(taskId)).map((row) => [row.tool_name, row.outcome, row.board_write])).toEqual([
      ['relayhall_task_get', 'ok', false],
      ['relayhall_brief_compile', 'ok', false],
      ['relayhall_task_native_execution', 'ok', false],
    ]);
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toEqual({ taskId, state: 'none', at: null, by: null });
  });

  it('dry runs: a dry-run stream append and a dry-run finish write nothing and paint nothing', async () => {
    const taskId = await makeTask(A, `Dry runs ${tag()}`);
    const dry = await append(ALPHA, taskId, { dryRun: true });
    expect([dry.isError, dry.text]).toEqual([false, expect.stringContaining('dry run')]);
    await mcp(ALPHA.token, 'relayhall_task_finish', { task: taskId, dryRun: true });
    const rows = await settledRows(taskId);
    expect(rows.map((row) => row.tool_name)).toEqual(['relayhall_task_stream_append', 'relayhall_task_finish']);
    expect(rows[0]).toMatchObject({ outcome: 'ok', board_write: false });
    expect(rows.every((row) => row.board_write === false)).toBe(true);
    const stream = await pool.query('SELECT count(*)::int AS n FROM task_stream_entries WHERE task_id = $1', [taskId]);
    expect(Number(stream.rows[0].n)).toBe(0);
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toEqual({ taskId, state: 'none', at: null, by: null });
  });

  it('a refused write (403) paints nothing', async () => {
    const taskId = await makeTask(A, `Refused ${tag()}`);
    await grantTask(B.accountId, taskId, 'read');
    await grantTask(BRAVO.principalId, taskId, 'read');
    const refused = await append(BRAVO, taskId);
    expect([refused.isError, refused.text]).toEqual([true, expect.stringContaining('403')]);
    expect((await settledRows(taskId)).map((row) => [row.tool_name, row.outcome, row.board_write]))
      .toEqual([['relayhall_task_stream_append', 'error', false]]);
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toEqual({ taskId, state: 'none', at: null, by: null });
  });

  it('a call that ended in error paints nothing even when it had written', async () => {
    const taskId = await makeTask(A, `Errored ${tag()}`);
    await insertRow(ALPHA, A.accountId, taskId, { outcome: 'error', errorCode: 'conflict', boardWrite: true });
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toEqual({ taskId, state: 'none', at: null, by: null });
  });

  it('housekeeping: a dependency added by MCP is a board write that never paints', async () => {
    const taskId = await makeTask(A, `Housekeeping ${tag()}`);
    const upstream = await makeTask(A, `Upstream ${tag()}`);
    const added = await mcp(ALPHA.token, 'relayhall_task_dependency_add', { taskId, dependsOnTaskId: upstream });
    expect([added.isError, added.text.slice(0, 0)]).toEqual([false, '']);
    expect((await settledRows(taskId)).map((row) => [row.tool_name, row.outcome, row.board_write]))
      .toEqual([['relayhall_task_dependency_add', 'ok', true]]);
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toEqual({ taskId, state: 'none', at: null, by: null });
  });

  it('a tier-none Connector, a REST write and a row from before migration 194 paint nothing', async () => {
    const silentTask = await makeTask(A, `Silent ${tag()}`);
    expect((await append(SILENT, silentTask)).isError).toBe(false);
    expect(await settledRows(silentTask)).toEqual([]);

    const restTask = await makeTask(A, `REST ${tag()}`);
    const posted = await call(A.reader, 'POST', `/tasks/${restTask}/stream`, { content: 'a REST note' },
      { 'Idempotency-Key': idemKey('rest') });
    expect(posted.status).toBe(201);
    expect(await settledRows(restTask)).toEqual([]);

    const oldTask = await makeTask(A, `Pre-194 ${tag()}`);
    await insertRow(ALPHA, A.accountId, oldTask, { boardWrite: null });

    const answer = await writes(A.reader, [silentTask, restTask, oldTask]);
    expect(answer.json.writes).toEqual([
      { taskId: silentTask, state: 'none', at: null, by: null },
      { taskId: restTask, state: 'none', at: null, by: null },
      { taskId: oldTask, state: 'none', at: null, by: null },
    ]);
  });
});

// ═══════════════════════════ no-change answers ═══════════════════════════════

/** Age every action-log row of a Task by `minutes`, so a later write would read active again. */
async function age(taskId: string, minutes: number): Promise<void> {
  await pool.query(
    `UPDATE mcp_action_log SET observed_at = observed_at - make_interval(mins => $2) WHERE target_id = $1`, [taskId, minutes]);
}

describe('agent writes no-change answers', () => {
  it('a replayed stream append (same key) paints nothing: stale stays stale and the stream holds one entry', async () => {
    const taskId = await makeTask(A, `Replay ${tag()}`);
    const args = { task: taskId, content: `replayed note ${tag()}`, idempotencyKey: idemKey('replay') };
    expect((await mcp(ALPHA.token, 'relayhall_task_stream_append', args)).isError).toBe(false);
    await settledRows(taskId);
    await age(taskId, 20);
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toMatchObject({ state: 'stale' });
    const replay = await mcp(ALPHA.token, 'relayhall_task_stream_append', args);
    expect([replay.isError, replay.text.slice(0, 0)]).toEqual([false, '']);
    expect((await settledRows(taskId)).map((row) => [row.tool_name, row.outcome, row.board_write])).toEqual([
      ['relayhall_task_stream_append', 'ok', true],
      ['relayhall_task_stream_append', 'ok', false],
    ]);
    const stream = await pool.query(
      `SELECT count(*)::int AS n FROM task_stream_entries WHERE task_id = $1 AND provenance <> 'system'`, [taskId]);
    expect(Number(stream.rows[0].n)).toBe(1);
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toMatchObject({ state: 'stale' });
  });

  it('a Report link that is already live and a claim by the current Assignee paint nothing', async () => {
    const linkTask = await makeTask(A, `Already linked ${tag()}`);
    const report = await call(A.reader, 'POST', '/reports', { title: `Agent writes report ${tag()}`, content: 'evidence' },
      { 'Idempotency-Key': idemKey('report') });
    expect(report.status).toBe(201);
    const reportId = String(report.json?.report?.id ?? report.json?.id);
    const first = await mcp(ALPHA.token, 'relayhall_task_report_link', { task: linkTask, reportId, idempotencyKey: idemKey('link1') });
    expect([first.isError, first.text]).toEqual([false, expect.stringContaining('Linked Report')]);
    await settledRows(linkTask);
    await age(linkTask, 20);
    const again = await mcp(ALPHA.token, 'relayhall_task_report_link', { task: linkTask, reportId, idempotencyKey: idemKey('link2') });
    expect([again.isError, again.text]).toEqual([false, expect.stringContaining('already linked')]);
    expect((await settledRows(linkTask)).map((row) => row.board_write)).toEqual([true, false]);

    const claimTask = await makeTask(A, `Already assignee ${tag()}`);
    expect((await call(A.reader, 'PATCH', `/tasks/${claimTask}`, { autoStart: true }, { 'Idempotency-Key': idemKey('arm') })).status).toBe(200);
    const claimed = await mcp(ALPHA.token, 'relayhall_task_claim', { task: claimTask });
    expect([claimed.isError, claimed.text]).toEqual([false, expect.stringMatching(/"outcome":\s*"claimed"/)]);
    await settledRows(claimTask);
    await age(claimTask, 20);
    const reclaimed = await mcp(ALPHA.token, 'relayhall_task_claim', { task: claimTask });
    expect([reclaimed.isError, reclaimed.text]).toEqual([false, expect.stringMatching(/"outcome":\s*"already_assignee"/)]);
    expect((await settledRows(claimTask)).map((row) => row.board_write)).toEqual([true, false]);

    const answer = await writes(A.reader, [linkTask, claimTask]);
    expect(answer.json.writes.map((row: any) => row.state)).toEqual(['stale', 'stale']);
  });
});

// ═══════════════════════════════ boundary ════════════════════════════════════

describe('agent writes boundary', () => {
  it('8:59 old is active and 9:00 old is stale on the real query', async () => {
    const now = new Date();
    const young = await makeTask(A, `8:59 ${tag()}`);
    const old = await makeTask(A, `9:00 ${tag()}`);
    await insertRow(ALPHA, A.accountId, young, { boardWrite: true, observedAt: new Date(now.getTime() - TELEMETRY_STALE_MS + 1_000) });
    await insertRow(ALPHA, A.accountId, old, { boardWrite: true, observedAt: new Date(now.getTime() - TELEMETRY_STALE_MS) });
    const read = await taskAgentWritesService.writesForTasks([young, old], { kind: 'account', accountId: A.accountId }, now);
    expect(read.map((row: any) => [row.taskId, row.state])).toEqual([[young, 'active'], [old, 'stale']]);
    // The REST answer agrees a moment later: the older row is still stale.
    expect(rowFor(await writes(A.reader, [old]), old)).toMatchObject({ state: 'stale', by: { kind: 'connector', label: ALPHA.displayName } });
  });

  it('the newest counted write wins over an older one', async () => {
    const taskId = await makeTask(A, `Newest ${tag()}`);
    const now = Date.now();
    const newer = new Date(now - 60_000);
    await insertRow(ALPHA, A.accountId, taskId, { boardWrite: true, observedAt: new Date(now - 3 * TELEMETRY_STALE_MS) });
    await insertRow(ALPHA, A.accountId, taskId, { boardWrite: true, observedAt: newer });
    expect(rowFor(await writes(A.reader, [taskId]), taskId)).toMatchObject({ state: 'active', at: newer.toISOString() });
  });

  it('duplicate ids, in either case, answer one row per Task', async () => {
    const taskId = await makeTask(A, `Duplicates ${tag()}`);
    const answer = await writes(A.reader, [taskId, taskId.toUpperCase(), taskId]);
    expect(answer.status).toBe(200);
    expect(answer.json.writes).toEqual([{ taskId, state: 'none', at: null, by: null }]);
  });

  it('the 100-id bound counts raw ids: 101 copies of one id are 400', async () => {
    const taskId = await makeTask(A, `Raw bound ${tag()}`);
    const hundred = await writes(A.reader, Array.from({ length: 100 }, () => taskId));
    expect(hundred.status).toBe(200);
    const tooMany = await writes(A.reader, Array.from({ length: 101 }, () => taskId));
    expect([tooMany.status, tooMany.json?.code]).toEqual([400, 'INVALID_ACTIVITY_IDS']);
  });

  it('101 ids are 400 and a broken query is the fixed 503', async () => {
    const ids = Array.from({ length: 101 }, () => crypto.randomUUID());
    const tooMany = await writes(A.reader, ids);
    expect([tooMany.status, tooMany.json?.code]).toEqual([400, 'INVALID_ACTIVITY_IDS']);
    for (const query of ['?ids=not-a-uuid', '', `?ids=${crypto.randomUUID()}&extra=1`]) {
      const bad = await call(A.reader, 'GET', `/tasks/agent-writes${query}`);
      expect([query, bad.status, bad.json?.code]).toEqual([query, 400, 'INVALID_ACTIVITY_IDS']);
    }
    const taskId = await makeTask(A, `Broken ${tag()}`);
    await settledRows(taskId);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await pool.query('ALTER TABLE mcp_action_log RENAME TO mcp_action_log_unavailable');
    let broken!: Answer;
    try {
      broken = await writes(A.reader, [taskId]);
    } finally {
      await pool.query('ALTER TABLE mcp_action_log_unavailable RENAME TO mcp_action_log');
      error.mockRestore();
    }
    expect(broken.status).toBe(503);
    expect(broken.json).toMatchObject({ success: false, code: 'TASK_AGENT_WRITES_UNAVAILABLE', error: 'Task agent writes could not be read' });
    expect(JSON.stringify(broken.json)).not.toContain('mcp_action_log');
  });
});

// ═════════════════════════════ concealment ═══════════════════════════════════

describe('agent writes concealment', () => {
  it('an unreadable id is omitted exactly as an absent one is', async () => {
    const shared = await makeTask(A, `Shared ${tag()}`);
    const hidden = await makeTask(A, `Hidden ${tag()}`);
    await grantTask(B.accountId, shared, 'read');
    expect((await append(ALPHA, hidden)).isError).toBe(false);
    await settledRows(hidden);
    const withHidden = await writes(B.reader, [shared, hidden]);
    const withAbsent = await writes(B.reader, [shared, crypto.randomUUID()]);
    expect(withHidden.status).toBe(200);
    expect(withHidden.json.writes).toEqual([{ taskId: shared, state: 'none', at: null, by: null }]);
    expect(withAbsent.json.writes).toEqual(withHidden.json.writes);
    // The Account that can read it sees the write.
    expect(rowFor(await writes(A.reader, [hidden]), hidden)).toMatchObject({ state: 'active' });
  });

  it("another Account's viewer reads the write as hidden; the writer's own Account reads the name", async () => {
    const taskId = await makeTask(A, `Cross-account ${tag()}`);
    await grantTask(B.accountId, taskId, 'read');
    expect((await append(ALPHA, taskId)).isError).toBe(false);
    await settledRows(taskId);
    const foreign = rowFor(await writes(B.reader, [taskId]), taskId);
    expect(foreign).toMatchObject({ taskId, state: 'active', by: { kind: 'hidden', label: null } });
    expect(typeof foreign.at).toBe('string');
    expect(rowFor(await writes(A.reader, [taskId]), taskId))
      .toMatchObject({ state: 'active', by: { kind: 'connector', label: ALPHA.displayName } });
  });

  it('root reads the name of a write made under any Account', async () => {
    const root = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, 'Agent writes suite root', 'active', 'admin') RETURNING id`, [`taw-root-${tag()}`]);
    const minted = await loginSessionService.mint({ principalId: String(root.rows[0].id) });
    const rootReader = { principalId: String(root.rows[0].id), headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
    const taskId = await makeTask(A, `Root read ${tag()}`);
    expect((await append(ALPHA, taskId)).isError).toBe(false);
    await settledRows(taskId);
    expect(rowFor(await writes(rootReader, [taskId]), taskId))
      .toMatchObject({ state: 'active', by: { kind: 'connector', label: ALPHA.displayName } });
  });

  it('over MCP, a viewer without the telemetry read ceiling reads hidden and one with it reads the name', async () => {
    const taskId = await makeTask(A, `MCP read ${tag()}`);
    expect((await append(ALPHA, taskId)).isError).toBe(false);
    await settledRows(taskId);
    const plain = await mcp(ALPHA.token, 'relayhall_task_agent_writes_list', { ids: [taskId], response_format: 'detailed' });
    const ceiling = await mcp(LABELER.token, 'relayhall_task_agent_writes_list', { ids: [taskId], response_format: 'detailed' });
    expect([plain.isError, ceiling.isError]).toEqual([false, false]);
    // The concise form says the same in one line per Task.
    const concise = await mcp(LABELER.token, 'relayhall_task_agent_writes_list', { ids: [taskId] });
    expect(concise.text).toContain(`${taskId} active `);
    expect(concise.text).toContain(`connector ${ALPHA.displayName}`);
    const parse = (text: string): any => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    expect(parse(plain.text).writes).toEqual([expect.objectContaining({ taskId, state: 'active', by: { kind: 'hidden', label: null } })]);
    expect(parse(ceiling.text).writes).toEqual([expect.objectContaining({ taskId, state: 'active', by: { kind: 'connector', label: ALPHA.displayName } })]);
    // The read tool is a read: its own call records no board write and paints nothing.
    const own = await pool.query(
      `SELECT count(*)::int AS n FROM mcp_action_log WHERE tool_name = 'relayhall_task_agent_writes_list' AND board_write IS TRUE`);
    expect(Number(own.rows[0].n)).toBe(0);
  });
});
