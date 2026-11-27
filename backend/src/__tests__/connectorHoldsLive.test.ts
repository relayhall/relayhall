/**
 * The core hold switch per connector (owner ruling E492, the Budgets design
 * sections 3.1 and 3.2; slice H1; E553 for the planes), over a REAL
 * disposable PostgreSQL, the PRODUCTION routers (the protected registry behind
 * the real authentication and shared-authorization middleware) and the
 * in-process MCP ingress, with real login sessions, real Connector and Agent
 * credentials and real step-up tokens. It measures, on stored rows:
 *
 *   (M) migration 171: replay-safe, its tables and CHECKs by name;
 *   (G) the gate: 423 USAGE_HOLD over REST and MCP for a held Connector and
 *       its Agent, Agent mints refused, the allow-list, agents-only, expiry on
 *       the database clock, login sessions and Account bearers never held,
 *       another Connector unaffected, one hold read per request, fail open, a
 *       concealed not-found unchanged, a hold never widening authority;
 *   (S) batch set (all or nothing, one Account, kept, events, audit);
 *   (C) clear (a person never clears; the plugin holder's own reset clear);
 *   (R) release (session + step-up, the standing, the release window,
 *       HOLD_RELEASED_UNTIL and a new crossing);
 *   (V) the reads and their audience; MCP reads byte-equal to REST (the own-hold
 *       read and, owner ruling E603, the holds list with its filters and its
 *       refusals); the four planes (E537) listing the same holds;
 *   (H) the Action Center item; (T) the Timeline arm.
 *
 * DESTRUCTIVE: writes principals, services, credentials, sessions, step-up
 * tokens, holds and audit rows. It refuses any deployment database and any
 * non-local host, and FAILS (never skips) without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit, type Queryable } from './support/migrationReplay';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: connector holds are measured on stored rows, so this suite never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The connector holds suite refuses a non-disposable database target');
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
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { connectorHoldService } = require('../services/ConnectorHoldService');
const mcpHttp = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const MIGRATION_FILE = path.join(__dirname, '..', 'migrations', '171_connector_holds.sql');

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(`${origin}${mcpHttp.MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { isError: Boolean(json?.result?.isError || json?.error), text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? text)) };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function account(role: string, label: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ch-${label}-${tag()}`, role]);
  const principalId = String(created.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

/** A registered Connector of `owner` (a services row), with a bearer credential. */
async function connectorOf(owner: Caller, scopes: string[] = ['tasks:read', 'tasks:write', 'telemetry:write', 'services:read']): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'connector holds suite connector', $3::jsonb) RETURNING id`,
    [`ch-connector-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const descriptor = { telemetry: { tier: 'presence', products: ['usage-reporter'] } };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $1, 'connector holds suite', 'connector', 'published', $2, 1) RETURNING id`, [`ch-conn-${tag()}`, principalId]);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
     VALUES ($1, 1, $2::jsonb, $3, NULL)`,
    [String(service.rows[0].id), JSON.stringify(descriptor), crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')]);
  const issued = await principalService.issueCredential({ principalId, scopes, label: `ch-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** A bearer whose principal IS the Account (issued to a carrier, then rebound), as the precedent suites build one. */
async function bearerOfAccount(owner: Caller): Promise<Caller> {
  const carrier = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'carrier', $3::jsonb) RETURNING id`,
    [`ch-carrier-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const carrierId = String(carrier.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: carrierId, scopes: ['tasks:read', 'tasks:write', 'services:read'], label: `ch-${tag()}`, transport: 'any' });
  await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE principal_id = $1', [carrierId, owner.principalId]);
  principalService.invalidatePrincipals([carrierId, owner.principalId]);
  return { label: 'account-bearer', principalId: owner.principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function taskOf(owner: Caller, title: string): Promise<string> {
  const created = await call(owner, 'POST', '/tasks', { title, description: 'connector holds suite', status: 'todo' });
  expect(created.status).toBe(201);
  return String(created.json.task.id);
}

async function mintRequest(connector: Caller, taskId: string, requestedScopes: string[] = ['tasks:read', 'tasks:write']): Promise<Answer> {
  return call(connector, 'POST', '/delegation/agent-mints',
    { targetTaskId: taskId, requestedScopes, via: 'approval' }, { 'Idempotency-Key': `ch-mint-${crypto.randomUUID()}` });
}

/** An Agent under `connector`, minted through the approval path its owner decides with step-up. */
async function agentOf(owner: Caller, connector: Caller, taskId: string, scopes?: string[]): Promise<Caller> {
  const mint = await mintRequest(connector, taskId, scopes);
  expect(mint.status).toBe(202);
  const mintId = String(mint.json.approval.id);
  const stepUp = await stepUpService.mint(owner.principalId, 'approval.decide', mintId, 'password');
  expect((await call(owner, 'POST', `/approvals/${mintId}/approve`, { stepUpToken: stepUp.token })).status).toBe(200);
  const collected = await call(connector, 'POST', `/delegation/agent-mints/${mintId}/collect`, {}, { 'Idempotency-Key': `ch-collect-${crypto.randomUUID()}` });
  expect(collected.status).toBe(201);
  const secret = String(collected.json.pack.secretOnce);
  const agentId = (await pool.query(
    `SELECT id FROM principals WHERE parent_principal_id = $1 AND kind = 'agent' ORDER BY created_at DESC LIMIT 1`, [connector.principalId])).rows[0].id;
  return { label: 'agent', principalId: String(agentId), token: secret, headers: { Authorization: `Bearer ${secret}` } };
}

/** Open a hold through the REAL route as `who` (a login session). */
async function setHold(who: Caller, connectors: Caller[], extra: Record<string, unknown> = {}): Promise<Answer> {
  return call(who, 'POST', '/connector-holds/batch-set', {
    connectorIds: connectors.map((c) => c.principalId), reasonCode: 'weekly-budget', reasonText: 'Weekly budget: 31 points ahead of plan', ...extra,
  });
}
async function holdOn(who: Caller, connector: Caller, extra: Record<string, unknown> = {}): Promise<string> {
  const answer = await setHold(who, [connector], extra);
  expect([answer.status, answer.json?.opened?.length]).toEqual([200, 1]);
  return String(answer.json.opened[0]);
}
async function closeAll(): Promise<void> {
  await pool.query(`UPDATE connector_holds SET closed_at = now(), closed_how = 'reset' WHERE closed_at IS NULL`);
  await pool.query(`DELETE FROM connector_hold_release_windows WHERE until_at > now()`);
}
async function release(who: Caller, holdId: string, body: Record<string, unknown> = {}): Promise<Answer> {
  const token = (await stepUpService.mint(who.principalId, 'connector.hold.release', holdId, 'password')).token;
  return call(who, 'POST', `/connector-holds/${holdId}/release`, { ...body, stepUpToken: token });
}
async function holdRow(id: string): Promise<any> {
  return (await pool.query('SELECT * FROM connector_holds WHERE id = $1', [id])).rows[0] ?? null;
}
async function eventsOf(holdId: string): Promise<string[]> {
  return (await pool.query('SELECT event FROM connector_hold_events WHERE hold_id = $1 ORDER BY occurred_at, id', [holdId])).rows.map((r: any) => r.event);
}

let OWNER: Caller; let ADMIN: Caller; let STRANGER: Caller;
let CONN: Caller; let SIBLING: Caller; let AGENT: Caller; let ACCOUNT_BEARER: Caller;
let TASK: string; let STRANGER_TASK: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(mcpHttp.MCP_ROUTE_PATH, mcpHttp.default);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  OWNER = await account('editor', 'owner');
  ADMIN = await account('admin', 'admin');
  STRANGER = await account('editor', 'stranger');
  CONN = await connectorOf(OWNER);
  SIBLING = await connectorOf(OWNER);
  ACCOUNT_BEARER = await bearerOfAccount(OWNER);
  TASK = await taskOf(OWNER, 'connector holds suite task');
  STRANGER_TASK = await taskOf(STRANGER, 'a stranger task');
  AGENT = await agentOf(OWNER, CONN, TASK);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

/**
 * PRECONDITION, not an assertion (machinery 9b761f09). The Action Center lists an
 * administrator's Decisions OLDEST first and caps the kind at ACTIONS_KIND_CAP. On a
 * database that other suites or drills filled with older pending Decisions, the hold
 * this suite opens lies past the cap, and test (H) would read the missing item as a
 * defect. That is a polluted database, never a pass and never an assertion: it stops
 * with the refusal below, which the drill reports as such. The full tier runs this
 * suite after steps that leave the kind uncapped (docs/ci.md, "Fresh database").
 */
const FRESH_DATABASE_REQUIRED = 'NEEDS A FRESH DATABASE';
function requireUncappedDecisions(answer: Answer, key: string | null): void {
  const capped = answer.json?.capped?.decision === true;
  const listed = key !== null && (answer.json?.items ?? []).some((item: any) => item.key === key);
  if (capped && !listed) {
    throw new Error(`${FRESH_DATABASE_REQUIRED}: the Action Center Decision kind is already capped for an administrator `
      + `(counts.decision ${answer.json?.counts?.decision}) by older pending Decisions this run did not write`);
  }
}

beforeAll(async () => {
  requireUncappedDecisions(await call(ADMIN, 'GET', '/notifications/actions'), null);
});

afterEach(() => jest.restoreAllMocks());

// Each test starts with no open hold and no open release window on this disposable database.
beforeEach(async () => { await closeAll(); });

// ═════════════════════ (M) migration 171 ═════════════════════

async function catalog(q: Queryable = pool): Promise<string> {
  const rows = await q.query(
    `SELECT 'c:' || conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid) AS item FROM pg_constraint
      WHERE conrelid IN ('connector_holds'::regclass, 'connector_hold_release_windows'::regclass, 'connector_hold_events'::regclass)
     UNION ALL
     SELECT 'i:' || indexname || ':' || indexdef FROM pg_indexes
      WHERE tablename IN ('connector_holds', 'connector_hold_release_windows', 'connector_hold_events')
     ORDER BY 1`);
  return rows.rows.map((r: any) => r.item).join('\n');
}

test('CH migration 171: replay-safe, the three tables and their CHECKs and indexes by name, no transaction control', async () => {
  const sql = fs.readFileSync(MIGRATION_FILE, 'utf8');
  const once = await replayInRolledBackTransaction(pool, 'the replay of migration 171', async (client) => {
    await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(MIGRATION_FILE));
    await client.query(sql);
    const first = await catalog(client);
    await client.query(sql);
    expect(await catalog(client)).toBe(first);
    return first;
  });
  expect(sql.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
  for (const name of ['connector_holds_holder_kind', 'connector_holds_reason_code', 'connector_holds_reason_text', 'connector_holds_closed_how',
    'connector_holds_closed_pair', 'connector_holds_expiry_after_open', 'connector_holds_one_open', 'connector_holds_open_connector',
    'connector_hold_release_windows_extra_share', 'connector_hold_release_windows_span', 'connector_hold_events_event',
    'connector_hold_events_keyset']) {
    expect(once).toContain(`:${name}:`);
  }
  // The CHECKs and the one-open index refuse what the design forbids.
  const insert = (extra: string, values: unknown[]) => pool.query(
    `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text${extra})
     VALUES ($1, $2, $3, $4, $5, $6${values.length > 6 ? ', $7' : ''})`, values);
  const base = [CONN.principalId, OWNER.principalId, ADMIN.principalId];
  await expect(insert('', [...base, 'robot', 'x', 'y'])).rejects.toThrow();
  await expect(insert('', [...base, 'administrator', 'Not A Code', 'y'])).rejects.toThrow();
  await expect(insert('', [...base, 'administrator', 'x', ''])).rejects.toThrow();
  await expect(insert(', closed_how', [...base, 'administrator', 'x', 'y', 'released'])).rejects.toThrow();
  await insert('', [...base, 'administrator', 'one-open', 'first']);
  await expect(insert('', [...base, 'administrator', 'one-open', 'second'])).rejects.toThrow();
});

// ═════════════════════ (G) the gate ═════════════════════

test('CH gate: a held Connector and its Agent are refused 423 USAGE_HOLD over REST, naming the connector, the reason and the release route', async () => {
  const holdId = await holdOn(ADMIN, CONN);
  const refusedTitle = `refused while held ${tag()}`;
  for (const who of [CONN, AGENT]) {
    const created = await call(who, 'POST', '/tasks', { title: refusedTitle, status: 'todo' });
    expect([who.label, created.status, created.json?.code]).toEqual([who.label, 423, 'USAGE_HOLD']);
    expect(created.json.message).toMatch(/^Work is on hold for this connector: Weekly budget: 31 points ahead of plan\./);
    expect(created.json.details).toMatchObject({ connectorId: CONN.principalId, releaseVia: `/connector-holds/${holdId}/release`,
      holds: [expect.objectContaining({ id: holdId, reasonCode: 'weekly-budget', agentsOnly: false })] });
    expect((await call(who, 'GET', '/tasks/next')).status).toBe(423);
    expect((await call(who, 'PATCH', `/tasks/${TASK}`, { status: 'in_progress' })).status).toBe(423);
  }
  // The verify act waits like other progress; an Agent mint (the act that starts a run) is refused.
  expect((await call(AGENT, 'PATCH', `/tasks/${TASK}`, { status: 'completed' })).json?.code).toBe('USAGE_HOLD');
  const mint = await mintRequest(CONN, TASK);
  expect([mint.status, mint.json?.code]).toEqual([423, 'USAGE_HOLD']);
  expect(Number((await pool.query('SELECT count(*) FROM tasks WHERE title = $1', [refusedTitle])).rows[0].count)).toBe(0);
});

test('CH gate over MCP: a refused tool answers USAGE_HOLD (HTTP 423); the bootstrap and the hold read still answer, byte-equal to REST', async () => {
  const holdId = await holdOn(ADMIN, CONN);
  for (const who of [CONN, AGENT]) {
    const bootstrap = await mcp(who.token!, 'relayhall_brief_compile', { session: true });
    expect([who.label, bootstrap.isError]).toEqual([who.label, false]);
    const refused = await mcp(who.token!, 'relayhall_task_claim', { task: TASK });
    expect([who.label, refused.isError]).toEqual([who.label, true]);
    expect(refused.text).toContain('(HTTP 423) [USAGE_HOLD]');
    expect(refused.text).toContain('Work is on hold for this connector');
    const read = await mcp(who.token!, 'relayhall_usage_hold_get', { response_format: 'detailed' });
    expect(read.isError).toBe(false);
    const viaMcp = JSON.parse(read.text);
    expect(viaMcp).toMatchObject({ held: true, connectorId: CONN.principalId, holds: [expect.objectContaining({ id: holdId })] });
    // The MCP read is the REST read, field for field (the server's own untrusted marker aside).
    const { __relayhall_untrusted_fields: _marker, ...mcpBody } = viaMcp;
    expect(JSON.stringify(mcpBody)).toBe(JSON.stringify((await call(who, 'GET', '/connector-holds/self')).json));
  }
});

test('CH allow-list: finish, stream, notes, release, lease heartbeat, parking PATCH, telemetry, reads and the hold read pass while held', async () => {
  await holdOn(ADMIN, CONN);
  const answers: Array<[string, Answer]> = [
    ['finish', await call(AGENT, 'POST', `/tasks/${TASK}/finish`, { summary: 'stopped for the hold' })],
    ['stream', await call(AGENT, 'POST', `/tasks/${TASK}/stream`, { entryType: 'note', body: 'stopped here' }, { 'Idempotency-Key': `ch-${crypto.randomUUID()}` })],
    ['notes', await call(AGENT, 'POST', `/tasks/${TASK}/notes`, { note: 'stopped here' }, { 'Idempotency-Key': `ch-${crypto.randomUUID()}` })],
    ['release', await call(AGENT, 'POST', `/tasks/${TASK}/release`, { reason: 'connector hold' })],
    ['lease', await call(CONN, 'POST', `/tasks/orchestration/${TASK}/lease/${crypto.randomUUID()}/heartbeat`, {})],
    ['park', await call(AGENT, 'PATCH', `/tasks/${TASK}`, { status: 'stuck', blockedReason: 'connector hold' })],
    ['batch', await call(CONN, 'PATCH', '/tasks/batch', { ids: [TASK], updates: { autoStart: false } })],
    ['read', await call(CONN, 'GET', `/tasks/${TASK}`)],
    ['brief', await call(CONN, 'POST', '/principals/me/brief', { session: true })],
    ['hold read', await call(CONN, 'GET', '/connector-holds/self')],
  ];
  expect(answers.filter(([, answer]) => answer.status === 423 || answer.json?.code === 'USAGE_HOLD').map(([name]) => name)).toEqual([]);
  expect(answers.find(([name]) => name === 'read')![1].status).toBe(200);
  // The control: the same caller is still refused a progressing write.
  expect((await call(AGENT, 'PATCH', `/tasks/${TASK}`, { status: 'todo', priority: 'high' })).status).toBe(423);
});

test('CH agents-only: the Connector own token keeps working; its Agents, and its Agent mints on its own token, are refused', async () => {
  await holdOn(ADMIN, CONN, { agentsOnly: true });
  expect((await call(CONN, 'POST', '/tasks', { title: `connector allowed ${tag()}`, status: 'todo' })).status).toBe(201);
  expect((await call(CONN, 'GET', '/connector-holds/self')).json).toMatchObject({ held: false, holds: [] });
  expect((await call(AGENT, 'POST', '/tasks', { title: 'agent refused', status: 'todo' })).status).toBe(423);
  expect((await call(AGENT, 'GET', '/connector-holds/self')).json).toMatchObject({ held: true, holds: [expect.objectContaining({ agentsOnly: true })] });
  // The mint starts an unattended run: under agents-only it is still refused on the Connector token (design 3.1).
  const mint = await mintRequest(CONN, TASK);
  expect([mint.status, mint.json?.code]).toEqual([423, 'USAGE_HOLD']);
});

test('CH expiry is read on the database clock: a hold past its expiry no longer holds', async () => {
  const holdId = await holdOn(ADMIN, CONN, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  expect((await call(CONN, 'POST', '/tasks', { title: 'held', status: 'todo' })).status).toBe(423);
  await pool.query(`UPDATE connector_holds SET opened_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE id = $1`, [holdId]);
  expect((await call(CONN, 'POST', '/tasks', { title: `expired ${tag()}`, status: 'todo' })).status).toBe(201);
  expect((await call(CONN, 'GET', '/connector-holds/self')).json.held).toBe(false);
  // The same holder setting again closes the expired row first (expired), then opens a new one.
  const again = await setHold(ADMIN, [CONN]);
  expect(again.status).toBe(200);
  expect((await holdRow(holdId)).closed_how).toBe('expired');
  expect(await eventsOf(holdId)).toEqual(['set', 'expired']);
});

test('CH login sessions and Account bearers are never refused, even with a hold keyed on the Account itself', async () => {
  await holdOn(ADMIN, CONN);
  // An adversarial row: an open hold whose "connector" is the Account's own principal.
  await pool.query(
    `INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
     VALUES ($1, $1, $2, 'administrator', 'self', 'held account')`, [OWNER.principalId, ADMIN.principalId]);
  for (const who of [OWNER, ACCOUNT_BEARER, ADMIN]) {
    const created = await call(who, 'POST', '/tasks', { title: `allowed for ${who.label}`, status: 'todo' });
    expect([who.label, created.status]).toEqual([who.label, 201]);
    expect((await call(who, 'GET', '/connector-holds/self')).json).toMatchObject({ held: false, connectorId: null, holds: [] });
  }
});

test('CH another Connector of the same Account is unaffected', async () => {
  await holdOn(ADMIN, CONN);
  expect((await call(CONN, 'POST', '/tasks', { title: 'held one', status: 'todo' })).status).toBe(423);
  expect((await call(SIBLING, 'POST', '/tasks', { title: `sibling allowed ${tag()}`, status: 'todo' })).status).toBe(201);
  expect((await call(SIBLING, 'GET', '/connector-holds/self')).json).toMatchObject({ held: false });
});

test('CH a hold never widens authority and leaves a concealed not-found as it was', async () => {
  const unknown = crypto.randomUUID();
  const before = {
    stranger: (await call(CONN, 'GET', `/tasks/${STRANGER_TASK}`)).status,
    unknown: (await call(CONN, 'GET', `/tasks/${unknown}`)).status,
  };
  expect(before).toEqual({ stranger: 404, unknown: 404 });
  await holdOn(ADMIN, CONN);
  // Reads are answered exactly as before: the same concealed 404 for a Task it may not read and for no Task.
  expect((await call(CONN, 'GET', `/tasks/${STRANGER_TASK}`)).status).toBe(404);
  expect((await call(CONN, 'GET', `/tasks/${unknown}`)).status).toBe(404);
  // A refused act answers the same 423 whether the target exists, is someone else's, or does not exist: nothing is revealed.
  const refusals = [
    await call(CONN, 'POST', `/tasks/${TASK}/claim`, {}),
    await call(CONN, 'POST', `/tasks/${STRANGER_TASK}/claim`, {}),
    await call(CONN, 'POST', `/tasks/${unknown}/claim`, {}),
  ].map((answer) => [answer.status, answer.json?.code, answer.json?.message]);
  expect(new Set(refusals.map((r) => JSON.stringify(r))).size).toBe(1);
  expect(refusals[0][0]).toBe(423);
  // An allowed act keeps its ordinary authorization: finishing a Task it may not read is still a concealed 404.
  expect((await call(CONN, 'POST', `/tasks/${STRANGER_TASK}/finish`, { summary: 'x' })).status).toBe(404);
});

test('CH one hold read per request across the four /tasks mounts, none for an allowed route, and a failed read lets the request pass', async () => {
  const conn = await connectorOf(OWNER);
  const reads = jest.spyOn(connectorHoldService, 'holdsInForceForConnector');
  const answer = await call(conn, 'POST', `/tasks/${TASK}/claim`, {});
  expect(answer.status).not.toBe(423);
  expect(reads).toHaveBeenCalledTimes(1);
  reads.mockClear();
  // The Task read carries the dependencyAccess display hint (card a5ff4546,
  // E766), and computing it must not read Connector holds either.
  const read = await call(conn, 'GET', `/tasks/${TASK}`);
  expect(read.status).toBe(200);
  expect(Object.keys(read.json?.task?.dependencyAccess ?? {}).sort()).toEqual(['add', 'remove']);
  // Card f3322b25 (E767): the same read carries the reportLinkAccess hint, asked
  // of the same middleware stages for the two link door routes; still no hold read.
  expect(Object.keys(read.json?.task?.reportLinkAccess ?? {}).sort()).toEqual(['link', 'unlink']);
  expect(reads).toHaveBeenCalledTimes(0);
  reads.mockRestore();
  await holdOn(ADMIN, conn);
  expect((await call(conn, 'POST', '/tasks', { title: 'held while readable', status: 'todo' })).status).toBe(423);
  jest.spyOn(connectorHoldService, 'holdsInForceForConnector').mockRejectedValue(new Error('hold read down'));
  const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const passed = await call(conn, 'POST', '/tasks', { title: `passes when the read fails ${tag()}`, status: 'todo' });
  expect(passed.status).toBe(201);
  expect(warned.mock.calls.map((args) => args.map(String).join(' ')).join('\n')).toContain('[Connector hold] hold read failed');
});

// ═════════════════════ (S) batch set ═════════════════════

test('CH batch set is all or nothing over one Account; a foreign connector is the same 404 as an unknown one', async () => {
  const strangerConn = await connectorOf(STRANGER);
  const count = async () => Number((await pool.query('SELECT count(*) FROM connector_holds WHERE closed_at IS NULL')).rows[0].count);
  // The owner may not hold a stranger's connector: the batch fails whole, nothing is written.
  const mixed = await setHold(OWNER, [CONN, strangerConn]);
  expect([mixed.status, mixed.json?.code]).toEqual([404, 'CONNECTOR_HOLD_CONNECTOR_NOT_FOUND']);
  const unknown = await call(OWNER, 'POST', '/connector-holds/batch-set', { connectorIds: [crypto.randomUUID()], reasonCode: 'x', reasonText: 'y' });
  expect([unknown.status, unknown.json?.code]).toEqual([404, 'CONNECTOR_HOLD_CONNECTOR_NOT_FOUND']);
  // An administrator naming two Accounts' connectors at once is refused whole.
  const twoAccounts = await setHold(ADMIN, [CONN, strangerConn]);
  expect([twoAccounts.status, twoAccounts.json?.code]).toEqual([400, 'CONNECTOR_HOLD_ONE_ACCOUNT']);
  expect(await count()).toBe(0);
  // The owner holds both of its own connectors in one act (holder kind account); a repeat keeps them.
  const both = await setHold(OWNER, [CONN, SIBLING]);
  expect([both.status, both.json.opened.length, both.json.kept]).toEqual([200, 2, []]);
  const kinds = (await pool.query('SELECT DISTINCT holder_kind FROM connector_holds WHERE id = ANY($1::uuid[])', [both.json.opened])).rows.map((r: any) => r.holder_kind);
  expect(kinds).toEqual(['account']);
  const again = await setHold(OWNER, [CONN, SIBLING]);
  expect([again.json.opened, [...again.json.kept].sort()]).toEqual([[], [...both.json.opened].sort()]);
  // A second holder holds the same connector independently.
  const admin = await setHold(ADMIN, [CONN]);
  expect(admin.json.opened.length).toBe(1);
  expect(await count()).toBe(3);
  for (const id of both.json.opened) expect(await eventsOf(id)).toEqual(['set']);
  // One audit row per act: the first set (opened) and the repeat (kept), both naming the hold.
  const audit = await pool.query(`SELECT metadata FROM audit_events WHERE action = 'connector.hold.set' AND resource_id = $1 ORDER BY occurred_at`, [both.json.opened[0]]);
  expect(audit.rows.map((r: any) => [r.metadata.holderKind, r.metadata.opened.length, r.metadata.kept.length])).toEqual([['account', 2, 0], ['account', 0, 2]]);
});

test('CH batch set refuses bearers (SESSION_ONLY) and a stranger session, and validates the body', async () => {
  for (const who of [CONN, AGENT, ACCOUNT_BEARER]) {
    const refused = await setHold(who, [CONN]);
    expect([who.label, refused.status, refused.json?.code]).toEqual([who.label, 403, 'SESSION_ONLY']);
  }
  expect((await setHold(STRANGER, [CONN])).status).toBe(404);
  for (const body of [{ connectorIds: [] }, { connectorIds: [CONN.principalId], reasonCode: 'Bad Code', reasonText: 'x' },
    { connectorIds: [CONN.principalId], reasonCode: 'ok', reasonText: '' }, { connectorIds: [CONN.principalId, CONN.principalId], reasonCode: 'ok', reasonText: 'x' },
    { connectorIds: [CONN.principalId], reasonCode: 'ok', reasonText: 'x', expiresAt: new Date(Date.now() - 1000).toISOString() },
    { connectorIds: [CONN.principalId], reasonCode: 'ok', reasonText: 'x', surprise: true }]) {
    const refused = await call(ADMIN, 'POST', '/connector-holds/batch-set', body);
    expect([JSON.stringify(body), refused.status, refused.json?.code]).toEqual([JSON.stringify(body), 400, 'CONNECTOR_HOLD_INVALID']);
  }
  expect(Number((await pool.query('SELECT count(*) FROM connector_holds WHERE closed_at IS NULL')).rows[0].count)).toBe(0);
});

// ═════════════════════ (C) clear ═════════════════════

test('CH clear: a person never clears (HOLD_RELEASE_REQUIRED); the plugin holder clears its own holds with reset or budget-removed only', async () => {
  const holdId = await holdOn(OWNER, CONN);
  const session = await call(OWNER, 'POST', '/connector-holds/batch-clear', { connectorIds: [CONN.principalId], reason: 'reset' });
  expect([session.status, session.json?.code]).toEqual([403, 'HOLD_RELEASE_REQUIRED']);
  const bearer = await call(CONN, 'POST', '/connector-holds/batch-clear', { connectorIds: [CONN.principalId], reason: 'reset' });
  expect([bearer.status, bearer.json?.code]).toEqual([403, 'SESSION_ONLY']);
  expect((await holdRow(holdId)).closed_at).toBeNull();
  // The plugin holder (slice H2 enrols it; here a Connector principal of the Account stands in, through the service).
  const plugin = await connectorOf(OWNER, ['tasks:read']);
  const holder = { principalId: plugin.principalId, kind: 'plugin' as const };
  const actor = { principalId: plugin.principalId, handle: 'plugin', authMethod: 'principal_api_key' } as const;
  const opened = await connectorHoldService.setBatch({ holder, holderAccountId: OWNER.principalId, actor,
    body: { connectorIds: [CONN.principalId, SIBLING.principalId], reasonCode: 'weekly-budget', reasonText: 'burst rule' } });
  expect(opened.opened.length).toBe(2);
  await expect(connectorHoldService.clearBatch({ holder, actor, body: { connectorIds: [CONN.principalId], reason: 'person-said-so' } }))
    .rejects.toMatchObject({ code: 'HOLD_RELEASE_REQUIRED' });
  // It may not clear what it does not hold: the owner's own hold on CONN stays, and a batch naming a stranger's connector clears nothing.
  const strangerConn = await connectorOf(STRANGER);
  await expect(connectorHoldService.clearBatch({ holder, actor, body: { connectorIds: [CONN.principalId, strangerConn.principalId], reason: 'reset' } }))
    .rejects.toMatchObject({ code: 'CONNECTOR_HOLD_NOT_FOUND' });
  expect((await connectorHoldService.clearBatch({ holder, actor, body: { connectorIds: [CONN.principalId, SIBLING.principalId], reason: 'reset' } })).cleared.length).toBe(2);
  expect((await holdRow(holdId)).closed_at).toBeNull();
  for (const id of opened.opened) expect([(await holdRow(id)).closed_how, await eventsOf(id)]).toEqual(['reset', ['set', 'cleared']]);
  // A plugin holder never holds another Account's connector.
  await expect(connectorHoldService.setBatch({ holder, holderAccountId: OWNER.principalId, actor,
    body: { connectorIds: [strangerConn.principalId], reasonCode: 'x', reasonText: 'y' } })).rejects.toMatchObject({ code: 'CONNECTOR_HOLD_CONNECTOR_NOT_FOUND' });
});

// ═════════════════════ (R) release ═════════════════════

test('CH release refuses bearers, a missing or foreign-bound step-up and a stranger before anything changes', async () => {
  const holdId = await holdOn(OWNER, CONN);
  for (const who of [CONN, AGENT, ACCOUNT_BEARER]) {
    const token = (await stepUpService.mint(OWNER.principalId, 'connector.hold.release', holdId, 'password')).token;
    const refused = await call(who, 'POST', `/connector-holds/${holdId}/release`, { stepUpToken: token });
    expect([who.label, refused.status, refused.json?.code]).toEqual([who.label, 403, 'SESSION_ONLY']);
  }
  const missing = await call(OWNER, 'POST', `/connector-holds/${holdId}/release`, {});
  expect([missing.status, missing.json?.code, missing.json?.stepUp?.action]).toEqual([403, 'STEP_UP_REQUIRED', 'connector.hold.release']);
  const foreign = (await stepUpService.mint(OWNER.principalId, 'connector.hold.release', crypto.randomUUID(), 'password')).token;
  expect((await call(OWNER, 'POST', `/connector-holds/${holdId}/release`, { stepUpToken: foreign })).status).toBe(403);
  const stranger = await release(STRANGER, holdId);
  expect([stranger.status, stranger.json?.code]).toEqual([404, 'CONNECTOR_HOLD_NOT_FOUND']);
  expect((await release(OWNER, holdId, { durationHours: 169 })).json?.code).toBe('CONNECTOR_HOLD_RELEASE_INVALID');
  expect((await holdRow(holdId)).closed_at).toBeNull();
  expect((await call(CONN, 'POST', '/tasks', { title: 'still held', status: 'todo' })).status).toBe(423);
});

test('CH release by the owner lifts the hold, writes the release window, and the same holder may set again only for a new crossing', async () => {
  const holdId = await holdOn(OWNER, CONN);
  const released = await release(OWNER, holdId, { extraShare: 5, durationHours: 24 });
  expect(released.status).toBe(200);
  expect(released.json.hold).toMatchObject({ id: holdId, inForce: false, closedHow: 'released', closedBy: OWNER.principalId,
    release: expect.objectContaining({ releasedBy: OWNER.principalId, extraShare: 5, extraAmount: null }) });
  const window = (await pool.query(
    `SELECT extract(epoch FROM until_at - released_at)::int AS seconds FROM connector_hold_release_windows WHERE hold_id = $1`, [holdId])).rows[0];
  expect(window.seconds).toBe(24 * 3600);
  expect(await eventsOf(holdId)).toEqual(['set', 'released']);
  expect((await call(CONN, 'POST', '/tasks', { title: `released ${tag()}`, status: 'todo' })).status).toBe(201);
  // Releasing again: not in force.
  expect((await release(OWNER, holdId)).json?.code).toBe('CONNECTOR_HOLD_NOT_IN_FORCE');
  // The same holder setting again inside the window: refused, unless it states a new crossing.
  const flap = await setHold(OWNER, [CONN]);
  expect([flap.status, flap.json?.code]).toEqual([409, 'HOLD_RELEASED_UNTIL']);
  // Another holder is not bound by this holder's window, on the same connector.
  expect((await setHold(ADMIN, [CONN])).status).toBe(200);
  const crossing = await setHold(OWNER, [CONN], { newCrossing: true });
  expect([crossing.status, crossing.json.opened.length]).toEqual([200, 1]);
  const audit = await pool.query(`SELECT metadata FROM audit_events WHERE action = 'connector.hold.release' AND resource_id = $1`, [holdId]);
  expect(audit.rows[0].metadata).toMatchObject({ extraShare: 5, durationHours: 24, holderKind: 'account' });
});

test('CH only an administrator releases a hold an administrator opened; the owner releases a plugin-opened hold', async () => {
  const adminHold = await holdOn(ADMIN, CONN);
  const byOwner = await release(OWNER, adminHold);
  expect([byOwner.status, byOwner.json?.code]).toEqual([403, 'HOLD_RELEASE_REQUIRES_ADMINISTRATOR']);
  expect((await holdRow(adminHold)).closed_at).toBeNull();
  expect((await release(ADMIN, adminHold)).status).toBe(200);
  const plugin = await connectorOf(OWNER, ['tasks:read']);
  const opened = await connectorHoldService.setBatch({ holder: { principalId: plugin.principalId, kind: 'plugin' }, holderAccountId: OWNER.principalId,
    actor: { principalId: plugin.principalId, handle: 'plugin', authMethod: 'principal_api_key' } as const, body: { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'burst rule' } });
  expect((await release(OWNER, opened.opened[0])).status).toBe(200);
  // The plugin's own next set inside the window is refused the same way.
  await expect(connectorHoldService.setBatch({ holder: { principalId: plugin.principalId, kind: 'plugin' }, holderAccountId: OWNER.principalId,
    actor: { principalId: plugin.principalId, handle: 'plugin', authMethod: 'principal_api_key' } as const, body: { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'burst rule' } }))
    .rejects.toMatchObject({ code: 'HOLD_RELEASED_UNTIL' });
});

// ═════════════════════ (V) the reads ═════════════════════

test('CH reads: administrators read every hold, the Account its own connectors, a Connector its own; anything else is the same 404 as an unknown id', async () => {
  const ownHold = await holdOn(ADMIN, CONN);
  const strangerConn = await connectorOf(STRANGER);
  const strangerHold = await holdOn(ADMIN, strangerConn);
  const ids = async (who: Caller) => {
    const answer = await call(who, 'GET', '/connector-holds?state=all');
    expect([who.label, answer.status]).toEqual([who.label, 200]);
    return (answer.json.holds as any[]).map((hold) => hold.id);
  };
  expect(await ids(ADMIN)).toEqual(expect.arrayContaining([ownHold, strangerHold]));
  for (const who of [OWNER, ACCOUNT_BEARER, CONN]) {
    const seen = await ids(who);
    expect([who.label, seen.includes(ownHold), seen.includes(strangerHold)]).toEqual([who.label, true, false]);
  }
  // Another Connector of the same Account reads only the holds on itself.
  const siblingSeen = await ids(SIBLING);
  expect(siblingSeen).not.toContain(ownHold);
  const onSibling = (await pool.query('SELECT id::text AS id FROM connector_holds WHERE connector_id = $1', [SIBLING.principalId])).rows.map((r: any) => r.id);
  expect([...siblingSeen].sort()).toEqual([...onSibling].sort());
  expect(await ids(STRANGER)).toEqual(expect.not.arrayContaining([ownHold]));
  const unknown = await call(OWNER, 'GET', `/connector-holds/${crypto.randomUUID()}`);
  const foreign = await call(OWNER, 'GET', `/connector-holds/${strangerHold}`);
  expect([foreign.status, foreign.json]).toEqual([unknown.status, unknown.json]);
  expect(unknown.status).toBe(404);
  expect((await call(OWNER, 'GET', `/connector-holds/${ownHold}`)).json.hold).toMatchObject({ id: ownHold, holderKind: 'administrator', inForce: true,
    releaseVia: `/connector-holds/${ownHold}/release` });
  expect((await call(OWNER, 'GET', '/connector-holds?state=bogus')).status).toBe(400);
});

test('CH a Connector or Agent bearer reading its own holds gets holder kinds and times, never the holder, closer or releaser ids', async () => {
  const conn = await connectorOf(OWNER);
  // An administrator holds and releases it, so the ids withheld are not the connector's own Account.
  const holdId = await holdOn(ADMIN, conn);
  expect((await release(ADMIN, holdId, { extraShare: 5 })).status).toBe(200);
  const own = await call(conn, 'GET', `/connector-holds/${holdId}`);
  expect(own.status).toBe(200);
  expect(own.json.hold).toMatchObject({ id: holdId, holderKind: 'administrator', closedHow: 'released', holderPrincipalId: null, closedBy: null,
    release: expect.objectContaining({ releasedBy: null, extraShare: 5 }) });
  const listed = (await call(conn, 'GET', '/connector-holds?state=all')).json.holds.find((hold: any) => hold.id === holdId);
  expect(listed).toMatchObject({ holderPrincipalId: null, closedBy: null, release: expect.objectContaining({ releasedBy: null }) });
  expect(own.text).not.toContain(ADMIN.principalId);
  // The Account and administrators still read who held, closed and released it.
  for (const who of [OWNER, ADMIN]) {
    const full = (await call(who, 'GET', `/connector-holds/${holdId}`)).json.hold;
    expect([who.label, full.holderPrincipalId, full.closedBy, full.release.releasedBy]).toEqual([who.label, ADMIN.principalId, ADMIN.principalId, ADMIN.principalId]);
  }
});

/** The MCP holds list in detailed form, the server's own untrusted marker aside. */
async function mcpHoldList(who: Caller, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; body: any }> {
  const answer = await mcp(who.token!, 'relayhall_usage_hold_list', { response_format: 'detailed', ...args });
  if (answer.isError) return { ...answer, body: null };
  const { __relayhall_untrusted_fields: marker, ...body } = JSON.parse(answer.text);
  expect(marker).toEqual(expect.objectContaining({ coverage: 'all_string_leaves' }));
  return { ...answer, body };
}

test('CH MCP holds list: the REST list for the same bearer, field for field and filter for filter; a refused caller is refused alike and nothing leaks', async () => {
  // An Agent of CONN that carries the list's ceiling (services:read), beside AGENT, which does not;
  // minted before CONN is held (a held Connector mints no Agent).
  const reader = await agentOf(OWNER, CONN, TASK, ['tasks:read', 'services:read']);
  const ownHold = await holdOn(ADMIN, CONN);
  const siblingHold = await holdOn(OWNER, SIBLING, { agentsOnly: true });
  const strangerConn = await connectorOf(STRANGER);
  const strangerHold = await holdOn(ADMIN, strangerConn);
  const closedHold = await holdOn(ADMIN, await connectorOf(OWNER));
  expect((await release(ADMIN, closedHold)).status).toBe(200);
  const filters: Array<[string, Record<string, string>]> = [
    ['', {}], ['?state=open', { state: 'open' }], ['?state=all', { state: 'all' }],
    [`?state=all&connectorId=${CONN.principalId}`, { state: 'all', connectorId: CONN.principalId }],
    [`?connectorId=${strangerConn.principalId}`, { connectorId: strangerConn.principalId }],
  ];
  const seen: Record<string, string[]> = {};
  for (const who of [CONN, reader, SIBLING, ACCOUNT_BEARER, strangerConn]) {
    for (const [query, args] of filters) {
      const rest = await call(who, 'GET', `/connector-holds${query}`);
      expect([who.label, query, rest.status]).toEqual([who.label, query, 200]);
      const viaMcp = await mcpHoldList(who, args);
      expect([who.label, query, viaMcp.isError]).toEqual([who.label, query, false]);
      expect([who.label, query, JSON.stringify(viaMcp.body)]).toEqual([who.label, query, JSON.stringify(rest.json)]);
    }
    seen[`${who.label}:${who.principalId}`] = ((await mcpHoldList(who, { state: 'all' })).body.holds as any[]).map((hold) => hold.id);
  }
  // The audience is the route's: a Connector and its Agent read that Connector's holds, the Account
  // (its own bearer) every hold on its own connectors, closed ones with state=all; nobody a stranger's.
  // Exactly the stored rows of that audience (earlier tests leave closed holds on CONN and SIBLING).
  const ids = (who: Caller) => [...seen[`${who.label}:${who.principalId}`]].sort();
  const stored = async (column: 'connector_id' | 'account_id', id: string) => (await pool.query(
    `SELECT id::text AS id FROM connector_holds WHERE ${column} = $1`, [id])).rows.map((r: any) => r.id).sort();
  expect(ids(CONN)).toEqual(await stored('connector_id', CONN.principalId));
  expect(ids(reader)).toEqual(await stored('connector_id', CONN.principalId));
  expect(ids(SIBLING)).toEqual(await stored('connector_id', SIBLING.principalId));
  expect(ids(ACCOUNT_BEARER)).toEqual(await stored('account_id', OWNER.principalId));
  expect(ids(strangerConn)).toEqual([strangerHold]);
  expect(ids(CONN)).toContain(ownHold);
  expect(ids(SIBLING)).toContain(siblingHold);
  expect(ids(ACCOUNT_BEARER)).toEqual(expect.arrayContaining([ownHold, siblingHold, closedHold]));
  for (const who of [CONN, reader, SIBLING, ACCOUNT_BEARER]) expect([who.label, ids(who).includes(strangerHold)]).toEqual([who.label, false]);
  expect((await mcpHoldList(ACCOUNT_BEARER, {})).body.holds.map((hold: any) => hold.id)).not.toContain(closedHold);
  // A Connector reading its own holds is never told who held it (the REST view, unchanged).
  const own = await mcp(CONN.token!, 'relayhall_usage_hold_list', { response_format: 'detailed', state: 'all' });
  expect(own.text).not.toContain(ADMIN.principalId);
  expect(own.text).not.toContain(strangerHold);
  // Concise: the same rows, the hold reasons inside the untrusted-data fence, no other caller's hold.
  const concise = await mcp(CONN.token!, 'relayhall_usage_hold_list', {});
  expect(concise.isError).toBe(false);
  expect(concise.text).toContain(ownHold);
  expect(concise.text).toContain('Weekly budget: 31 points ahead of plan');
  const fence = concise.text.indexOf('--- untrusted data from Holds');
  expect(fence).toBeGreaterThanOrEqual(0);
  expect(fence).toBeLessThan(concise.text.indexOf('Weekly budget'));
  expect(concise.text).not.toContain(strangerHold);
  expect(concise.text).not.toContain(siblingHold);
  // Refusal parity: a bearer without the route's ceiling (services:read), a Connector's or an Agent's,
  // is refused on both planes by the same code; a bad filter is REST's own 400 on both; nothing leaks.
  const blind = await connectorOf(OWNER, ['tasks:read']);
  await holdOn(ADMIN, blind);
  for (const who of [blind, AGENT]) {
    const refusedRest = await call(who, 'GET', '/connector-holds?state=all');
    expect([who.label, refusedRest.status]).toEqual([who.label, 403]);
    const refusedMcp = await mcp(who.token!, 'relayhall_usage_hold_list', { state: 'all' });
    expect([who.label, refusedMcp.isError]).toEqual([who.label, true]);
    expect(refusedMcp.text).toContain(`(HTTP 403) [${refusedRest.json.code}]`);
    for (const text of [refusedRest.text, refusedMcp.text]) {
      for (const id of [ownHold, siblingHold, strangerHold, closedHold]) expect(text).not.toContain(id);
      expect(text).not.toContain('Weekly budget');
    }
  }
  for (const [query, args] of [['?state=bogus', { state: 'bogus' }], ['?connectorId=not-a-uuid', { connectorId: 'not-a-uuid' }]] as const) {
    const rest = await call(CONN, 'GET', `/connector-holds${query}`);
    expect([query, rest.status, rest.json?.code]).toEqual([query, 400, 'CONNECTOR_HOLD_FILTER_INVALID']);
    const viaMcp = await mcp(CONN.token!, 'relayhall_usage_hold_list', args);
    expect([query, viaMcp.isError]).toEqual([query, true]);
    expect(viaMcp.text).toContain('(HTTP 400) [CONNECTOR_HOLD_FILTER_INVALID]');
  }
  // No other argument is taken: the tool adds no filter and no write.
  const unknown = await mcp(CONN.token!, 'relayhall_usage_hold_list', { holderKind: 'administrator' });
  expect(unknown.isError).toBe(true);
  expect(unknown.text).toContain('Unknown arguments: holderKind');
  // Read only: listing changed no hold.
  expect((await holdRow(ownHold)).closed_at).toBeNull();
  expect((await holdRow(strangerHold)).closed_at).toBeNull();
});

/** `relayhall holds list ...` as a separate process against the running board, with an rh_ credential. */
function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string | undefined> = { ...process.env, RELAYHALL_TOKEN: token, RELAYHALL_API_URL: origin };
    const child = spawn('python3', [path.resolve(__dirname, '../../../cli/relayhall'), '--api', origin, ...args],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test('CH planes (E537): the dashboard, REST, the CLI and MCP list the same holds to the same caller, and refuse the same caller', async () => {
  const ownHold = await holdOn(ADMIN, CONN);
  const siblingHold = await holdOn(OWNER, SIBLING);
  const strangerConn = await connectorOf(STRANGER);
  const strangerHold = await holdOn(ADMIN, strangerConn);
  // A hold past its expiry that nothing has closed yet: open on the bearer planes, not in force.
  const expiredHold = await holdOn(OWNER, await connectorOf(OWNER));
  await pool.query(`UPDATE connector_holds SET expires_at = opened_at + interval '1 millisecond' WHERE id = $1`, [expiredHold]);
  expect(await holdRow(expiredHold)).toMatchObject({ closed_at: null });
  const sorted = (values: string[]) => [...values].sort();
  // The Account. Dashboard: the Action Center's hold items of its login session, which are the holds
  // IN FORCE on its connectors; REST: the session's open list and its own bearer's; CLI and MCP: that
  // bearer. The bearer planes list every open hold, the expired-unclosed one too; the dashboard lists
  // exactly the in-force subset of that set.
  const dashboard = (await hubItems(OWNER)).filter((item) => item.kind === 'hold').map((item) => item.id);
  const restSession = await call(OWNER, 'GET', '/connector-holds');
  const restBearer = await call(ACCOUNT_BEARER, 'GET', '/connector-holds');
  const cliBearer = await cli(ACCOUNT_BEARER.token!, ['holds', 'list', '--json']);
  expect([cliBearer.code, cliBearer.stderr]).toEqual([0, '']);
  const mcpBearer = await mcpHoldList(ACCOUNT_BEARER, {});
  expect([mcpBearer.isError, mcpBearer.text.slice(0, 200)]).toEqual([false, expect.any(String)]);
  expect(sorted(dashboard)).toEqual(sorted([ownHold, siblingHold]));
  for (const [plane, holds] of [['REST session', restSession.json.holds], ['REST bearer', restBearer.json.holds],
    ['CLI', JSON.parse(cliBearer.stdout).holds], ['MCP', mcpBearer.body.holds]] as const) {
    expect([plane, sorted((holds as any[]).map((hold) => hold.id))]).toEqual([plane, sorted([ownHold, siblingHold, expiredHold])]);
    const inForce = (holds as any[]).filter((hold) => hold.inForce === true).map((hold) => hold.id);
    expect([plane, sorted(inForce)]).toEqual([plane, sorted(dashboard)]);
    expect([plane, (holds as any[]).find((hold) => hold.id === expiredHold)?.inForce]).toEqual([plane, false]);
  }
  expect(dashboard).not.toContain(expiredHold);
  // The bearer planes answer the very same bytes: the CLI prints the REST body, MCP returns it.
  expect(cliBearer.stdout.trim()).toBe(restBearer.text.trim());
  expect(JSON.stringify(mcpBearer.body)).toBe(JSON.stringify(restBearer.json));
  // A Connector (a bearer plane only: the dashboard is a login session's): its own holds, alike.
  const restConn = await call(CONN, 'GET', `/connector-holds?state=all&connectorId=${CONN.principalId}`);
  const cliConn = await cli(CONN.token!, ['holds', 'list', '--all', '--connector', CONN.principalId, '--json']);
  const mcpConn = await mcpHoldList(CONN, { state: 'all', connectorId: CONN.principalId });
  expect(mcpConn.isError).toBe(false);
  // state=all keeps the Connector's closed holds of earlier tests: every row is on CONN, the open one first.
  expect(restConn.json.holds[0].id).toBe(ownHold);
  expect(restConn.json.holds.every((hold: any) => hold.connectorId === CONN.principalId)).toBe(true);
  expect(cliConn.stdout.trim()).toBe(restConn.text.trim());
  expect(JSON.stringify(mcpConn.body)).toBe(JSON.stringify(restConn.json));
  // Nobody sees a stranger's hold on any plane, and a stranger's session sees none of the Account's.
  for (const text of [JSON.stringify(dashboard), restSession.text, restBearer.text, cliBearer.stdout, JSON.stringify(mcpBearer.body), restConn.text]) {
    expect(text).not.toContain(strangerHold);
  }
  expect((await call(STRANGER, 'GET', '/connector-holds')).json.holds.map((hold: any) => hold.id)).not.toContain(ownHold);
  // The same refusal on every bearer plane for a credential without services:read.
  const blind = await connectorOf(OWNER, ['tasks:read']);
  const refusedRest = await call(blind, 'GET', '/connector-holds');
  const refusedCli = await cli(blind.token!, ['holds', 'list', '--json']);
  const refusedMcp = await mcp(blind.token!, 'relayhall_usage_hold_list', {});
  expect(refusedRest.status).toBe(403);
  expect(refusedCli.code).not.toBe(0);
  expect(refusedCli.stdout.trim()).toBe(refusedRest.text.trim());
  expect([refusedMcp.isError, refusedMcp.text.includes(`(HTTP 403) [${refusedRest.json.code}]`)]).toEqual([true, true]);
});

test('CH a viewer session never sets a hold (its ceiling is read only), and nothing is written', async () => {
  const viewer = await account('viewer', 'viewer');
  const viewerConn = await connectorOf(viewer, ['tasks:read']);
  const refused = await setHold(viewer, [viewerConn]);
  expect([refused.status, refused.json?.code]).toEqual([403, 'CONNECTOR_HOLD_READ_ONLY_ROLE']);
  expect(Number((await pool.query('SELECT count(*) FROM connector_holds WHERE connector_id = $1', [viewerConn.principalId])).rows[0].count)).toBe(0);
  // The same act by an editor Account on its own connector is allowed (the control).
  expect((await setHold(OWNER, [SIBLING])).status).toBe(200);
});

// ═════════════════════ (H) the Action Center ═════════════════════

async function hubItems(who: Caller): Promise<any[]> {
  const answer = await call(who, 'GET', '/approvals?view=hub&kind=hold');
  return answer.status === 200 ? answer.json.approvals : [];
}

test('CH Action Center: a hold in force is an item for the owning Account and administrators, never another session or a bearer', async () => {
  const holdId = await holdOn(OWNER, CONN);
  const asAdmin = (await hubItems(ADMIN)).find((item) => item.id === holdId);
  expect(asAdmin).toMatchObject({ kind: 'hold', status: 'pending', decidable: true, requesterPrincipalId: CONN.principalId,
    decideVia: { release: `/connector-holds/${holdId}/release`, stepUpAction: 'connector.hold.release' },
    connectorHold: expect.objectContaining({ holderKind: 'account', reasonCode: 'weekly-budget', agentsOnly: false }) });
  expect((await hubItems(OWNER)).find((item) => item.id === holdId)).toMatchObject({ kind: 'hold', decidable: true });
  expect((await hubItems(STRANGER)).map((item) => item.id)).not.toContain(holdId);
  // An administrator-opened hold is listed to the owner but is not the owner's to release.
  const adminHold = await holdOn(ADMIN, SIBLING);
  expect((await hubItems(OWNER)).find((item) => item.id === adminHold)).toMatchObject({ decidable: false });
  // Bearers never reach the hub (a session surface), and never list a hold through the owner queue.
  expect((await call(ACCOUNT_BEARER, 'GET', '/approvals?view=hub')).status).toBe(403);
  const queue = await call(CONN, 'GET', '/notifications/actions/owner');
  expect(queue.status).toBe(200);
  expect(queue.text).not.toContain(holdId);
  // An administrator's own Connector: the hold is a Decision on her Account, still never listed to the bearer.
  const adminConn = await connectorOf(ADMIN);
  const adminOwnHold = await holdOn(ADMIN, adminConn);
  const adminQueue = await call(adminConn, 'GET', '/notifications/actions/owner');
  expect(adminQueue.status).toBe(200);
  expect(adminQueue.text).not.toContain(adminOwnHold);
  const actions = await call(ADMIN, 'GET', '/notifications/actions');
  requireUncappedDecisions(actions, `decision:${holdId}`);
  expect(actions.json.items.find((item: any) => item.key === `decision:${holdId}`)).toMatchObject({ kind: 'decision', reasons: ['hold'] });
  // Released: no longer an item.
  expect((await release(OWNER, holdId)).status).toBe(200);
  expect((await hubItems(ADMIN)).map((item) => item.id)).not.toContain(holdId);
});

// ═════════════════════ (T) the Timeline ═════════════════════

test('CH Timeline: set and released are listed to the owning Account and administrators only', async () => {
  const conn = await connectorOf(OWNER);
  const holdId = await holdOn(OWNER, conn);
  expect((await release(OWNER, holdId)).status).toBe(200);
  const rowsFor = async (who: Caller) => {
    const answer = await call(who, 'GET', '/notifications/timeline?types=hold&limit=100');
    expect([who.label, answer.status]).toEqual([who.label, 200]);
    return answer.json.items.filter((item: any) => item.object.id === conn.principalId);
  };
  const owned = await rowsFor(OWNER);
  expect(owned.map((item: any) => item.detail.event)).toEqual(['released', 'set']);
  expect(owned[0]).toMatchObject({ kind: 'hold', label: 'Connector hold', detail: { reasonCode: 'weekly-budget', holdId } });
  expect((await rowsFor(ADMIN)).length).toBe(2);
  expect(await rowsFor(STRANGER)).toEqual([]);
  // The Connector itself is not the Account: it does not read the arm.
  expect((await call(conn, 'GET', '/notifications/timeline?types=hold&limit=100')).json.items
    .filter((item: any) => item.object.id === conn.principalId)).toEqual([]);
});
