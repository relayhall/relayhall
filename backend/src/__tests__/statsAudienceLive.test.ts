/**
 * Stats & Analytics v2, slices S1 and S2 (card 529a9c61, owner request E1415;
 * design v0.2 sections 2.2, 2.3 and 7.1; Verifier conditions C2 and C3),
 * measured on the REAL routes (registry, auth middleware, shared
 * authorization, the MCP ingress) against a disposable PostgreSQL 16.
 *
 *   C2   an administrator (operator login session, the Account's own rh_
 *        credential, its Main Connector, a Connector holding services:admin)
 *        reads every Account's AGGREGATES, and still only its OWN sessions,
 *        session detail, session counts, presence and `coverage[]`, over REST
 *        and over MCP. Control: root sees the other Account's session and
 *        coverage; an Agent and a plain Connector of the administrator stay own.
 *   2.3  an own-tier caller naming another Account, a random UUID or any Group
 *        gets byte-identical 404 bodies on both aggregate routes; the subjects
 *        list is exactly the readable set.
 *   S2   filters intersect; Groups overlap (members are counted once in a
 *        union); the home-group partition sums to the total; the row bound
 *        holds under by=account (top-8 fold); by=account|group is an estate read.
 *   C3   the series cache: estate vs own, two owns, estate account=X vs own X,
 *        each its own entry, each second call a hit, and nothing caller
 *        specific (no coverage, no scope) inside the shared estate entry.
 *
 * Refuses to run without RELAYHALL_TEST_DB_URL, and refuses a non-disposable
 * target. Telemetry rows are written straight into session_events; the
 * migration-210 trigger writes the rollups, exactly as ingest does.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import { insertGroupRow } from './support/groupRows';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the stats audience is measured over stored principals, chains, '
    + 'credentials and telemetry rows, so this suite never skips. Load database/init.sql into a disposable database, '
    + 'run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The stats audience suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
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
const {
  resetTelemetryRollupModeCache, resetTelemetrySeriesCache, telemetrySeriesCacheCounters,
} = require('../services/TelemetryProjectionService');

jest.setTimeout(300_000);

const SYSTEM_ACTOR = { handle: 'stats-audience-suite', authMethod: 'system' as const };
const tag = (): string => crypto.randomBytes(5).toString('hex');
const READ_SCOPES = ['services:read', 'tasks:read'];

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

/** One JSON-RPC tools/call over the REAL `/mcp` route (introspection plane: no bootstrap needed). */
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

/** The detailed MCP answer as JSON (the REST envelope, field for field), fence stripped if present. */
async function mcpJson(who: Caller, name: string, args: Record<string, unknown>): Promise<any> {
  const answer = await mcp(who, name, { ...args, response_format: 'detailed' });
  expect({ who: who.label, name, error: answer.isError ? answer.text.slice(0, 300) : null }).toEqual({ who: who.label, name, error: null });
  const start = answer.text.indexOf('{');
  return JSON.parse(answer.text.slice(start, answer.text.lastIndexOf('}') + 1));
}

// ── fixtures ──

async function makeAccount(label: string, role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`sal-${label}-${tag()}`, role]);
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

async function connectorOf(label: string, accountId: string, scopes: string[], main = false): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'stats audience suite connector', $3::jsonb) RETURNING id`,
    [`sal-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  if (main) {
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [id, accountId]);
    principalService.invalidatePrincipals([id]);
  }
  return credentialFor(label, accountId, id, scopes);
}

/** The Account's OWN credential (stored shape: minted on a scratch Connector and moved to the Account). */
async function accountCredential(label: string, accountId: string): Promise<Caller> {
  const scratch = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3::jsonb) RETURNING id`,
    [`sal-scratch-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const minted = await credentialFor(label, accountId, String(scratch.rows[0].id), READ_SCOPES);
  await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE id = $1', [minted.credentialId, accountId]);
  principalService.invalidatePrincipals([accountId, String(scratch.rows[0].id)]);
  return { ...minted, principalId: accountId };
}

