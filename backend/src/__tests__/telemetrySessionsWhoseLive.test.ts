/**
 * Card 89796bca (owner ruling E1432; design SESSIONS-MY-AGENTS section 7):
 * "My agents" by default on the Sessions list, its counts and presence, with a
 * switch to everything the caller may see, measured on the REAL routes
 * (registry, auth middleware, shared authorization, the MCP ingress and the
 * CLI) against a disposable PostgreSQL 16.
 *
 *   T   the section 2 truth table, caller by caller: absent and `mine` read
 *       the caller's own Account; `all` reads more only for root (an admin or
 *       orchestrator login session, or a parentless credential that holds
 *       root anyway: V-164 C3); an invalid value is 400 INVALID_SESSION_WHOSE.
 *   A   `account` on each row only in the wide view, with `own` marking the
 *       caller's rows; never in mine, never for a non-root caller.
 *   L   linked Tasks are read under the SAME narrowed scope as the rows.
 *   6   concealment: the narrower scope does not leak existence (a foreign
 *       Connector filter and a random UUID answer the same body); the point
 *       route keeps the caller's full scope and takes no whose.
 *   R   the same answers with the rollups off and on.
 *   C   the poll cache keeps mine and all apart.
 *   P   four-plane parity: MCP and the CLI answer the REST sets.
 *
 * Refuses to run without RELAYHALL_TEST_DB_URL, and refuses a non-disposable
 * target. Telemetry rows are written straight into session_events; the
 * migration-210 trigger writes the rollups, exactly as ingest does.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawn } from 'child_process';
import jwt from 'jsonwebtoken';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: whose sessions a caller reads is measured over stored principals, '
    + 'chains, credentials and telemetry rows, so this suite never skips. Load database/init.sql into a disposable '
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
  throw new Error('The sessions whose suite refuses a non-disposable database target');
}

const JWT_SECRET = crypto.randomBytes(32).toString('hex');
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET,
});
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 31).toString('base64') });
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
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { resetTelemetryRollupModeCache } = require('../services/TelemetryProjectionService');
const { resetPollCacheForTests, pollCacheCounters } = require('../middleware/pollCache');

jest.setTimeout(300_000);

const SYSTEM_ACTOR = { handle: 'sessions-whose-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(5).toString('hex');
const READ_SCOPES = ['services:read', 'tasks:read'];
const PRODUCT = 'claude-code';
const cliPath = path.resolve(__dirname, '../../../cli/relayhall');

let server: http.Server;
let origin: string;

interface Caller { label: string; accountId: string; principalId: string; token?: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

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

async function call(who: Caller, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, { headers: { 'Content-Type': 'application/json', ...who.headers } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...who.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = JSON.parse(await response.text());
  return {
    text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? json)),
    isError: Boolean(json?.result?.isError) || Boolean(json?.error),
  };
}

async function mcpJson(who: Caller, name: string, args: Record<string, unknown>): Promise<any> {
  const answer = await mcp(who, name, { ...args, response_format: 'detailed' });
  expect({ who: who.label, name, error: answer.isError ? answer.text.slice(0, 300) : null }).toEqual({ who: who.label, name, error: null });
  const start = answer.text.indexOf('{');
  return JSON.parse(answer.text.slice(start, answer.text.lastIndexOf('}') + 1));
}

function runCli(args: string[], token: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [cliPath, '--api', origin, ...args], {
      env: { ...process.env, RELAYHALL_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// ── fixtures ──

async function makeAccount(label: string, role: string, displayName: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`swl-${label}-${tag()}`, displayName, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function credentialFor(label: string, accountId: string, principalId: string, scopes: string[]): Promise<Caller & { credentialId: string }> {
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId, principalId, token: issued.fullKey, credentialId: issued.credentialId,
    headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function connectorOf(label: string, accountId: string, main = false): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'sessions whose suite connector', $3::jsonb) RETURNING id`,
    [`swl-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  if (main) {
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [id, accountId]);
    principalService.invalidatePrincipals([id]);
  }
  return credentialFor(label, accountId, id, READ_SCOPES);
}

async function agentOf(label: string, accountId: string, parentId: string): Promise<Caller> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`swl-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`swl-${label}-${tag()}`, parentId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialFor(label, accountId, String(created.rows[0].id), READ_SCOPES);
}

/**
 * V-164 C3: a credential of a parentless Account whose stored scopes contain
 * root, written directly in the test database (no route issues one: root is
 * refused at issue). Minted on a scratch Connector and moved to the Account,
 * the stored shape of an Account's own credential.
 */
