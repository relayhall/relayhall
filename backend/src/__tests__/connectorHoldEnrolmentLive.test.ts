/**
 * The per-Account hold Connector and its reads (owner ruling E492, the Budgets
 * design sections 3.2 and 3.3; slice H2), over a REAL disposable PostgreSQL,
 * the PRODUCTION routers behind the real authentication and
 * shared-authorization middleware, the in-process MCP ingress, real login
 * sessions, real credentials and real step-up tokens. It measures, on stored
 * rows:
 *
 *   (M) migration 173: replay-safe, its tables, CHECKs and indexes by name;
 *   (A) the vocabulary amendment: holds:write carried alone, never on an
 *       Agent, the hold Connector's scopes fixed, no Agent under it;
 *   (E) enrolment and leaving: login session + step-up, viewers refused, one
 *       live enrolment, the secret once, out of My connections, audit;
 *   (H) the holder: sets and clears on its own Account only, exempt itself,
 *       REST only (never MCP), reaching no route outside its family, and a
 *       holds:write credential without a live enrolment holding nothing;
 *   (R) the reads: observations (and durationMinutes), hourly rollups,
 *       release windows, the batched pass; narrowed to one Account, the
 *       Account's own session reading the same rows, foreign ids selecting
 *       nothing; the retention prune.
 *
 * DESTRUCTIVE: writes principals, services, credentials, sessions, step-up
 * tokens, holds, observations, telemetry and audit rows. It refuses any
 * deployment database and any non-local host, and FAILS (never skips) without
 * a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit, type Queryable } from './support/migrationReplay';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the hold Connector is measured on stored rows, so this suite never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The hold Connector suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  // A deterministic TEST pepper so the envelope ingest of the rollup fixtures is accepted.
  RELAYHALL_TELEMETRY_PEPPERS: process.env.RELAYHALL_TELEMETRY_PEPPERS || JSON.stringify({ testpepper: Buffer.alloc(32, 7).toString('base64') }),
  RELAYHALL_TELEMETRY_ACTIVE_PEPPER: process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper',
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
const { connectorHoldEnrolmentService } = require('../services/ConnectorHoldEnrolmentService');
const { connectorHoldService } = require('../services/ConnectorHoldService');
const { validateRequestedScopes } = require('../services/AgentMintService');
const { ALL_SCOPES, MINTABLE_SCOPES } = require('../utils/scopeMap');
const mcpHttp = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const MIGRATION_FILE = path.join(__dirname, '..', 'migrations', '173_connector_hold_enrolments.sql');

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const raw = typeof body === 'string';
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...who.headers, ...extra },
    body: body === undefined ? undefined : (raw ? body as string : JSON.stringify(body)),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ status: number; isError: boolean; text: string }> {
  const response = await fetch(`${origin}${mcpHttp.MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, isError: response.status >= 400 || Boolean(json?.result?.isError || json?.error), text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');

async function account(role: string, label: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`he-${label}-${tag()}`, role]);
  const principalId = String(created.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

/** A registered Connector of `owner` that declares the quota-reporting product, with a bearer credential. */
async function connectorOf(owner: Caller, scopes: string[] = ['tasks:read', 'tasks:write', 'telemetry:write', 'services:read']): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'hold enrolment suite connector', $3::jsonb) RETURNING id`,
    [`he-connector-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const descriptor = { telemetry: { tier: 'presence', products: ['usage-reporter'] } };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $1, 'hold enrolment suite', 'connector', 'published', $2, 1) RETURNING id`, [`he-conn-${tag()}`, principalId]);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
     VALUES ($1, 1, $2::jsonb, $3, NULL)`,
    [String(service.rows[0].id), JSON.stringify(descriptor), crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')]);
  const issued = await principalService.issueCredential({ principalId, scopes, label: `he-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** A bare Agent principal row under `parentId`, bound to a fresh Task of the owner (the shape the CHECK admits). */
async function agentRow(parentId: string): Promise<{ rows: Array<{ id: string }> }> {
  const task = await call(OWNER, 'POST', '/tasks', { title: `he agent task ${tag()}`, status: 'todo' });
  expect(task.status).toBe(201);
  return pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id) VALUES ('agent', $1, $1, 'active', $2, $3) RETURNING id`,
    [`he-agent-${tag()}`, parentId, String(task.json.task.id)]);
}

async function stepUp(who: Caller, action: string, target: string): Promise<string> {
  return (await stepUpService.mint(who.principalId, action, target, 'password')).token;
}

/** Enrol `who` through the REAL route with a real step-up; returns the hold Connector as a caller. */
async function enrol(who: Caller): Promise<Caller & { enrolmentId: string }> {
  const answer = await call(who, 'POST', '/connector-holds/enrolment', { stepUpToken: await stepUp(who, 'connector.hold.enrol', who.principalId) });
  expect([answer.status, answer.json?.credential?.scopes]).toEqual([201, ['holds:write']]);
  const secret = String(answer.json.credential.secretOnce);
  return { label: 'holder', principalId: String(answer.json.enrolment.connectorId), enrolmentId: String(answer.json.enrolment.id),
    token: secret, headers: { Authorization: `Bearer ${secret}` } };
}

async function leave(who: Caller): Promise<Answer> {
  const live = (await pool.query('SELECT id::text AS id FROM connector_hold_enrolments WHERE account_id = $1 AND left_at IS NULL', [who.principalId])).rows[0];
  return call(who, 'POST', '/connector-holds/enrolment/leave', { stepUpToken: await stepUp(who, 'connector.hold.leave', String(live?.id ?? crypto.randomUUID())) });
}

async function leaveIfEnrolled(who: Caller): Promise<void> {
  const live = await pool.query('SELECT 1 FROM connector_hold_enrolments WHERE account_id = $1 AND left_at IS NULL', [who.principalId]);
  if (live.rows.length > 0) expect((await leave(who)).status).toBe(200);
}

function quota(windows: Array<Record<string, unknown>>, observedAt: string, providerAccountId = 'acct-1'): Record<string, unknown> {
  return { schemaVersion: 'rh.usage-quota/1', sourceProduct: 'usage-reporter', provider: 'openai', providerAccountId,
    label: 'Fixture account', observedAt, status: 'reported', windows };
}

/** Post a quota snapshot through the REAL ingest route, past the per-connector one-per-second limit. */
async function postQuota(who: Caller, body: Record<string, unknown>): Promise<Answer> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const answer = await call(who, 'POST', '/telemetry/quotas', body);
    if (answer.status !== 429) return answer;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('the quota fixture stayed rate limited');
}