async function agentOf(label: string, accountId: string, parentId: string): Promise<Caller> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`sal-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`sal-${label}-${tag()}`, parentId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return credentialFor(label, accountId, String(created.rows[0].id), READ_SCOPES);
}

async function reporterOf(accountId: string): Promise<string> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3::jsonb) RETURNING id`,
    [`sal-reporter-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return String(created.rows[0].id);
}

function pseudonym(): string {
  return `rhp_${crypto.randomBytes(27).toString('base64url').slice(0, 27)}`;
}

/** One stored telemetry event; the migration-210 trigger rolls it up as ingest would. */
async function insertEvent(opts: {
  accountId: string; connectorId: string; product: string; sessionRef: string; model?: string; input?: number; output?: number;
}): Promise<void> {
  const eventId = crypto.randomUUID();
  const payload = {
    source: { adapter: `${opts.product}-adapter`, adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested', last_verified: '2026-12-01' },
    model: { provider: 'anthropic', resolved: opts.model ?? 'claude-opus-5' },
    usage: { input_tokens: opts.input ?? 100, output_tokens: opts.output ?? 10, cost: { amount: 0.5, currency: 'USD', basis: 'estimated' } },
  };
  const text = JSON.stringify(payload);
  const observedAt = new Date(Date.now() - 60_000).toISOString();
  await pool.query(
    `INSERT INTO session_events (
       event_id, idempotency_key, schema_version, policy_tier,
       source, source_instance, stream_generation, payload_hash, redaction_policy_version,
       account_id, connector_id, source_product, session_ref,
       event_kind, observed_at, source_occurred_at, source_event_id, payload
     ) VALUES (
       $1::uuid, $2, 'rh.ai.telemetry/1.1', 0,
       $5, 'inst-1', 'gen-1', $9, 'tier0-v1',
       $3, $4, $5, $6, 'model_call', $7::timestamptz, $7::timestamptz, $1::text, $8::jsonb
     )`,
    [eventId, `${opts.connectorId}:${eventId}`, opts.accountId, opts.connectorId, opts.product, opts.sessionRef, observedAt, text,
      crypto.createHash('sha256').update(text).digest('hex')],
  );
}

async function makeGroup(name: string, members: string[]): Promise<string> {
  // A Group is a principal of kind 'group' with the same id (migration 146): the one raw-SQL fixture.
  const id = await insertGroupRow(pool, { name: `${name}-${tag()}` });
  for (const member of members) {
    await pool.query('INSERT INTO group_members (group_id, account_principal_id) VALUES ($1, $2)', [id, member]);
  }
  return id;
}

// ── the estate under test ──

const PRODUCT_A = 'claude-code';
const PRODUCT_B = 'codex';
let ADMIN_ID: string;       // an operator Account: an administrator, NOT root
let OTHER_ID: string;       // a plain Account
let ROOT_ID: string;        // an admin-role Account: its login session carries root
let REPORTER_A: string;
let REPORTER_B: string;
let REF_A: string;
let REF_B: string;
let GROUP_BOTH: string;     // members ADMIN and OTHER
let GROUP_OTHER: string;    // member OTHER only (overlaps GROUP_BOTH)
let EVENTS_A = 0;
let savedRollupState: { mode: string; backfill_status: string; backfill_watermark: unknown } | null = null;
let EVENTS_B = 0;

let ADMIN_SESSION: Caller;
let ADMIN_ACCOUNT: Caller;
let ADMIN_MAIN: Caller;
let ADMIN_SADMIN: Caller;
let ADMIN_PLAIN: Caller;
let ADMIN_AGENT: Caller;
let OTHER_SESSION: Caller;
let OTHER_BEARER: Caller;
let ROOT_SESSION: Caller;

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);
  // The series reads rollups only. A fresh install is already ready; if a suite
  // before this one left the state otherwise, set it for this suite and put the
  // stored row back afterwards, so the suites sharing one database stay independent.
  const state = await pool.query('SELECT mode, backfill_status, backfill_watermark FROM telemetry_rollup_state WHERE id = 1');
  savedRollupState = state.rows[0] ?? null;
  if (!savedRollupState || savedRollupState.mode !== 'on' || !['complete', 'not_needed'].includes(savedRollupState.backfill_status)) {
    await pool.query(`UPDATE telemetry_rollup_state SET mode = 'on', backfill_status = 'complete', backfill_watermark = NOW() WHERE id = 1`);
  }
  resetTelemetryRollupModeCache();
  resetTelemetrySeriesCache();

  ADMIN_ID = await makeAccount('operator', 'operator');
  OTHER_ID = await makeAccount('other', 'user');
  ROOT_ID = await makeAccount('root', 'admin');
  REPORTER_A = await reporterOf(ADMIN_ID);
  REPORTER_B = await reporterOf(OTHER_ID);
  REF_A = pseudonym();
  REF_B = pseudonym();
  for (let i = 0; i < 3; i += 1) {
    await insertEvent({ accountId: ADMIN_ID, connectorId: REPORTER_A, product: PRODUCT_A, sessionRef: REF_A, model: 'claude-opus-5' });
    EVENTS_A += 1;
  }
  for (let i = 0; i < 5; i += 1) {
    await insertEvent({ accountId: OTHER_ID, connectorId: REPORTER_B, product: PRODUCT_B, sessionRef: REF_B, model: 'gpt-6' });
    EVENTS_B += 1;
  }
  GROUP_BOTH = await makeGroup('sal-both', [ADMIN_ID, OTHER_ID]);
  GROUP_OTHER = await makeGroup('sal-other', [OTHER_ID]);
  await pool.query(`INSERT INTO account_home_groups (account_principal_id, group_id, source) VALUES ($1, $2, 'admin')`, [ADMIN_ID, GROUP_BOTH]);

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  ADMIN_SESSION = await sessionFor('operator session', ADMIN_ID);
  ADMIN_ACCOUNT = await accountCredential('operator own credential', ADMIN_ID);
  ADMIN_MAIN = await connectorOf('operator Main Connector', ADMIN_ID, READ_SCOPES, true);
  ADMIN_SADMIN = await connectorOf('operator services:admin Connector', ADMIN_ID, [...READ_SCOPES, 'services:admin']);
  ADMIN_PLAIN = await connectorOf('operator plain Connector', ADMIN_ID, READ_SCOPES);
  ADMIN_AGENT = await agentOf('operator Agent', ADMIN_ID, ADMIN_MAIN.principalId);
  OTHER_SESSION = await sessionFor('plain session', OTHER_ID);
  OTHER_BEARER = await connectorOf('plain Main Connector', OTHER_ID, READ_SCOPES, true);
  ROOT_SESSION = await sessionFor('root session', ROOT_ID);
});

afterAll(async () => {
  if (savedRollupState) {
    await pool.query(
      'UPDATE telemetry_rollup_state SET mode = $1, backfill_status = $2, backfill_watermark = $3 WHERE id = 1',
      [savedRollupState.mode, savedRollupState.backfill_status, savedRollupState.backfill_watermark]);
    resetTelemetryRollupModeCache();
  }
  delete process.env.RELAYHALL_TELEMETRY_SERIES_CACHE;
  resetTelemetrySeriesCache();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const ESTATE_READERS = (): Caller[] => [ADMIN_SESSION, ADMIN_ACCOUNT, ADMIN_MAIN, ADMIN_SADMIN];
const pointPath = (ref: string, connector: string, product: string): string =>
  `/telemetry/sessions/${ref}?connectorId=${connector}&sourceProduct=${product}`;
const connectorsOf = (rows: any[]): string[] => [...new Set(rows.map((row) => String(row.connectorId)))].sort();

describe('C2: administrators read every Account\'s aggregates, and still only their own sessions and presence', () => {
  test.each([
    ['operator login session', () => ADMIN_SESSION],
    ['operator own rh_ credential', () => ADMIN_ACCOUNT],
    ['operator Main Connector', () => ADMIN_MAIN],
    ['operator services:admin Connector', () => ADMIN_SADMIN],
  ])('%s: REST', async (_label, who) => {
    const caller = who();
    const sessions = await call(caller, '/telemetry/sessions?limit=200');
    expect(sessions.status).toBe(200);
    expect(connectorsOf(sessions.json.sessions)).toEqual([REPORTER_A]);
    expect(sessions.json.scope).toBe(`account:${ADMIN_ID}`);

    const counts = await call(caller, '/telemetry/sessions/counts');
    expect(counts.status).toBe(200);
    expect(counts.json.scope).toBe(`account:${ADMIN_ID}`);

    const presence = await call(caller, '/telemetry/presence?limit=200');
    expect(presence.status).toBe(200);
    expect(connectorsOf(presence.json.sources)).toEqual([REPORTER_A]);

    const foreign = await call(caller, pointPath(REF_B, REPORTER_B, PRODUCT_B));
    expect([foreign.status, foreign.json.code]).toEqual([404, 'TELEMETRY_SESSION_NOT_FOUND']);
    const own = await call(caller, pointPath(REF_A, REPORTER_A, PRODUCT_A));
    expect(own.status).toBe(200);

    const stats = await call(caller, '/telemetry/stats?windowDays=7&limit=200');
    expect(stats.status).toBe(200);
    expect(stats.json.audience).toBe('estate');
    expect(stats.json.scope).toBe(`account:${ADMIN_ID}`);
    expect(stats.json.totals.events).toBeGreaterThanOrEqual(EVENTS_A + EVENTS_B);
    expect(stats.json.totals.sessions).toBeGreaterThanOrEqual(2);
    // coverage[] is a presence projection: the caller's own Account only (623632b0).
    expect(connectorsOf(stats.json.coverage)).toEqual([REPORTER_A]);
  });

  test.each([
    ['operator own rh_ credential', () => ADMIN_ACCOUNT],
    ['operator Main Connector', () => ADMIN_MAIN],
    ['operator services:admin Connector', () => ADMIN_SADMIN],
  ])('%s: the same over MCP', async (_label, who) => {
    const caller = who();
    const sessions = await mcpJson(caller, 'relayhall_telemetry_sessions_list', { limit: 200 });
    expect(connectorsOf(sessions.sessions)).toEqual([REPORTER_A]);
    const presence = await mcpJson(caller, 'relayhall_telemetry_presence_list', { limit: 200 });
    expect(connectorsOf(presence.sources)).toEqual([REPORTER_A]);
    const foreign = await mcp(caller, 'relayhall_telemetry_session_get', { sessionRef: REF_B, connectorId: REPORTER_B, sourceProduct: PRODUCT_B });
    expect(foreign.isError).toBe(true);
    expect(foreign.text).toMatch(/TELEMETRY_SESSION_NOT_FOUND/);
    const stats = await mcpJson(caller, 'relayhall_telemetry_stats_get', { windowDays: 7, limit: 200 });
    expect(stats.audience).toBe('estate');
    expect(stats.totals.events).toBeGreaterThanOrEqual(EVENTS_A + EVENTS_B);
    expect(connectorsOf(stats.coverage)).toEqual([REPORTER_A]);
  });

  test.each([
    ['an Agent under the operator\'s Main', () => ADMIN_AGENT],
    ['the operator\'s plain Connector (neither Main nor services:admin)', () => ADMIN_PLAIN],
    ['a plain Account\'s Main Connector', () => OTHER_BEARER],
  ])('%s is the OWN tier on every plane', async (_label, who) => {
    const caller = who();
    const stats = await call(caller, '/telemetry/stats?windowDays=7&limit=200');
    expect([stats.status, stats.json.audience]).toEqual([200, 'own']);
    const mcpStats = await mcpJson(caller, 'relayhall_telemetry_stats_get', { windowDays: 7, limit: 200 });
    expect(mcpStats.audience).toBe('own');
    expect(mcpStats.totals).toEqual(stats.json.totals);
  });

  test('control: root sees the other Account\'s session, presence and coverage', async () => {
    const foreign = await call(ROOT_SESSION, pointPath(REF_B, REPORTER_B, PRODUCT_B));
    expect(foreign.status).toBe(200);
    // Card 89796bca: root's list reads default to its own Account; the estate-wide arm is whose=all.
    const presence = await call(ROOT_SESSION, '/telemetry/presence?limit=200&whose=all');
    expect(connectorsOf(presence.json.sources)).toEqual(expect.arrayContaining([REPORTER_A, REPORTER_B]));
    const stats = await call(ROOT_SESSION, '/telemetry/stats?windowDays=7&limit=200');
    expect([stats.json.audience, stats.json.scope]).toEqual(['estate', 'root']);
    expect(connectorsOf(stats.json.coverage)).toEqual(expect.arrayContaining([REPORTER_A, REPORTER_B]));
  });

  test('the own tier is unchanged: the plain Account reads only its own totals and coverage', async () => {
    const stats = await call(OTHER_SESSION, '/telemetry/stats?windowDays=7&limit=200');
    expect([stats.status, stats.json.audience, stats.json.scope]).toEqual([200, 'own', `account:${OTHER_ID}`]);
    expect(stats.json.totals.events).toBe(EVENTS_B);
    expect(connectorsOf(stats.json.coverage)).toEqual([REPORTER_B]);
  });
});

describe('2.3: no existence leak, and the subjects list is exactly the readable set', () => {
  test('own tier: another Account, a random UUID and any Group answer byte-identical 404s on both routes and MCP', async () => {
    for (const route of ['/telemetry/stats', '/telemetry/stats/series?range=24h&']) {
      const sep = route.includes('?') ? '' : '?';
      const bodies = await Promise.all([
        call(OTHER_SESSION, `${route}${sep}account=${ADMIN_ID}`),
        call(OTHER_SESSION, `${route}${sep}account=${crypto.randomUUID()}`),
        call(OTHER_SESSION, `${route}${sep}group=${GROUP_OTHER}`),
        call(OTHER_SESSION, `${route}${sep}group=${crypto.randomUUID()}`),
      ]);
      for (const answer of bodies) {
        expect(answer.status).toBe(404);
        expect(answer.text).toBe(bodies[0].text);
      }
      expect(bodies[0].json.code).toBe('STATS_SUBJECT_NOT_FOUND');
      const self = await call(OTHER_SESSION, `${route}${sep}account=${OTHER_ID}`);
      expect(self.status).toBe(200);
    }
    const viaMcp = await Promise.all([
      mcp(OTHER_BEARER, 'relayhall_telemetry_stats_get', { account: [ADMIN_ID] }),
      mcp(OTHER_BEARER, 'relayhall_telemetry_stats_get', { account: [crypto.randomUUID()] }),
      mcp(OTHER_BEARER, 'relayhall_telemetry_stats_get', { group: [GROUP_OTHER] }),
    ]);
    for (const answer of viaMcp) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toBe(viaMcp[0].text);
      expect(answer.text).toMatch(/STATS_SUBJECT_NOT_FOUND/);
    }
  });

  test('estate: a missing Account or Group is the same 404; a malformed id is 400 on every tier', async () => {
    const missingA = await call(ADMIN_SESSION, `/telemetry/stats?account=${crypto.randomUUID()}`);
    const missingG = await call(ADMIN_SESSION, `/telemetry/stats?group=${crypto.randomUUID()}`);
    expect(missingA.status).toBe(404);
    expect(missingG.text).toBe(missingA.text);
    for (const who of [ADMIN_SESSION, OTHER_SESSION]) {
      const bad = await call(who, '/telemetry/stats?account=not-a-uuid');
      expect([bad.status, bad.json.code]).toEqual([400, 'INVALID_STATS_PARAMETER']);
    }
  });

  test('by=account and by=group are estate reads', async () => {
    for (const by of ['account', 'group']) {
      const own = await call(OTHER_SESSION, `/telemetry/stats/series?range=24h&by=${by}`);
      expect([own.status, own.json.code]).toEqual([403, 'STATS_ESTATE_REQUIRED']);
    }
  });

  test('GET /stats/subjects: the estate lists every Account and Group; the own tier only itself', async () => {
    for (const who of ESTATE_READERS()) {
      const answer = await call(who, '/stats/subjects');
      expect([answer.status, answer.json.audience]).toEqual([200, 'estate']);
      const ids = answer.json.accounts.map((row: any) => row.id);
      expect(ids).toEqual(expect.arrayContaining([ADMIN_ID, OTHER_ID, ROOT_ID]));
      expect(ids).not.toContain(REPORTER_A);
      const groups = Object.fromEntries(answer.json.groups.map((row: any) => [row.id, row.memberCount]));
      expect([groups[GROUP_BOTH], groups[GROUP_OTHER]]).toEqual([2, 1]);
      expect(answer.json.accounts.find((row: any) => row.id === ADMIN_ID).homeGroupId).toBe(GROUP_BOTH);
    }
    const own = await call(OTHER_SESSION, '/stats/subjects');
    expect(own.json).toEqual({
      success: true, audience: 'own', truncated: false, groups: [],
      accounts: [expect.objectContaining({ id: OTHER_ID, homeGroupId: null })],
    });
    const viaMcp = await mcpJson(OTHER_BEARER, 'relayhall_stats_subjects_list', {});
    expect(viaMcp.accounts.map((row: any) => row.id)).toEqual([OTHER_ID]);
    const viaAgent = await mcpJson(ADMIN_AGENT, 'relayhall_stats_subjects_list', {});
    expect([viaAgent.audience, viaAgent.accounts.map((row: any) => row.id)]).toEqual(['own', [ADMIN_ID]]);
  });
});

describe('S2: filters, overlapping Groups, the home-group partition and the row bound', () => {
  const events = async (query: string): Promise<number> => {
    const answer = await call(ADMIN_SESSION, `/telemetry/stats?windowDays=7&limit=200&${query}`);
    expect(answer.status).toBe(200);
    return answer.json.totals.events;
  };

  test('Accounts, Groups (union of current members), Connector, model and harness intersect', async () => {
    expect(await events(`account=${ADMIN_ID}`)).toBe(EVENTS_A);
    expect(await events(`account=${OTHER_ID}`)).toBe(EVENTS_B);
    expect(await events(`account=${ADMIN_ID},${OTHER_ID}`)).toBe(EVENTS_A + EVENTS_B);
    expect(await events(`group=${GROUP_OTHER}`)).toBe(EVENTS_B);
    // Overlapping Groups: OTHER is in both and is counted once.
    expect(await events(`group=${GROUP_BOTH}&group=${GROUP_OTHER}`)).toBe(EVENTS_A + EVENTS_B);
    expect(await events(`account=${ADMIN_ID}&group=${GROUP_OTHER}`)).toBe(EVENTS_A + EVENTS_B);
    expect(await events(`account=${ADMIN_ID}&harness=${PRODUCT_B}`)).toBe(0);
    expect(await events(`account=${ADMIN_ID}&harness=${PRODUCT_A}`)).toBe(EVENTS_A);
    expect(await events(`connector=${REPORTER_B}`)).toBe(EVENTS_B);
    expect(await events(`model=gpt-6&account=${ADMIN_ID},${OTHER_ID}`)).toBe(EVENTS_B);
    // The own tier's dimension filters narrow only its own rows.
    const own = await call(OTHER_SESSION, `/telemetry/stats?windowDays=7&connector=${REPORTER_A}`);
    expect([own.status, own.json.totals.events]).toEqual([200, 0]);
  });

  test('by=account and by=group (home group, with No home group) partition the total', async () => {
    const total = await call(ADMIN_SESSION, `/telemetry/stats/series?range=24h&by=harness&account=${ADMIN_ID},${OTHER_ID}`);
    const sum = (body: any): number => body.series.reduce(
      (acc: number, line: any) => acc + line.points.reduce((s: number, p: any) => s + p.events, 0), 0);
    expect(sum(total.json)).toBe(EVENTS_A + EVENTS_B);
    const byAccount = await call(ADMIN_SESSION, `/telemetry/stats/series?range=24h&by=account&account=${ADMIN_ID},${OTHER_ID}`);
    expect(byAccount.status).toBe(200);
    expect(byAccount.json.series.map((line: any) => line.key).sort()).toEqual([ADMIN_ID, OTHER_ID].sort());
    expect(sum(byAccount.json)).toBe(EVENTS_A + EVENTS_B);
    const byGroup = await call(ADMIN_SESSION, `/telemetry/stats/series?range=24h&by=group&account=${ADMIN_ID},${OTHER_ID}`);
    expect(byGroup.status).toBe(200);
    const lines = Object.fromEntries(byGroup.json.series.map((line: any) => [line.key ?? 'none', line]));
    expect(lines[GROUP_BOTH].points.reduce((s: number, p: any) => s + p.events, 0)).toBe(EVENTS_A);
    expect(lines.none.label).toBe('No home group');
    expect(lines.none.points.reduce((s: number, p: any) => s + p.events, 0)).toBe(EVENTS_B);
    expect(sum(byGroup.json)).toBe(sum(total.json));
    // A model filter leaves sessions unsplit.
    const byModel = await call(ADMIN_SESSION, '/telemetry/stats/series?range=24h&model=gpt-6');
    expect(byModel.json.sessions.unit).toBeNull();
  });

  test('the row bound holds under by=account: twelve Accounts fold to the top eight plus other', async () => {
    const many: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const account = await makeAccount(`many${i}`, 'user');
      const reporter = await reporterOf(account);
      await insertEvent({ accountId: account, connectorId: reporter, product: PRODUCT_A, sessionRef: pseudonym() });
      many.push(account);
    }
    resetTelemetrySeriesCache();
    const answer = await call(ADMIN_SESSION, `/telemetry/stats/series?range=24h&by=account&account=${many.join(',')}`);
    expect(answer.status).toBe(200);
    expect(answer.json.series.filter((line: any) => !line.folded)).toHaveLength(8);
    expect(answer.json.series.filter((line: any) => line.folded)).toHaveLength(1);
  });
});

describe('C3: the series cache key carries the whole audience and the filters', () => {
  beforeAll(() => {
    process.env.RELAYHALL_TELEMETRY_SERIES_CACHE = 'on';
    resetTelemetrySeriesCache();
  });
  afterAll(() => {
    delete process.env.RELAYHALL_TELEMETRY_SERIES_CACHE;
    resetTelemetrySeriesCache();
  });

  const eventsOf = (body: any): number => body.series.reduce(
    (acc: number, line: any) => acc + line.points.reduce((s: number, p: any) => s + p.events, 0), 0);

  async function twice(who: Caller, query: string): Promise<{ first: Answer; second: Answer; hits: number; misses: number }> {
    const before = telemetrySeriesCacheCounters();
    const first = await call(who, `/telemetry/stats/series?range=7d&by=harness${query}`);
    const second = await call(who, `/telemetry/stats/series?range=7d&by=harness${query}`);
    const after = telemetrySeriesCacheCounters();
    return { first, second, hits: after.hit - before.hit, misses: after.miss - before.miss };
  }

  test('estate and own, same parameters: different answers, separate entries, each second call a hit', async () => {
    const estate = await twice(ADMIN_SESSION, '');
    const own = await twice(OTHER_SESSION, '');
    expect([estate.first.status, own.first.status]).toEqual([200, 200]);
    expect([estate.misses, estate.hits]).toEqual([1, 1]);
    expect([own.misses, own.hits]).toEqual([1, 1]);
    expect(eventsOf(estate.first.json)).toBeGreaterThan(eventsOf(own.first.json));
    expect(eventsOf(own.first.json)).toBe(EVENTS_B);
    expect(estate.second.json.series).toEqual(estate.first.json.series);

    // A second ESTATE reader shares the one estate entry (a hit), and the
    // cached body carries nothing caller specific: no coverage, and the route
    // adds scope/audience per caller AFTER the cache.
    const before = telemetrySeriesCacheCounters();
    const otherEstate = await call(ADMIN_MAIN, '/telemetry/stats/series?range=7d&by=harness');
    expect(telemetrySeriesCacheCounters().hit - before.hit).toBe(1);
    expect(otherEstate.json.series).toEqual(estate.first.json.series);
    expect(otherEstate.json).not.toHaveProperty('coverage');
    expect([estate.first.json.scope, otherEstate.json.scope]).toEqual([`account:${ADMIN_ID}`, `account:${ADMIN_ID}`]);
    const rootRead = await call(ROOT_SESSION, '/telemetry/stats/series?range=7d&by=harness');
    expect(rootRead.json.scope).toBe('root');
    expect(rootRead.json.series).toEqual(estate.first.json.series);
    expect(JSON.stringify(otherEstate.json.series)).not.toMatch(/coverage|sessionRef|rhp_/);
  });

  test('two own readers of different Accounts never cross-hit', async () => {
    resetTelemetrySeriesCache();
    const b = await twice(OTHER_SESSION, '');
    const before = telemetrySeriesCacheCounters();
    const a = await call(ADMIN_PLAIN, '/telemetry/stats/series?range=7d&by=harness');
    const after = telemetrySeriesCacheCounters();
    expect([after.miss - before.miss, after.hit - before.hit]).toEqual([1, 0]);
    expect(eventsOf(a.json)).toBe(EVENTS_A);
    expect(eventsOf(b.first.json)).toBe(EVENTS_B);
  });

  test('estate account=X and own X: the same numbers, separate entries', async () => {
    resetTelemetrySeriesCache();
    const estateX = await twice(ADMIN_SESSION, `&account=${OTHER_ID}`);
    const ownX = await twice(OTHER_SESSION, '');
    expect([estateX.misses, ownX.misses]).toEqual([1, 1]);
    expect(estateX.first.json.series).toEqual(ownX.first.json.series);
  });
});