async function rootHoldingAccountCredential(label: string, accountId: string): Promise<Caller> {
  const scratch = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3::jsonb) RETURNING id`,
    [`swl-scratch-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const minted = await credentialFor(label, accountId, String(scratch.rows[0].id), READ_SCOPES);
  await pool.query('UPDATE principal_credentials SET principal_id = $2, scopes = $3::jsonb WHERE id = $1',
    [minted.credentialId, accountId, JSON.stringify(['root'])]);
  principalService.invalidatePrincipals([accountId, String(scratch.rows[0].id)]);
  return { ...minted, principalId: accountId };
}

function pseudonym(): string {
  return `rhp_${crypto.randomBytes(27).toString('base64url').slice(0, 27)}`;
}

async function insertEvent(opts: { accountId: string; connectorId: string; sessionRef: string; agentId?: string | null }): Promise<void> {
  const eventId = crypto.randomUUID();
  const payload = {
    source: { adapter: `${PRODUCT}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
    model: { provider: 'anthropic', resolved: 'claude-opus-5' },
    usage: { input_tokens: 100, output_tokens: 10, cost: { amount: 0.5, currency: 'USD', basis: 'estimated' } },
  };
  const text = JSON.stringify(payload);
  const observedAt = new Date(Date.now() - 60_000).toISOString();
  await pool.query(
    `INSERT INTO session_events (
       event_id, idempotency_key, schema_version, policy_tier,
       source, source_instance, stream_generation, payload_hash, redaction_policy_version,
       account_id, connector_id, agent_id, source_product, session_ref,
       event_kind, observed_at, source_occurred_at, source_event_id, payload
     ) VALUES (
       $1::uuid, $2, 'rh.ai.telemetry/1.1', 0,
       $5, 'inst-1', 'gen-1', $9, 'tier0-v1',
       $3, $4, $10, $5, $6, 'model_call', $7::timestamptz, $7::timestamptz, $1::text, $8::jsonb
     )`,
    [eventId, `${opts.connectorId}:${eventId}`, opts.accountId, opts.connectorId, PRODUCT, opts.sessionRef, observedAt, text,
      crypto.createHash('sha256').update(text).digest('hex'), opts.agentId ?? null],
  );
}

async function linkTask(taskId: string, accountId: string, connectorId: string, sessionRef: string): Promise<void> {
  await pool.query(`INSERT INTO session_task_links (task_id, account_id, connector_id, agent_id, source_product, session_ref, link_source,
      first_linked_at, last_linked_at, last_event_at)
    VALUES ($1, $2, $3, NULL, $4, $5, 'mcp_write', NOW(), NOW(), NOW())`,
  [taskId, accountId, connectorId, PRODUCT, sessionRef]);
}

async function makeTask(label: string): Promise<string> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`swl-${label}-${tag()}`]);
  return String(task.rows[0].id);
}

// ── the estate under test: Account A (admin), B (user), O (operator), R (orchestrator) ──

let A_ID: string; let B_ID: string; let O_ID: string; let R_ID: string;
let A1: Caller; let A1A: Caller; let B1: Caller; let O1: Caller;
let REF_A: string; let REF_B: string; let REF_O: string;
let TASK_A: string; let TASK_B: string; let TASK_O: string; let TASK_CROSS: string;
let A_SESSION: Caller; let R_SESSION: Caller; let O_SESSION: Caller; let B_SESSION: Caller;
let C3: Caller;
let A_JWT: string;
let OURS: string[];

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);

  A_ID = await makeAccount('admin', 'admin', 'Ann Admin');
  B_ID = await makeAccount('user', 'user', 'Bea Example');
  O_ID = await makeAccount('operator', 'operator', 'Otto Operator');
  R_ID = await makeAccount('orchestrator', 'orchestrator', 'Rae Orchestrator');
  A1 = await connectorOf('A1 Main', A_ID, true);
  A1A = await agentOf('A1a Agent', A_ID, A1.principalId);
  B1 = await connectorOf('B1 Main', B_ID, true);
  O1 = await connectorOf('O1 Main', O_ID, true);
  OURS = [A1.principalId, B1.principalId, O1.principalId].sort();

  REF_A = pseudonym(); REF_B = pseudonym(); REF_O = pseudonym();
  for (let i = 0; i < 2; i += 1) {
    await insertEvent({ accountId: A_ID, connectorId: A1.principalId, sessionRef: REF_A, agentId: A1A.principalId });
    await insertEvent({ accountId: B_ID, connectorId: B1.principalId, sessionRef: REF_B });
    await insertEvent({ accountId: O_ID, connectorId: O1.principalId, sessionRef: REF_O });
  }
  TASK_A = await makeTask('task-a'); TASK_B = await makeTask('task-b'); TASK_O = await makeTask('task-o');
  TASK_CROSS = await makeTask('task-cross');
  await linkTask(TASK_A, A_ID, A1.principalId, REF_A);
  await linkTask(TASK_B, B_ID, B1.principalId, REF_B);
  await linkTask(TASK_O, O_ID, O1.principalId, REF_O);
  // A link on A1's session recorded under Account B: it belongs to B's subtree,
  // so A's own (mine) view must not carry it; root's wide view does.
  await linkTask(TASK_CROSS, B_ID, A1.principalId, REF_A);

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  A_SESSION = await sessionFor('A admin login session', A_ID);
  R_SESSION = await sessionFor('R orchestrator login session', R_ID);
  O_SESSION = await sessionFor('O operator login session', O_ID);
  B_SESSION = await sessionFor('B user login session', B_ID);
  C3 = await rootHoldingAccountCredential('B own credential holding root (C3)', B_ID);
  const handle = (await pool.query('SELECT handle FROM principals WHERE id = $1', [A_ID])).rows[0].handle;
  A_JWT = jwt.sign({ v: 2, sub: A_ID, handle, kind: 'human' }, JWT_SECRET, { expiresIn: '10m' });
});

afterAll(async () => {
  delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
  delete process.env.RELAYHALL_POLL_CACHE_TTL_MS;
  resetTelemetryRollupModeCache();
  resetPollCacheForTests();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const connectorsOf = (rows: any[]): string[] => [...new Set(rows.map((row) => String(row.connectorId)))].filter((id) => OURS.includes(id)).sort();
const allConnectorsOf = (rows: any[]): string[] => [...new Set(rows.map((row) => String(row.connectorId)))].sort();
const q = (whose: string | undefined, extra = ''): string => {
  const parts = ['limit=200', 'includeShort=true'];
  if (whose !== undefined) parts.push(`whose=${whose}`);
  if (extra) parts.push(extra);
  return parts.join('&');
};

interface Expect { connectors: () => string[]; scope: () => string; whose: 'mine' | 'all'; canWiden: boolean; exact: boolean }

/** One row of the section 2 truth table, per request value. */
const TABLE: Array<[string, () => Caller, Record<'absent' | 'mine' | 'all', Expect>]> = [];
const own = (conn: () => Caller, account: () => string, canWiden: boolean): Expect =>
  ({ connectors: () => [conn().principalId], scope: () => `account:${account()}`, whose: 'mine', canWiden, exact: true });
const none = (account: () => string): Expect =>
  ({ connectors: () => [], scope: () => `account:${account()}`, whose: 'mine', canWiden: true, exact: true });
const wide = (): Expect => ({ connectors: () => OURS, scope: () => 'root', whose: 'all', canWiden: true, exact: false });
const same = (e: Expect) => ({ absent: e, mine: e, all: e });

TABLE.push(
  ['Account A, admin login session', () => A_SESSION, { absent: own(() => A1, () => A_ID, true), mine: own(() => A1, () => A_ID, true), all: wide() }],
  ['Account R, orchestrator login session (no sessions of its own)', () => R_SESSION, { absent: none(() => R_ID), mine: none(() => R_ID), all: wide() }],
  ['Account O, operator login session (623632b0)', () => O_SESSION, same(own(() => O1, () => O_ID, false))],
  ['Account B, user login session', () => B_SESSION, same(own(() => B1, () => B_ID, false))],
  ['Main Connector A1', () => A1, same(own(() => A1, () => A_ID, false))],
  ['Agent A1a under A1', () => A1A, same(own(() => A1, () => A_ID, false))],
  ['Main Connector B1', () => B1, same(own(() => B1, () => B_ID, false))],
  ['parentless credential of B whose stored scopes contain root (C3)', () => C3,
    { absent: own(() => B1, () => B_ID, true), mine: own(() => B1, () => B_ID, true), all: wide() }],
);

function checkAnswer(label: string, answer: Answer, rows: any[], want: Expect): void {
  expect({ label, status: answer.status }).toEqual({ label, status: 200 });
  expect({ label, scope: answer.json.scope, whose: answer.json.whose, canWiden: answer.json.canWiden })
    .toEqual({ label, scope: want.scope(), whose: want.whose, canWiden: want.canWiden });
  if (want.exact) {
    expect({ label, connectors: allConnectorsOf(rows) }).toEqual({ label, connectors: want.connectors() });
  } else {
    expect({ label, connectors: connectorsOf(rows) }).toEqual({ label, connectors: want.connectors() });
  }
}

describe.each([['legacy reads (rollups off)', 'off'], ['rollup reads (rollups on)', 'on']])('T: the section 2 truth table, %s', (_mode, mode) => {
  beforeAll(() => {
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = mode;
    resetTelemetryRollupModeCache();
  });

  test.each(TABLE)('%s: sessions, counts and presence', async (_label, who, expectations) => {
    const caller = who();
    for (const [value, raw] of [['absent', undefined], ['mine', 'mine'], ['all', 'all']] as const) {
      const want = expectations[value];
      const label = `${caller.label} ${value}`;
      const sessions = await call(caller, `/telemetry/sessions?${q(raw)}`);
      checkAnswer(`${label} sessions`, sessions, sessions.json?.sessions ?? [], want);
      const presence = await call(caller, `/telemetry/presence?${q(raw)}`);
      checkAnswer(`${label} presence`, presence, presence.json?.sources ?? [], want);
      const counts = await call(caller, `/telemetry/sessions/counts?${q(raw).replace('limit=200&', '')}`);
      expect({ label, status: counts.status, whose: counts.json.whose, canWiden: counts.json.canWiden, scope: counts.json.scope })
        .toEqual({ label, status: 200, whose: want.whose, canWiden: want.canWiden, scope: want.scope() });
      if (want.exact) expect({ label, total: counts.json.total }).toEqual({ label, total: want.connectors().length });
      else expect(counts.json.total).toBeGreaterThanOrEqual(OURS.length);
    }
  });

  test.each(TABLE)('%s: an invalid whose is 400 INVALID_SESSION_WHOSE on all three routes', async (_label, who) => {
    for (const route of ['/telemetry/sessions', '/telemetry/sessions/counts', '/telemetry/presence']) {
      for (const bad of ['whose=ALL', 'whose=', 'whose=everyone', 'whose=mine&whose=all']) {
        const answer = await call(who(), `${route}?${bad}`);
        expect({ route, bad, status: answer.status, code: answer.json?.code }).toEqual({ route, bad, status: 400, code: 'INVALID_SESSION_WHOSE' });
      }
    }
  });
});

describe('A: the owning Account is named only in the wide view', () => {
  test('root in all: every row carries account {id, displayName, own}; own marks the caller\'s rows', async () => {
    const sessions = await call(A_SESSION, `/telemetry/sessions?${q('all')}`);
    const presence = await call(A_SESSION, `/telemetry/presence?${q('all')}`);
    for (const rows of [sessions.json.sessions, presence.json.sources]) {
      for (const row of rows) expect(row).toHaveProperty('account');
      const mine = rows.filter((row: any) => OURS.includes(String(row.connectorId)))
        .map((row: any) => [String(row.connectorId), row.account]).sort();
      expect(mine).toEqual([
        [A1.principalId, { id: A_ID, displayName: 'Ann Admin', own: true }],
        [B1.principalId, { id: B_ID, displayName: 'Bea Example', own: false }],
        [O1.principalId, { id: O_ID, displayName: 'Otto Operator', own: false }],
      ].sort());
    }
  });

  test('the orchestrator in all owns none of them', async () => {
    const sessions = await call(R_SESSION, `/telemetry/sessions?${q('all')}`);
    const ours = sessions.json.sessions.filter((row: any) => OURS.includes(String(row.connectorId)));
    expect(ours.map((row: any) => row.account.own)).toEqual([false, false, false]);
  });

  test.each([
    ['root in mine', () => A_SESSION, 'mine'],
    ['root by default', () => A_SESSION, undefined],
    ['operator asking for all', () => O_SESSION, 'all'],
    ['user asking for all', () => B_SESSION, 'all'],
    ['Agent asking for all', () => A1A, 'all'],
  ])('%s: no row carries account', async (_label, who, whose) => {
    const sessions = await call(who(), `/telemetry/sessions?${q(whose)}`);
    const presence = await call(who(), `/telemetry/presence?${q(whose)}`);
    expect(sessions.json.sessions.length + presence.json.sources.length).toBeGreaterThan(0);
    for (const row of [...sessions.json.sessions, ...presence.json.sources]) expect(row).not.toHaveProperty('account');
  });
});

describe('L: linked Tasks are read under the same narrowed scope as the rows', () => {
  const linkedOf = (answer: Answer, ref: string): string[] =>
    [...(answer.json.sessions.find((row: any) => row.sessionRef === ref)?.linkedTasks ?? [])].sort();

  test('root in mine sees only the links in its own Account; in all, the cross-Account link too', async () => {
    expect(linkedOf(await call(A_SESSION, `/telemetry/sessions?${q(undefined)}`), REF_A)).toEqual([TASK_A]);
    expect(linkedOf(await call(A_SESSION, `/telemetry/sessions?${q('all')}`), REF_A)).toEqual([TASK_A, TASK_CROSS].sort());
    expect(linkedOf(await call(A_SESSION, `/telemetry/sessions?${q('all')}`), REF_B)).toEqual([TASK_B]);
  });

  test('a non-root caller asking for all gets the same links as mine', async () => {
    const mine = await call(O_SESSION, `/telemetry/sessions?${q('mine')}`);
    const all = await call(O_SESSION, `/telemetry/sessions?${q('all')}`);
    expect(linkedOf(all, REF_O)).toEqual(linkedOf(mine, REF_O));
  });
});

describe('6: the narrower scope does not leak existence', () => {
  /** Drop the clock-derived fields so two reads a moment apart compare byte for byte. */
  const stable = (answer: Answer): string => JSON.stringify(answer.json, (key, value) => (key === 'windowStart' ? undefined : value));

  test.each([
    ['operator asking for all', () => O_SESSION, 'all'],
    ['user asking for all', () => B_SESSION, 'all'],
    ['root in mine', () => A_SESSION, 'mine'],
    ['root by default', () => A_SESSION, undefined],
    ['Agent asking for all', () => A1A, 'all'],
  ])('%s: a foreign Connector filter answers exactly as a random UUID', async (_label, who, whose) => {
    const foreign = who() === B_SESSION ? O1.principalId : B1.principalId;
    for (const route of ['/telemetry/sessions', '/telemetry/sessions/counts']) {
      const named = await call(who(), `${route}?${q(whose, `connectorId=${foreign}`)}`);
      const random = await call(who(), `${route}?${q(whose, `connectorId=${crypto.randomUUID()}`)}`);
      expect([named.status, random.status]).toEqual([200, 200]);
      expect(stable(named)).toBe(stable(random));
    }
  });

  test('control: root in all does see the foreign Connector\'s session', async () => {
    const named = await call(A_SESSION, `/telemetry/sessions?${q('all', `connectorId=${B1.principalId}`)}`);
    expect(named.json.sessions.map((row: any) => row.sessionRef)).toEqual([REF_B]);
  });

  test('the point route keeps the caller\'s full scope and takes no whose', async () => {
    const pointB = `/telemetry/sessions/${REF_B}?connectorId=${B1.principalId}&sourceProduct=${PRODUCT}`;
    const root = await call(A_SESSION, pointB);
    expect([root.status, root.json.scope]).toEqual([200, 'root']);
    expect(root.json).not.toHaveProperty('whose');
    expect(root.json).not.toHaveProperty('canWiden');
    const rootMine = await call(A_SESSION, `${pointB}&whose=mine`);
    expect([rootMine.status, rootMine.json.scope]).toEqual([200, 'root']);
    const operator = await call(O_SESSION, `${pointB}&whose=all`);
    const operatorPlain = await call(O_SESSION, pointB);
    expect([operator.status, operator.json.code]).toEqual([404, 'TELEMETRY_SESSION_NOT_FOUND']);
    expect(operator.text).toBe(operatorPlain.text);
  });
});

describe('C: the poll cache keeps mine and all apart', () => {
  afterAll(() => {
    delete process.env.RELAYHALL_POLL_CACHE_TTL_MS;
    resetPollCacheForTests();
  });

  test('two entries, each second read a hit, and the two bodies differ', async () => {
    process.env.RELAYHALL_POLL_CACHE_TTL_MS = '5000';
    resetPollCacheForTests();
    const mine1 = await call(A_SESSION, `/telemetry/sessions?${q('mine')}`);
    const all1 = await call(A_SESSION, `/telemetry/sessions?${q('all')}`);
    const mine2 = await call(A_SESSION, `/telemetry/sessions?${q('mine')}`);
    const all2 = await call(A_SESSION, `/telemetry/sessions?${q('all')}`);
    const counters = pollCacheCounters('telemetry-sessions');
    expect({ miss: counters.miss, hit: counters.hit }).toEqual({ miss: 2, hit: 2 });
    expect(mine2.text).toBe(mine1.text);
    expect(all2.text).toBe(all1.text);
    expect(mine1.json.whose).toBe('mine');
    expect(all1.json.whose).toBe('all');
    expect(allConnectorsOf(mine1.json.sessions)).toEqual([A1.principalId]);
    expect(connectorsOf(all1.json.sessions)).toEqual(OURS);
  });
});

describe('P: the MCP tools and the CLI answer the REST sets', () => {
  const triples = (rows: any[]): string[] => rows
    .filter((row) => OURS.includes(String(row.connectorId)))
    .map((row) => `${row.connectorId}|${row.sourceProduct}|${row.sessionRef ?? ''}`).sort();

  test.each([
    ['Main Connector A1', () => A1],
    ['Agent A1a', () => A1A],
    ['Main Connector B1', () => B1],
    ['the C3 root-holding credential', () => C3],
  ])('%s over MCP', async (_label, who) => {
    const caller = who();
    for (const whose of [undefined, 'mine', 'all'] as const) {
      const args: Record<string, unknown> = { limit: 200, includeShort: true };
      if (whose) args.whose = whose;
      const rest = await call(caller, `/telemetry/sessions?${q(whose)}`);
      const viaMcp = await mcpJson(caller, 'relayhall_telemetry_sessions_list', args);
      expect({ whose, mcp: triples(viaMcp.sessions), w: viaMcp.whose, c: viaMcp.canWiden })
        .toEqual({ whose, mcp: triples(rest.json.sessions), w: rest.json.whose, c: rest.json.canWiden });
      const presenceArgs: Record<string, unknown> = { limit: 200 };
      if (whose) presenceArgs.whose = whose;
      const restPresence = await call(caller, `/telemetry/presence?limit=200${whose ? `&whose=${whose}` : ''}`);
      const mcpPresence = await mcpJson(caller, 'relayhall_telemetry_presence_list', presenceArgs);
      expect({ whose, mcp: triples(mcpPresence.sources), w: mcpPresence.whose })
        .toEqual({ whose, mcp: triples(restPresence.json.sources), w: restPresence.json.whose });
    }
    const bad = await mcp(caller, 'relayhall_telemetry_sessions_list', { whose: 'ALL' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/INVALID_SESSION_WHOSE|whose/);
  });

  test('the C3 credential reads every Account over MCP when it asks for all', async () => {
    const wideAnswer = await mcpJson(C3, 'relayhall_telemetry_sessions_list', { limit: 200, includeShort: true, whose: 'all' });
    expect(connectorsOf(wideAnswer.sessions)).toEqual(OURS);
    expect([wideAnswer.whose, wideAnswer.canWiden, wideAnswer.scope]).toEqual(['all', true, 'root']);
  });

  test.each([
    ['the C3 root-holding credential', () => C3.token as string, () => C3],
    ['an admin dashboard token (root)', () => A_JWT, () => A_SESSION],
    ['Main Connector B1', () => B1.token as string, () => B1],
  ])('%s through the CLI', async (_label, token, restCaller) => {
    for (const whose of [undefined, 'mine', 'all'] as const) {
      const args = ['telemetry', 'sessions', '--include-short', '--limit', '200', '--json'];
      if (whose) args.push('--whose', whose);
      const cli = await runCli(args, token());
      expect({ whose, code: cli.code, stderr: cli.code === 0 ? '' : cli.stderr.slice(0, 300) }).toEqual({ whose, code: 0, stderr: '' });
      const viaCli = JSON.parse(cli.stdout);
      const rest = await call(restCaller(), `/telemetry/sessions?${q(whose)}`);
      expect({ whose, cli: triples(viaCli.sessions), w: viaCli.whose, c: viaCli.canWiden })
        .toEqual({ whose, cli: triples(rest.json.sessions), w: rest.json.whose, c: rest.json.canWiden });
      const presenceArgs = ['telemetry', 'presence', '--limit', '200', '--json'];
      if (whose) presenceArgs.push('--whose', whose);
      const cliPresence = JSON.parse((await runCli(presenceArgs, token())).stdout);
      const restPresence = await call(restCaller(), `/telemetry/presence?limit=200${whose ? `&whose=${whose}` : ''}`);
      expect({ whose, cli: triples(cliPresence.sources), w: cliPresence.whose })
        .toEqual({ whose, cli: triples(restPresence.json.sources), w: restPresence.json.whose });
    }
    const bad = await runCli(['telemetry', 'sessions', '--whose', 'ALL', '--json'], token());
    expect(bad.code).not.toBe(0);
    expect(JSON.parse(bad.stdout).code).toBe('INVALID_SESSION_WHOSE');
  });
});

describe('D: GET /telemetry/presence resolves device from pairing, active credentials, and client components', () => {
  test.each([['legacy reads (rollups off)', 'off'], ['rollup reads (rollups on)', 'on']])(
    'resolves active pairedDevice, ignores revoked credentials, and reads reservations/components (%s)',
    async (_label, mode) => {
      process.env.RELAYHALL_TELEMETRY_ROLLUPS = mode;
      resetTelemetryRollupModeCache();

      // A1: active credential metadata.pairedDevice wins over a newer revoked credential.
      await pool.query(
        `UPDATE principal_credentials
            SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{pairedDevice}', '"Laptop-Active"')
          WHERE id = $1`,
        [(A1 as any).credentialId],
      );
      const revoked = await principalService.issueCredential(
        { principalId: A1.principalId, scopes: READ_SCOPES, transport: 'any' },
        SYSTEM_ACTOR,
      );
      await pool.query(
        `UPDATE principal_credentials
            SET revoked_at = NOW(),
                metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{pairedDevice}', '"Laptop-Revoked"')
          WHERE id = $1`,
        [revoked.credentialId],
      );

      // B1: connector_client_components platform + architecture fallback.
      await pool.query(
        `INSERT INTO connector_client_components (
           connector_principal_id, component, installed_version, runtime_name, platform, architecture, state
         ) VALUES ($1, 'mcpProxy', '1.9.0', 'python', 'linux-x64', 'x64', 'on')
         ON CONFLICT (connector_principal_id, component) DO UPDATE
           SET platform = EXCLUDED.platform, architecture = EXCLUDED.architecture, reported_at = NOW()`,
        [B1.principalId],
      );

      // O1: connector_pairing_reservations claim_device_name takes precedence.
      const resId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO connector_pairing_reservations (
           id, connector_principal_id, account_principal_id, session_id,
           code_salt, code_hash, reserved_scopes, state, expires_at, claim_device_name, used_at
         )
         SELECT $1::uuid, $2::uuid, $3::uuid, s.id, 'salt', 'hash', ARRAY['tasks:read'], 'used',
                NOW() + INTERVAL '10 minutes', 'Workstation-Pairing', NOW()
           FROM auth_sessions s WHERE s.principal_id = $3::uuid LIMIT 1`,
        [resId, O1.principalId, O_ID],
      );

      const presence = await call(A_SESSION, '/telemetry/presence?whose=all&limit=200');
      expect(presence.status).toBe(200);
      const byConnector = new Map<string, any>(
        (presence.json?.sources ?? []).map((s: any) => [String(s.connectorId), s]),
      );
      expect(byConnector.get(A1.principalId)?.device).toBe('Laptop-Active');
      expect(byConnector.get(B1.principalId)?.device).toBe('linux-x64 (x64)');
      expect(byConnector.get(O1.principalId)?.device).toBe('Workstation-Pairing');
    },
  );

  test('E1492: /telemetry/presence counts recent OTLP completed-turn sessions as active while excluding explicitly ended session epochs', async () => {
    process.env.RELAYHALL_TELEMETRY_ROLLUPS = 'on';
    resetTelemetryRollupModeCache();

    // A1 receives a 2-minute-old OTLP model_call carrying phase='completed' (still active mid-session)
    // AND an explicitly ended kind='session' phase='completed' mcp session 2m ago (excluded)
    // AND a live kind='session' phase='running' mcp session 1m ago (counted).
    const recentAt = new Date(Date.now() - 2 * 60_000).toISOString();
    const veryRecentAt = new Date(Date.now() - 60_000).toISOString();
    const otlpRef = pseudonym();
    const mcpEndedRef = pseudonym();
    const mcpLiveRef = pseudonym();

    const insertTyped = async (opts: {
      sourceProduct: string;
      sessionRef: string;
      eventKind: string;
      phase: string;
      observedAt: string;
    }) => {
      const eventId = crypto.randomUUID();
      const payload = {
        phase: opts.phase,
        source: { adapter: `${opts.sourceProduct}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
      };
      const raw = JSON.stringify(payload);
      await pool.query(
        `INSERT INTO session_events (
           event_id, idempotency_key, schema_version, policy_tier,
           source, source_instance, stream_generation, payload_hash, redaction_policy_version,
           account_id, connector_id, agent_id, source_product, session_ref,
           event_kind, observed_at, source_occurred_at, source_event_id, payload
         ) VALUES (
           $1::uuid, $2, 'rh.ai.telemetry/1.1', 0,
           $5, 'inst-1', 'gen-1', $9, 'tier0-v1',
           $3, $4, NULL, $5, $6, $7, $8::timestamptz, $8::timestamptz, $1::text, $10::jsonb
         )`,
        [eventId, `${A1.principalId}:${eventId}`, A_ID, A1.principalId, opts.sourceProduct, opts.sessionRef,
          opts.eventKind, opts.observedAt, crypto.createHash('sha256').update(raw).digest('hex'), raw],
      );
    };

    await insertTyped({ sourceProduct: PRODUCT, sessionRef: otlpRef, eventKind: 'model_call', phase: 'completed', observedAt: recentAt });
    await insertTyped({ sourceProduct: 'mcp', sessionRef: mcpEndedRef, eventKind: 'session', phase: 'completed', observedAt: recentAt });
    await insertTyped({ sourceProduct: 'mcp', sessionRef: mcpLiveRef, eventKind: 'session', phase: 'running', observedAt: veryRecentAt });

    resetPollCacheForTests();
    const presence = await call(A_SESSION, '/telemetry/presence?whose=all&limit=200');
    expect(presence.status).toBe(200);
    const a1Rows = (presence.json?.sources ?? []).filter((s: any) => s.connectorId === A1.principalId);
    const claudeRow = a1Rows.find((s: any) => s.sourceProduct === PRODUCT);
    const mcpRow = a1Rows.find((s: any) => s.sourceProduct === 'mcp');
    expect(claudeRow?.activeSessionCount).toBeGreaterThanOrEqual(1);
    expect(mcpRow?.activeSessionCount).toBe(1);
  });
});