function envelope(index: number, occurredAt: string, cost: number): Record<string, unknown> {
  return {
    schema_version: 'rh.ai.telemetry/1.0', event_id: `evt-he-${tag()}-${index}`, occurred_at: occurredAt,
    source: { product: 'usage-reporter', adapter: 'he-adapter', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested' },
    correlation: { session_id: `he-session-${index}` }, kind: 'model_call', phase: 'completed',
    model: { provider: 'anthropic', resolved: 'fixture-model', operation: 'chat' },
    usage: { input_tokens: 100, output_tokens: 20, cached_read_tokens: 5, reasoning_tokens: 3, requests: 1,
      cost: { amount: cost, currency: 'USD', basis: 'estimated' } },
    outcome: { status: 'ok' },
  };
}

let OWNER: Caller; let ADMIN: Caller; let STRANGER: Caller; let VIEWER: Caller;
let CONN: Caller; let SIBLING: Caller; let STRANGER_CONN: Caller;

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
  VIEWER = await account('viewer', 'viewer');
  CONN = await connectorOf(OWNER);
  SIBLING = await connectorOf(OWNER);
  STRANGER_CONN = await connectorOf(STRANGER);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// Each test starts with no open hold and no open release window on THIS suite's Accounts, and none enrolled.
beforeEach(async () => {
  const mine = [OWNER, STRANGER, ADMIN, VIEWER].map((who) => who.principalId);
  await pool.query(`UPDATE connector_holds SET closed_at = now(), closed_how = 'reset' WHERE closed_at IS NULL AND account_id = ANY($1::uuid[])`, [mine]);
  await pool.query(`DELETE FROM connector_hold_release_windows w USING connector_holds h
    WHERE h.id = w.hold_id AND w.until_at > now() AND h.account_id = ANY($1::uuid[])`, [mine]);
  for (const who of [OWNER, STRANGER, ADMIN]) await leaveIfEnrolled(who);
});

// ═════════════════════ (M) migration 173 ═════════════════════

async function catalog(q: Queryable = pool): Promise<string> {
  const rows = await q.query(
    `SELECT 'c:' || conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid) AS item FROM pg_constraint
      WHERE conrelid IN ('connector_hold_enrolments'::regclass, 'usage_quota_observations'::regclass)
     UNION ALL
     SELECT 'i:' || indexname || ':' || indexdef FROM pg_indexes
      WHERE tablename IN ('connector_hold_enrolments', 'usage_quota_observations')
     UNION ALL
     SELECT 'col:' || table_name || '.' || column_name || ':' || data_type || ':' || is_nullable FROM information_schema.columns
      WHERE table_name IN ('connector_hold_enrolments', 'usage_quota_observations')
     ORDER BY 1`);
  return rows.rows.map((r: any) => r.item).join('\n');
}

test('HE migration 173: replay-safe, the two tables and their CHECKs and indexes by name, no transaction control', async () => {
  const sql = fs.readFileSync(MIGRATION_FILE, 'utf8');
  const once = await replayInRolledBackTransaction(pool, 'the replay of migration 173', async (client) => {
    await setAsideRowsOnlyLaterMigrationsAdmit(client, path.basename(MIGRATION_FILE));
    const before = await catalog(client);
    await client.query(sql);
    const first = await catalog(client);
    expect(first).toBe(before);
    await client.query(sql);
    expect(await catalog(client)).toBe(first);
    return first;
  });
  expect(sql.replace(/--[^\n]*/g, '')).not.toMatch(/^\s*(COMMIT|BEGIN|ROLLBACK|START\s+TRANSACTION|END)\s*;/im);
  for (const name of ['connector_hold_enrolments_connector_unique', 'connector_hold_enrolments_not_self', 'connector_hold_enrolments_left_after',
    'connector_hold_enrolments_one_live', 'usage_quota_observations_used', 'usage_quota_observations_limit', 'usage_quota_observations_unit',
    'usage_quota_observations_duration', 'usage_quota_observations_key', 'usage_quota_observations_account_observed', 'usage_quota_observations_observed']) {
    expect(once).toContain(`:${name}:`);
  }
  expect(once).toContain('col:usage_quota_observations.duration_minutes:integer:YES');
  // The CHECKs and the one-live index refuse what the design forbids.
  await expect(pool.query('INSERT INTO connector_hold_enrolments (account_id, connector_id) VALUES ($1, $1)', [OWNER.principalId])).rejects.toThrow();
  const obs = (duration: number | null) => pool.query(
    `INSERT INTO usage_quota_observations (account_id, connector_id, provider, provider_account_id, window_id, used, "limit", unit, duration_minutes, observed_at)
     VALUES ($1, $2, 'openai', 'x', 'w', 1, 100, 'percent', $3, now() - interval '400 days')`, [OWNER.principalId, CONN.principalId, duration]);
  await expect(obs(0)).rejects.toThrow();
  await expect(obs(527041)).rejects.toThrow();
  await pool.query(`DELETE FROM usage_quota_observations WHERE observed_at < now() - interval '300 days'`);
});

// ═════════════════════ (A) the vocabulary amendment ═════════════════════

test('HE holds:write is ratified vocabulary, mintable, carried alone and never on an Agent', async () => {
  expect(ALL_SCOPES).toContain('holds:write');
  expect(MINTABLE_SCOPES).toContain('holds:write');
  // Agent mints refuse it with the exclusion's own code, alone or beside another scope.
  for (const requested of [['holds:write'], ['tasks:read', 'holds:write']]) {
    let code: string | null = null;
    try { validateRequestedScopes(requested); } catch (err: any) { code = err.code; }
    expect([requested.join(','), code]).toEqual([requested.join(','), 'AGENT_EXCLUDED_SCOPE']);
  }
  // Issuance refuses it beside any other scope, on any principal, before anything is written.
  const conn = await connectorOf(OWNER, ['tasks:read']);
  const before = Number((await pool.query('SELECT count(*) FROM principal_credentials WHERE principal_id = $1', [conn.principalId])).rows[0].count);
  await expect(principalService.issueCredential({ principalId: conn.principalId, scopes: ['holds:write', 'tasks:read'], transport: 'api' }))
    .rejects.toMatchObject({ code: 'HOLDS_WRITE_EXCLUSIVE' });
  // Alone it is a legal credential (it holds nothing until a live enrolment names its Connector).
  await principalService.issueCredential({ principalId: conn.principalId, scopes: ['holds:write'], transport: 'api' });
  expect(Number((await pool.query('SELECT count(*) FROM principal_credentials WHERE principal_id = $1', [conn.principalId])).rows[0].count)).toBe(before + 1);
  const agent = await agentRow(conn.principalId);
  await expect(principalService.issueCredential({ principalId: String(agent.rows[0].id), scopes: ['holds:write'], transport: 'api' }))
    .rejects.toMatchObject({ code: 'AGENT_EXCLUDED_SCOPE' });
  const denied = await pool.query(`SELECT metadata->>'refusal' AS refusal FROM audit_events WHERE action = 'credential.mint' AND outcome = 'denied'
    AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [conn.principalId]);
  expect(denied.rows[0]?.refusal).toBe('HOLDS_WRITE_EXCLUSIVE');
});

test('HE the hold Connector carries exactly holds:write and has no Agents, by any issuance path', async () => {
  const holder = await enrol(OWNER);
  await expect(principalService.issueCredential({ principalId: holder.principalId, scopes: ['tasks:read'], transport: 'any' }))
    .rejects.toMatchObject({ code: 'HOLD_CONNECTOR_SCOPES_FIXED' });
  await expect(principalService.issueCredential({ principalId: holder.principalId, scopes: ['holds:write', 'tasks:write'], transport: 'any' }))
    .rejects.toMatchObject({ code: 'HOLDS_WRITE_EXCLUSIVE' });
  const agent = await agentRow(holder.principalId);
  await expect(principalService.issueCredential({ principalId: String(agent.rows[0].id), scopes: ['tasks:read'], transport: 'any' }))
    .rejects.toMatchObject({ code: 'HOLD_CONNECTOR_SCOPES_FIXED' });
  // A second holds:write credential (a rotation) is admitted.
  await principalService.issueCredential({ principalId: holder.principalId, scopes: ['holds:write'], transport: 'api' });
  // The hold Connector's own Agent mint is refused (it may request nothing it holds but holds:write, which Agents never carry).
  const task = await call(OWNER, 'POST', '/tasks', { title: `he task ${tag()}`, status: 'todo' });
  const mint = await call(holder, 'POST', '/delegation/agent-mints', { targetTaskId: task.json.task.id, requestedScopes: ['holds:write'], via: 'approval' },
    { 'Idempotency-Key': `he-mint-${crypto.randomUUID()}` });
  expect(mint.status).toBeGreaterThanOrEqual(400);
});

// ═════════════════════ (E) enrolment and leaving ═════════════════════

test('HE enrolment: bearers and viewers refused, the step-up bound to (connector.hold.enrol, the Account), one live enrolment', async () => {
  for (const who of [CONN]) {
    const refused = await call(who, 'POST', '/connector-holds/enrolment', { stepUpToken: await stepUp(OWNER, 'connector.hold.enrol', OWNER.principalId) });
    expect([who.label, refused.status, refused.json?.code]).toEqual([who.label, 403, 'SESSION_ONLY']);
  }
  const viewer = await call(VIEWER, 'POST', '/connector-holds/enrolment', { stepUpToken: await stepUp(VIEWER, 'connector.hold.enrol', VIEWER.principalId) });
  expect([viewer.status, viewer.json?.code]).toEqual([403, 'HOLD_ENROLMENT_READ_ONLY_ROLE']);
  const missing = await call(OWNER, 'POST', '/connector-holds/enrolment', {});
  expect([missing.status, missing.json?.code, missing.json?.stepUp?.action]).toEqual([403, 'STEP_UP_REQUIRED', 'connector.hold.enrol']);
  const foreign = await call(OWNER, 'POST', '/connector-holds/enrolment', { stepUpToken: await stepUp(OWNER, 'connector.hold.enrol', STRANGER.principalId) });
  expect(foreign.status).toBe(403);
  const extra = await call(OWNER, 'POST', '/connector-holds/enrolment', { stepUpToken: 'x', connectorId: CONN.principalId });
  expect([extra.status, extra.json?.code]).toEqual([400, 'HOLD_ENROLMENT_INVALID']);
  expect(Number((await pool.query('SELECT count(*) FROM connector_hold_enrolments WHERE account_id = ANY($1::uuid[]) AND left_at IS NULL',
    [[OWNER.principalId, VIEWER.principalId]])).rows[0].count)).toBe(0);
  const holder = await enrol(OWNER);
  // The Connector is the Account's own, a connector registry row, its one credential REST-pinned with exactly holds:write.
  const principal = (await pool.query(`SELECT p.kind, p.parent_principal_id::text AS parent, s.kind AS service_kind
    FROM principals p JOIN services s ON s.principal_id = p.id WHERE p.id = $1`, [holder.principalId])).rows[0];
  expect(principal).toEqual({ kind: 'service', parent: OWNER.principalId, service_kind: 'connector' });
  const credentials = (await pool.query(`SELECT scopes, transport FROM principal_credentials WHERE principal_id = $1 AND revoked_at IS NULL`, [holder.principalId])).rows;
  expect(credentials).toEqual([{ scopes: ['holds:write'], transport: 'api' }]);
  const again = await call(OWNER, 'POST', '/connector-holds/enrolment', { stepUpToken: await stepUp(OWNER, 'connector.hold.enrol', OWNER.principalId) });
  expect([again.status, again.json?.code]).toEqual([409, 'HOLD_ENROLMENT_EXISTS']);
  const status = await call(OWNER, 'GET', '/connector-holds/enrolment');
  expect(status.json).toMatchObject({ enrolled: true, enrolment: { connectorId: holder.principalId, liveCredentials: 1, scopes: ['holds:write'] } });
  expect(status.text).not.toContain(holder.token!);
  expect((await call(STRANGER, 'GET', '/connector-holds/enrolment')).json).toMatchObject({ enrolled: false, enrolment: null });
  expect((await call(holder, 'GET', '/connector-holds/enrolment')).status).toBe(403);
  // Kept out of My connections; the Account's other connectors are still there.
  const mine = await call(OWNER, 'GET', '/principals/me/connectors');
  expect(mine.status).toBe(200);
  const ids = JSON.stringify(mine.json);
  expect(ids).not.toContain(holder.principalId);
  expect(ids).toContain(CONN.principalId);
  const audit = await pool.query(`SELECT metadata FROM audit_events WHERE action = 'connector.hold.enrol' AND resource_id = $1`, [holder.enrolmentId]);
  expect(audit.rows[0].metadata).toMatchObject({ connectorId: holder.principalId, scopes: ['holds:write'], transport: 'api' });
  expect(JSON.stringify(audit.rows)).not.toContain(holder.token!);
});

test('HE leaving revokes the credential and closes the holder holds budget-removed; the hold Connector stays known and hidden', async () => {
  const holder = await enrol(OWNER);
  const set = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId, SIBLING.principalId], reasonCode: 'weekly-budget', reasonText: 'burst rule' });
  expect([set.status, set.json?.opened?.length]).toEqual([200, 2]);
  const ownHold = await call(OWNER, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'manual', reasonText: 'owner hold' });
  expect(ownHold.status).toBe(200);
  const missing = await call(OWNER, 'POST', '/connector-holds/enrolment/leave', {});
  expect([missing.status, missing.json?.code, missing.json?.stepUp?.action]).toEqual([403, 'STEP_UP_REQUIRED', 'connector.hold.leave']);
  expect((await call(holder, 'POST', '/connector-holds/enrolment/leave', {})).json?.code).toBe('SESSION_ONLY');
  const left = await leave(OWNER);
  expect(left.status).toBe(200);
  expect([...left.json.closedHolds].sort()).toEqual([...set.json.opened].sort());
  for (const id of set.json.opened) {
    const row = (await pool.query('SELECT closed_how FROM connector_holds WHERE id = $1', [id])).rows[0];
    expect(row.closed_how).toBe('budget-removed');
  }
  // The owner's own hold is not the holder's: it stays.
  expect((await pool.query('SELECT closed_at FROM connector_holds WHERE id = $1', [ownHold.json.opened[0]])).rows[0].closed_at).toBeNull();
  expect((await call(holder, 'GET', '/connector-holds/holder/connectors')).status).toBe(401);
  expect((await call(OWNER, 'GET', '/connector-holds/enrolment')).json.enrolled).toBe(false);
  expect((await leave(OWNER)).json?.code).toBe('HOLD_ENROLMENT_NOT_FOUND');
  expect(JSON.stringify((await call(OWNER, 'GET', '/principals/me/connectors')).json)).not.toContain(holder.principalId);
  // Enrolling again makes a NEW hold Connector.
  const next = await enrol(OWNER);
  expect(next.principalId).not.toBe(holder.principalId);
});

// ═════════════════════ (H) the holder ═════════════════════

test('HE the holder sets and clears on its own Account only, as holder kind plugin, and the gate holds what it set', async () => {
  const holder = await enrol(OWNER);
  const foreign = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [STRANGER_CONN.principalId], reasonCode: 'x', reasonText: 'y' });
  const unknown = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [crypto.randomUUID()], reasonCode: 'x', reasonText: 'y' });
  expect([foreign.status, foreign.json?.code]).toEqual([unknown.status, unknown.json?.code]);
  expect(foreign.status).toBe(404);
  const set = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'Weekly: 31 points ahead' });
  expect(set.status).toBe(200);
  const row = (await pool.query('SELECT holder_kind, holder_principal_id::text AS holder FROM connector_holds WHERE id = $1', [set.json.opened[0]])).rows[0];
  expect(row).toEqual({ holder_kind: 'plugin', holder: holder.principalId });
  expect((await call(CONN, 'POST', '/tasks', { title: 'held', status: 'todo' })).status).toBe(423);
  const audit = await pool.query(`SELECT actor_principal_id::text AS actor, metadata FROM audit_events WHERE action = 'connector.hold.set' AND resource_id = $1`, [set.json.opened[0]]);
  expect(audit.rows[0]).toMatchObject({ actor: holder.principalId, metadata: expect.objectContaining({ holderKind: 'plugin' }) });
  // Clear: only reset or budget-removed, only its own holds.
  const person = await call(holder, 'POST', '/connector-holds/batch-clear', { connectorIds: [CONN.principalId], reason: 'person-said-so' });
  expect([person.status, person.json?.code]).toEqual([403, 'HOLD_RELEASE_REQUIRED']);
  const notHeld = await call(holder, 'POST', '/connector-holds/batch-clear', { connectorIds: [SIBLING.principalId], reason: 'reset' });
  expect([notHeld.status, notHeld.json?.code]).toEqual([404, 'CONNECTOR_HOLD_NOT_FOUND']);
  const cleared = await call(holder, 'POST', '/connector-holds/batch-clear', { connectorIds: [CONN.principalId], reason: 'reset' });
  expect([cleared.status, cleared.json?.cleared]).toEqual([200, set.json.opened]);
  expect((await call(CONN, 'POST', '/tasks', { title: `free ${tag()}`, status: 'todo' })).status).toBe(201);
  // A release by the owner, then the holder's flap is refused until a new crossing.
  const again = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'again' });
  const holdId = String(again.json.opened[0]);
  const released = await call(OWNER, 'POST', `/connector-holds/${holdId}/release`, { extraShare: 5, stepUpToken: await stepUp(OWNER, 'connector.hold.release', holdId) });
  expect(released.status).toBe(200);
  const flap = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'flap' });
  expect([flap.status, flap.json?.code]).toEqual([409, 'HOLD_RELEASED_UNTIL']);
  expect((await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'new crossing', newCrossing: true })).status).toBe(200);
  // The holder never releases: release is a login-session act.
  expect((await call(holder, 'POST', `/connector-holds/${holdId}/release`, {})).json?.code).toBe('SESSION_ONLY');
});

test('HE the hold Connector is exempt from holds: nobody holds it, and a stored row on it is never in force', async () => {
  const holder = await enrol(OWNER);
  const byAdmin = await call(ADMIN, 'POST', '/connector-holds/batch-set', { connectorIds: [holder.principalId], reasonCode: 'x', reasonText: 'y' });
  expect([byAdmin.status, byAdmin.json?.code]).toEqual([400, 'CONNECTOR_HOLD_EXEMPT']);
  const byOwner = await call(OWNER, 'POST', '/connector-holds/batch-set', { connectorIds: [holder.principalId, CONN.principalId], reasonCode: 'x', reasonText: 'y' });
  expect([byOwner.status, byOwner.json?.code]).toEqual([400, 'CONNECTOR_HOLD_EXEMPT']);
  expect(Number((await pool.query('SELECT count(*) FROM connector_holds WHERE connector_id = ANY($1::uuid[]) AND closed_at IS NULL',
    [[holder.principalId, CONN.principalId]])).rows[0].count)).toBe(0);
  // An adversarial stored row: the hold Connector keeps working.
  await pool.query(`INSERT INTO connector_holds (connector_id, account_id, holder_principal_id, holder_kind, reason_code, reason_text)
    VALUES ($1, $2, $3, 'administrator', 'stored', 'stored row')`, [holder.principalId, OWNER.principalId, ADMIN.principalId]);
  const set = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'still works' });
  expect(set.status).toBe(200);
  // The gate's own read finds nothing in force on it, and a request the classifier refuses while held is not answered 423.
  expect(await connectorHoldService.holdsInForceForConnector(holder.principalId)).toEqual([]);
  const task = await call(OWNER, 'POST', '/tasks', { title: `he exempt ${tag()}`, status: 'todo' });
  const mint = await call(holder, 'POST', '/delegation/agent-mints', { targetTaskId: task.json.task.id, requestedScopes: ['tasks:read'], via: 'approval' },
    { 'Idempotency-Key': `he-mint-${crypto.randomUUID()}` });
  expect([mint.status === 423, mint.json?.code === 'USAGE_HOLD']).toEqual([false, false]);
});

test('HE a holds:write credential that carries another scope (written past the policy) never acts as the holder', async () => {
  const holder = await enrol(OWNER);
  expect((await call(holder, 'GET', '/connector-holds/holder/connectors')).status).toBe(200);
  await pool.query(`UPDATE principal_credentials SET scopes = '["holds:write", "services:read"]'::jsonb WHERE principal_id = $1 AND revoked_at IS NULL`, [holder.principalId]);
  principalService.invalidatePrincipals([holder.principalId]);
  const read = await call(holder, 'GET', '/connector-holds/holder/connectors');
  expect([read.status, read.json?.code]).toEqual([403, 'HOLD_CONNECTOR_REQUIRED']);
  const set = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'x', reasonText: 'y' });
  expect([set.status, set.json?.code]).toEqual([403, 'SESSION_ONLY']);
});

test('HE the holder reaches no route outside its family, and never MCP', async () => {
  const holder = await enrol(OWNER);
  const answers: Array<[string, number]> = [
    ['GET /tasks', (await call(holder, 'GET', '/tasks')).status],
    ['POST /tasks', (await call(holder, 'POST', '/tasks', { title: 'x', status: 'todo' })).status],
    ['GET /connector-holds', (await call(holder, 'GET', '/connector-holds')).status],
    ['GET /principals', (await call(holder, 'GET', '/principals')).status],
    ['GET /telemetry/stats', (await call(holder, 'GET', '/telemetry/stats')).status],
    ['POST /telemetry/quotas', (await call(holder, 'POST', '/telemetry/quotas', quota([], new Date().toISOString()))).status],
    ['GET account observations', (await call(holder, 'GET', '/connector-holds/account/observations')).status],
  ];
  expect(answers.filter(([, status]) => status < 400)).toEqual([]);
  expect(answers.filter(([, status]) => status === 403).length).toBe(answers.length);
  const viaMcp = await mcp(holder.token!, 'relayhall_principal_whoami', {});
  expect(viaMcp.isError).toBe(true);
  expect(viaMcp.text).toContain('TRANSPORT_MISMATCH');
});

test('HE an Account demoted below a write role after enrolling: its hold Connector sets, clears and reads nothing', async () => {
  const demoted = await account('editor', 'demoted');
  const conn = await connectorOf(demoted);
  const holder = await enrol(demoted);
  const set = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [conn.principalId], reasonCode: 'weekly-budget', reasonText: 'before demotion' });
  expect(set.status).toBe(200);
  const holdId = String(set.json.opened[0]);
  // The Account becomes a viewer: its ceiling is :read only, so the chain walk no longer reaches holds:write.
  await pool.query(`UPDATE principals SET role = 'viewer' WHERE id = $1`, [demoted.principalId]);
  principalService.invalidatePrincipals([demoted.principalId, holder.principalId]);
  const again = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [conn.principalId], reasonCode: 'other-budget', reasonText: 'after demotion', newCrossing: true });
  expect([again.status, again.json?.code]).toEqual([403, 'SESSION_ONLY']);
  const clear = await call(holder, 'POST', '/connector-holds/batch-clear', { connectorIds: [conn.principalId], reason: 'reset' });
  expect([clear.status, clear.json?.code]).toEqual([403, 'SESSION_ONLY']);
  for (const read of ['connectors', 'observations', 'rollups', 'release-windows', 'readings']) {
    expect([read, (await call(holder, 'GET', `/connector-holds/holder/${read}`)).status]).toEqual([read, 403]);
  }
  // Nothing moved: the hold it set before the demotion is still open, and no second hold was opened.
  expect((await pool.query('SELECT closed_at FROM connector_holds WHERE id = $1', [holdId])).rows[0].closed_at).toBeNull();
  expect(Number((await pool.query('SELECT count(*) FROM connector_holds WHERE connector_id = $1 AND closed_at IS NULL', [conn.principalId])).rows[0].count)).toBe(1);
});

test('HE a holds:write credential without a live enrolment holds nothing and reads nothing', async () => {
  const stray = await connectorOf(OWNER, ['holds:write']);
  const set = await call(stray, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'x', reasonText: 'y' });
  expect([set.status, set.json?.code]).toEqual([403, 'SESSION_ONLY']);
  const clear = await call(stray, 'POST', '/connector-holds/batch-clear', { connectorIds: [CONN.principalId], reason: 'reset' });
  expect([clear.status, clear.json?.code]).toEqual([403, 'SESSION_ONLY']);
  for (const read of ['connectors', 'observations', 'rollups', 'release-windows', 'readings']) {
    const answer = await call(stray, 'GET', `/connector-holds/holder/${read}`);
    expect([read, answer.status, answer.json?.code]).toEqual([read, 403, 'HOLD_CONNECTOR_REQUIRED']);
  }
  // A left enrolment's Connector, given a fresh holds:write credential, is refused the same way.
  const holder = await enrol(OWNER);
  expect((await leave(OWNER)).status).toBe(200);
  const fresh = await principalService.issueCredential({ principalId: holder.principalId, scopes: ['holds:write'], transport: 'api' });
  const revived = await call({ label: 'revived', principalId: holder.principalId, headers: { Authorization: `Bearer ${fresh.fullKey}` } },
    'GET', '/connector-holds/holder/connectors');
  expect([revived.status, revived.json?.code]).toEqual([403, 'HOLD_CONNECTOR_REQUIRED']);
  expect(Number((await pool.query('SELECT count(*) FROM connector_holds WHERE connector_id = $1 AND closed_at IS NULL', [CONN.principalId])).rows[0].count)).toBe(0);
});

// ═════════════════════ (R) the reads ═════════════════════

test('HE observations: one row per window of an accepted reported snapshot, durationMinutes kept, re-posts add nothing; one Account only', async () => {
  const conn = await connectorOf(OWNER);
  const at = new Date(Date.now() - 60_000).toISOString();
  const windows = [
    { id: 'quota-weekly-primary', label: 'Codex weekly', unit: 'percent', used: 42, limit: 100, resetsAt: new Date(Date.now() + 86_400_000).toISOString(), durationMinutes: 10080 },
    { id: 'quota-short-secondary', label: 'Codex 300 minutes', unit: 'percent', used: 10, limit: 100 },
  ];
  expect((await postQuota(conn, quota(windows, at))).json?.outcome).toBe('accepted');
  expect((await postQuota(conn, quota(windows, at))).json?.outcome).toBe('duplicate');
  const bad = await postQuota(conn, quota([{ ...windows[0], durationMinutes: 1.5 }], new Date().toISOString()));
  expect([bad.status, bad.json?.code]).toEqual([400, 'INVALID_QUOTA_SNAPSHOT']);
  const strangerAt = new Date(Date.now() - 30_000).toISOString();
  expect((await postQuota(STRANGER_CONN, quota([windows[1]], strangerAt, 'acct-2'))).json?.outcome).toBe('accepted');
  const stored = (await pool.query('SELECT window_id, duration_minutes FROM usage_quota_observations WHERE connector_id = $1 ORDER BY window_id', [conn.principalId])).rows;
  expect(stored).toEqual([{ window_id: 'quota-short-secondary', duration_minutes: null }, { window_id: 'quota-weekly-primary', duration_minutes: 10080 }]);
  const holder = await enrol(OWNER);
  const viaHolder = await call(holder, 'GET', `/connector-holds/holder/observations?connectorId=${conn.principalId}`);
  expect(viaHolder.status).toBe(200);
  expect(viaHolder.json).toMatchObject({ accountId: OWNER.principalId, truncated: false });
  expect(viaHolder.json.observations).toEqual(expect.arrayContaining([
    expect.objectContaining({ connectorId: conn.principalId, windowId: 'quota-weekly-primary', used: 42, durationMinutes: 10080, observedAt: at }),
    expect.objectContaining({ windowId: 'quota-short-secondary', durationMinutes: null }),
  ]));
  expect(viaHolder.json.observations).toHaveLength(2);
  // The Account's own session reads the same rows; another Account none of them.
  const viaOwner = await call(OWNER, 'GET', `/connector-holds/account/observations?connectorId=${conn.principalId}`);
  expect(viaOwner.json.observations).toEqual(viaHolder.json.observations);
  const all = (await call(holder, 'GET', '/connector-holds/holder/observations')).json.observations;
  expect(all.some((o: any) => o.connectorId === STRANGER_CONN.principalId)).toBe(false);
  // A foreign connector id selects nothing: the same answer as an unknown one.
  const foreign = await call(holder, 'GET', `/connector-holds/holder/observations?connectorId=${STRANGER_CONN.principalId}`);
  const unknown = await call(holder, 'GET', `/connector-holds/holder/observations?connectorId=${crypto.randomUUID()}`);
  expect([foreign.status, foreign.json.observations]).toEqual([unknown.status, unknown.json.observations]);
  expect(foreign.json.observations).toEqual([]);
  expect((await call(STRANGER, 'GET', `/connector-holds/account/observations?connectorId=${conn.principalId}`)).json.observations).toEqual([]);
  // A window filter, and the range rules.
  expect((await call(holder, 'GET', '/connector-holds/holder/observations?windowId=quota-weekly-primary')).json.observations
    .every((o: any) => o.windowId === 'quota-weekly-primary')).toBe(true);
  for (const query of ['from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z', 'from=2020-01-01T00:00:00Z', 'surprise=1', 'connectorId=ABC', 'from=yesterday']) {
    const refused = await call(holder, 'GET', `/connector-holds/holder/observations?${query}`);
    expect([query, refused.status, refused.json?.code]).toEqual([query, 400, 'CONNECTOR_HOLD_READ_INVALID']);
  }
  // Bearers that are not the holder never read the Account's history.
  expect((await call(conn, 'GET', '/connector-holds/account/observations')).json?.code).toBe('SESSION_ONLY');
});

test('HE rollups: tokens, requests and cost per connector per UTC hour, from stored envelopes, one Account only', async () => {
  const conn = await connectorOf(OWNER);
  const now = Date.now();
  const lines = [0, 1, 2].map((index) => JSON.stringify(envelope(index, new Date(now - (index + 1) * 1000).toISOString(), 0.25))).join('\n');
  const ingest = await call(conn, 'POST', '/telemetry/events/batch', lines, { 'Content-Type': 'application/x-ndjson' });
  expect([ingest.status, ingest.json?.refused]).toEqual([200, 0]);
  const strangerLines = JSON.stringify(envelope(9, new Date(now - 2000).toISOString(), 9));
  expect((await call(STRANGER_CONN, 'POST', '/telemetry/events/batch', strangerLines, { 'Content-Type': 'application/x-ndjson' })).status).toBe(200);
  const holder = await enrol(OWNER);
  const answer = await call(holder, 'GET', `/connector-holds/holder/rollups?connectorId=${conn.principalId}`);
  expect(answer.status).toBe(200);
  const rollups = answer.json.rollups;
  const total = (rollups.hours as any[]).reduce((sum, h) => ({ events: sum.events + h.events, input: sum.input + h.inputTokens,
    output: sum.output + h.outputTokens, cached: sum.cached + h.cachedReadTokens, reasoning: sum.reasoning + h.reasoningTokens, requests: sum.requests + h.requests }),
  { events: 0, input: 0, output: 0, cached: 0, reasoning: 0, requests: 0 });
  expect(total).toEqual({ events: 3, input: 300, output: 60, cached: 15, reasoning: 9, requests: 3 });
  expect((rollups.hours as any[]).every((h) => h.connectorId === conn.principalId && /T\d\d:00:00\.000Z$/.test(h.hour))).toBe(true);
  const cost = (rollups.cost as any[]).reduce((sum, c) => sum + Number(c.amount), 0);
  expect(cost).toBeCloseTo(0.75, 6);
  expect((rollups.cost as any[]).every((c) => c.currency === 'USD' && c.basis === 'estimated' && typeof c.amount === 'string')).toBe(true);
  // The whole-Account read never carries the stranger's envelopes; the owner's session reads the same rollup.
  const whole = (await call(holder, 'GET', '/connector-holds/holder/rollups')).json.rollups;
  expect((whole.hours as any[]).some((h) => h.connectorId === STRANGER_CONN.principalId)).toBe(false);
  const viaOwner = (await call(OWNER, 'GET', `/connector-holds/account/rollups?connectorId=${conn.principalId}`)).json.rollups;
  expect(viaOwner.hours).toEqual(rollups.hours);
  expect((await call(holder, 'GET', `/connector-holds/holder/rollups?connectorId=${STRANGER_CONN.principalId}`)).json.rollups.hours).toEqual([]);
});

test('HE release windows: the holder reads its own (no releaser id), the Account every window on its connectors', async () => {
  const holder = await enrol(OWNER);
  const set = await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [CONN.principalId], reasonCode: 'weekly-budget', reasonText: 'burst' });
  const pluginHold = String(set.json.opened[0]);
  expect((await call(OWNER, 'POST', `/connector-holds/${pluginHold}/release`, { extraShare: 5, durationHours: 24,
    stepUpToken: await stepUp(OWNER, 'connector.hold.release', pluginHold) })).status).toBe(200);
  const ownerHold = (await call(OWNER, 'POST', '/connector-holds/batch-set', { connectorIds: [SIBLING.principalId], reasonCode: 'manual', reasonText: 'owner' })).json.opened[0];
  expect((await call(OWNER, 'POST', `/connector-holds/${ownerHold}/release`, { stepUpToken: await stepUp(OWNER, 'connector.hold.release', ownerHold) })).status).toBe(200);
  const viaHolder = (await call(holder, 'GET', '/connector-holds/holder/release-windows')).json.releaseWindows;
  expect(viaHolder).toEqual([expect.objectContaining({ holdId: pluginHold, connectorId: CONN.principalId, holderKind: 'plugin', releasedBy: null, extraShare: 5, active: true })]);
  const viaOwner = (await call(OWNER, 'GET', '/connector-holds/account/release-windows')).json.releaseWindows;
  expect(viaOwner.map((w: any) => w.holdId).sort()).toEqual([pluginHold, ownerHold].sort());
  expect(viaOwner.find((w: any) => w.holdId === pluginHold).releasedBy).toBe(OWNER.principalId);
  expect((await call(STRANGER, 'GET', '/connector-holds/account/release-windows')).json.releaseWindows).toEqual([]);
  expect((await call(holder, 'GET', '/connector-holds/holder/release-windows?state=bogus')).status).toBe(400);
});

test('HE the batched read: connectors (never the hold Connector), the holder holds, windows, observations and rollups in one answer', async () => {
  const holder = await enrol(OWNER);
  await call(holder, 'POST', '/connector-holds/batch-set', { connectorIds: [SIBLING.principalId], reasonCode: 'weekly-budget', reasonText: 'burst' });
  const answer = await call(holder, 'GET', '/connector-holds/holder/readings');
  expect(answer.status).toBe(200);
  expect(answer.json).toMatchObject({ schemaVersion: 'rh.connector-hold-readings/1', accountId: OWNER.principalId });
  const ids = (answer.json.connectors as any[]).map((c) => c.connectorId);
  expect(ids).toEqual(expect.arrayContaining([CONN.principalId, SIBLING.principalId]));
  expect(ids).not.toContain(holder.principalId);
  expect(ids).not.toContain(STRANGER_CONN.principalId);
  expect(answer.json.holds).toEqual([expect.objectContaining({ connectorId: SIBLING.principalId, reasonCode: 'weekly-budget', inForce: true })]);
  for (const key of ['releaseWindows', 'observations', 'rollups', 'asOf', 'from', 'to']) expect(answer.json).toHaveProperty(key);
  expect((await call(holder, 'GET', '/connector-holds/holder/connectors')).json.connectors.map((c: any) => c.connectorId).sort()).toEqual([...ids].sort());
  // Any other read is unmapped and fails closed (root) before the handler; the Account reads only its three.
  expect((await call(holder, 'GET', '/connector-holds/holder/nothing')).status).toBe(403);
  expect((await call(OWNER, 'GET', '/connector-holds/account/readings')).status).toBe(403);
  expect((await call(OWNER, 'GET', '/connector-holds/account/connectors')).status).toBe(403);
});

test('HE retention: the prune removes observations past the retention and keeps the rest', async () => {
  const conn = await connectorOf(OWNER);
  await pool.query(
    `INSERT INTO usage_quota_observations (account_id, connector_id, provider, provider_account_id, window_id, used, "limit", unit, observed_at)
     VALUES ($1, $2, 'openai', 'p', 'old-window', 1, 100, 'percent', now() - interval '41 days'),
            ($1, $2, 'openai', 'p', 'new-window', 1, 100, 'percent', now() - interval '39 days')`, [OWNER.principalId, conn.principalId]);
  expect(await connectorHoldEnrolmentService.pruneObservations()).toBeGreaterThanOrEqual(1);
  const left = (await pool.query('SELECT window_id FROM usage_quota_observations WHERE connector_id = $1', [conn.principalId])).rows.map((r: any) => r.window_id);
  expect(left).toEqual(['new-window']);
});
