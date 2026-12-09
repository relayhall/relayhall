/**
 * F7-QUOTA S1 (card 5908f92c; design v1.1 sections 6 and 7; owner rulings E659 and E537): the reported
 * usage quotas on the four planes, over a REAL disposable PostgreSQL, the PRODUCTION routers (the protected
 * registry behind the real authentication and shared-authorization middleware) and the in-process MCP
 * ingress, with real login sessions and real Connector credentials. It measures, on stored rows:
 *
 *   (R) the report: MCP relayhall_usage_quota_report is ONE POST /telemetry/quotas; the snapshot is stored
 *       for the caller's own Connector and its Account; the four outcomes (accepted, duplicate, older,
 *       conflict) are the route's, and REST, MCP and the CLI give the same answer to the same snapshot;
 *   (F) refusal parity: the same refusal on REST, MCP and the CLI for a credential without telemetry:write,
 *       an undeclared product, an invalid snapshot and a chain with no Connector (the dashboard session too);
 *   (P) the four planes list the same quotas to the same caller: the dashboard (a login session), REST
 *       (a Connector bearer), the CLI (`quotas list --json`) and MCP (relayhall_usage_quota_list, detailed);
 *       a stranger's quotas are never listed on any plane, and a credential without services:read is refused
 *       alike;
 *   (S) one real-process stdio MCP entry reports a quota, read back over REST.
 *
 * The core stores and shows these quotas and never enforces them; no plane here sets a limit (V-F7Q-1).
 *
 * DESTRUCTIVE: writes principals, services, credentials, sessions, session briefs and quota rows. It
 * refuses any deployment database and any non-local host, and FAILS (never skips) without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: reported usage quotas are measured on stored rows, so this suite never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The usage quota planes suite refuses a non-disposable database target');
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
const { principalService } = require('../services/PrincipalService');
const mcpHttp = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const BACKEND_DIR = path.resolve(__dirname, '..', '..');
const TSX_CLI = path.join(BACKEND_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const PRODUCT = 'usage-reporter';
const ALL_SCOPES = ['tasks:read', 'tasks:write', 'telemetry:write', 'services:read'];

let server: http.Server;
let origin: string;

interface Caller { label: string; principalId: string; headers: Record<string, string>; token?: string }
interface Answer { status: number; json: any; text: string }
interface McpAnswer { isError: boolean; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<McpAnswer> {
  const response = await fetch(`${origin}${mcpHttp.MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${who.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { isError: Boolean(json?.result?.isError || json?.error), text: String(json?.result?.content?.[0]?.text ?? JSON.stringify(json?.error ?? text)) };
}

/** A detailed MCP answer without the server's root untrusted-data marker: the REST body, if parity holds. */
function mcpBody(answer: McpAnswer): any {
  expect([answer.isError, answer.text.slice(0, 300)]).toEqual([false, expect.any(String)]);
  const { __relayhall_untrusted_fields: marker, ...body } = JSON.parse(answer.text);
  expect(marker).toEqual(expect.objectContaining({ coverage: 'all_string_leaves' }));
  return body;
}

/** `relayhall <args>` as a separate process against the running board, with an rh_ credential. */
function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string | undefined> = { ...process.env, RELAYHALL_TOKEN: token, RELAYHALL_API_URL: origin, HOME: os.tmpdir() };
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function snapshotFile(snapshot: Record<string, unknown>): string {
  const file = path.join(os.tmpdir(), `uq-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(snapshot));
  return file;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One report through `send`, past the per-connector rate limit (about one report a second): a RATE_LIMITED
 * answer on any plane is waited out and sent again, unchanged. Any other answer is returned.
 */
async function paced<T>(send: () => Promise<T>, limited: (answer: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const answer = await send();
    if (!limited(answer)) return answer;
    await pause(300);
  }
  throw new Error('the quota report stayed rate limited');
}
const restReport = (who: Caller, body: Record<string, unknown>) => paced(() => call(who, 'POST', '/telemetry/quotas', body), (a) => a.status === 429);
const mcpReport = (who: Caller, body: Record<string, unknown>) => paced(
  () => mcp(who, 'relayhall_usage_quota_report', { ...body, response_format: 'detailed' }), (a) => a.isError && a.text.includes('[RATE_LIMITED]'));
const cliReport = (who: Caller, body: Record<string, unknown>) => paced(
  () => cli(who.token!, ['quotas', 'report', '--file', snapshotFile(body), '--json']), (a) => a.stdout.includes('"RATE_LIMITED"'));

async function account(role: string, label: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`uq-${label}-${tag()}`, role]);
  const principalId = String(created.rows[0].id);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

/** A registered Connector of `owner` (a services row whose descriptor declares PRODUCT), with a bearer credential. */
async function connectorOf(owner: Caller, label: string, scopes: string[] = ALL_SCOPES): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'usage quota planes suite connector', $3::jsonb) RETURNING id`,
    [`uq-connector-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const descriptor = { telemetry: { tier: 'presence', products: [PRODUCT] } };
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, principal_id, current_descriptor_version)
     VALUES ($1, $1, 'usage quota planes suite', 'connector', 'published', $2, 1) RETURNING id`, [`uq-conn-${tag()}`, principalId]);
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash, created_by_principal_id)
     VALUES ($1, 1, $2::jsonb, $3, NULL)`,
    [String(service.rows[0].id), JSON.stringify(descriptor), crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')]);
  const issued = await principalService.issueCredential({ principalId, scopes, label: `uq-${tag()}`, transport: 'any' });
  return { label, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** A bearer whose principal IS the Account (issued to a carrier, then rebound), as the precedent suites build one. */
async function bearerOfAccount(owner: Caller): Promise<Caller> {
  const carrier = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'carrier', $3::jsonb) RETURNING id`,
    [`uq-carrier-${tag()}`, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const carrierId = String(carrier.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: carrierId, scopes: ALL_SCOPES, label: `uq-${tag()}`, transport: 'any' });
  await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE principal_id = $1', [carrierId, owner.principalId]);
  principalService.invalidatePrincipals([carrierId, owner.principalId]);
  return { label: 'account-bearer', principalId: owner.principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** The session brief that opens the work plane for this credential (the report tool is bootstrap-gated). */
async function bootstrap(who: Caller): Promise<void> {
  const brief = await mcp(who, 'relayhall_brief_compile', { session: true });
  expect([who.label, brief.isError]).toEqual([who.label, false]);
}

/** A snapshot observed `secondsAgo` before now, for `providerAccountId`. */
function snapshot(providerAccountId: string, secondsAgo: number, used = 42, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'rh.usage-quota/1', sourceProduct: PRODUCT, provider: 'anthropic', providerAccountId,
    label: 'Team plan', observedAt: new Date(Date.now() - secondsAgo * 1000).toISOString(), status: 'reported',
    windows: [{ id: 'five-hour', label: '5 hours', unit: 'percent', used, limit: 100, durationMinutes: 300 }],
    ...over,
  };
}

/** The stored rows for one provider account: who they are attributed to, read off the table. */
async function storedRows(providerAccountId: string): Promise<Array<{ account_id: string; connector_id: string }>> {
  const rows = await pool.query(
    `SELECT account_id::text, connector_id::text FROM usage_quota_snapshots WHERE provider_account_id = $1 ORDER BY connector_id`,
    [providerAccountId]);
  return rows.rows;
}

let OWNER: Caller; let STRANGER: Caller;
let CONN: Caller; let SIBLING: Caller; let STRANGER_CONN: Caller; let ACCOUNT_BEARER: Caller;
let NO_WRITE: Caller; let NO_READ: Caller;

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
  STRANGER = await account('editor', 'stranger');
  CONN = await connectorOf(OWNER, 'connector');
  SIBLING = await connectorOf(OWNER, 'sibling');
  STRANGER_CONN = await connectorOf(STRANGER, 'stranger-connector');
  ACCOUNT_BEARER = await bearerOfAccount(OWNER);
  NO_WRITE = await connectorOf(OWNER, 'no-telemetry-write', ['tasks:read', 'tasks:write', 'services:read']);
  NO_READ = await connectorOf(OWNER, 'no-services-read', ['tasks:read', 'tasks:write', 'telemetry:write']);
  for (const who of [CONN, SIBLING, STRANGER_CONN, ACCOUNT_BEARER, NO_WRITE, NO_READ]) await bootstrap(who);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ═════════════════════ (R) the report ═════════════════════

test('UQ report (R): MCP stores the snapshot for the caller\'s own Connector; the four outcomes are the route\'s, the same on REST, MCP and the CLI', async () => {
  const providerAccountId = `acct-r-${tag()}`;
  const first = snapshot(providerAccountId, 30);
  // MCP first: accepted, stored for CONN and its Account, read back over REST.
  const accepted = mcpBody(await mcpReport(CONN, first));
  expect(accepted).toEqual({ schemaVersion: 'rh.usage-quota/1', outcome: 'accepted' });
  const readBack = await call(CONN, 'GET', '/telemetry/quotas');
  expect(readBack.status).toBe(200);
  const stored = (readBack.json.accounts as any[]).filter((row) => row.providerAccountId === providerAccountId);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ connectorId: CONN.principalId, sourceProduct: PRODUCT, provider: 'anthropic', status: 'reported', stale: false });
  expect(stored[0].windows).toEqual([{ id: 'five-hour', label: '5 hours', unit: 'percent', used: 42, limit: 100, durationMinutes: 300 }]);
  expect(await storedRows(providerAccountId)).toEqual([{ account_id: OWNER.principalId, connector_id: CONN.principalId }]);
  // The same snapshot again on every plane: duplicate, the same body on each.
  const restDuplicate = await restReport(CONN, first);
  expect([restDuplicate.status, restDuplicate.json]).toEqual([200, { schemaVersion: 'rh.usage-quota/1', outcome: 'duplicate' }]);
  expect(JSON.stringify(mcpBody(await mcpReport(CONN, first)))).toBe(restDuplicate.text);
  const cliDuplicate = await cliReport(CONN, first);
  expect([cliDuplicate.code, cliDuplicate.stderr]).toEqual([0, '']);
  expect(JSON.parse(cliDuplicate.stdout)).toEqual(restDuplicate.json);
  // An older observation: older, nothing changed.
  const older = mcpBody(await mcpReport(CONN, snapshot(providerAccountId, 120, 10)));
  expect(older.outcome).toBe('older');
  // A different snapshot for the same observedAt: REST answers 409 conflict; MCP returns it as an answer, not an
  // error; the CLI prints it and exits 5. Nothing changed on any plane.
  const clash = { ...first, windows: [{ id: 'five-hour', label: '5 hours', unit: 'percent', used: 99, limit: 100, durationMinutes: 300 }] };
  const restConflict = await restReport(CONN, clash);
  expect([restConflict.status, restConflict.json]).toEqual([409, { schemaVersion: 'rh.usage-quota/1', outcome: 'conflict' }]);
  const mcpConflict = await mcpReport(CONN, clash);
  expect(mcpConflict.isError).toBe(false);
  expect(JSON.stringify(mcpBody(mcpConflict))).toBe(restConflict.text);
  const mcpConcise = await paced(() => mcp(CONN, 'relayhall_usage_quota_report', clash), (a) => a.isError && a.text.includes('[RATE_LIMITED]'));
  expect([mcpConcise.isError, mcpConcise.text]).toEqual([false, expect.stringContaining('Usage quota report: conflict:')]);
  const cliConflict = await cliReport(CONN, clash);
  expect(cliConflict.code).toBe(5);
  expect(JSON.parse(cliConflict.stdout)).toEqual(restConflict.json);
  const after = ((await call(CONN, 'GET', '/telemetry/quotas')).json.accounts as any[]).filter((row) => row.providerAccountId === providerAccountId);
  expect(after).toEqual(stored);
  // Nothing in the arguments names a connector or an Account: an extra field is refused before anything is sent.
  const smuggled = await mcp(CONN, 'relayhall_usage_quota_report', { ...snapshot(providerAccountId, 5), connectorId: SIBLING.principalId });
  expect(smuggled.isError).toBe(true);
  expect(await storedRows(providerAccountId)).toEqual([{ account_id: OWNER.principalId, connector_id: CONN.principalId }]);
});

// ═════════════════════ (F) refusal parity ═════════════════════

test('UQ refusals (F): REST, MCP and the CLI refuse the same report the same way, and store nothing', async () => {
  const providerAccountId = `acct-f-${tag()}`;
  const cases: Array<[string, Caller, Record<string, unknown>]> = [
    ['no telemetry:write', NO_WRITE, snapshot(providerAccountId, 10)],
    ['an undeclared product', CONN, snapshot(providerAccountId, 10, 42, { sourceProduct: 'not-declared' })],
    ['an invalid snapshot (reported, no window)', CONN, snapshot(providerAccountId, 10, 42, { windows: [] })],
    ['a chain with no Connector (the Account\'s own bearer)', ACCOUNT_BEARER, snapshot(providerAccountId, 10)],
  ];
  for (const [label, who, body] of cases) {
    const rest = await restReport(who, body);
    expect([label, rest.status]).toEqual([label, expect.any(Number)]);
    expect([label, rest.status >= 400]).toEqual([label, true]);
    expect([label, typeof rest.json?.code]).toEqual([label, 'string']);
    const viaMcp = await mcpReport(who, body);
    expect([label, viaMcp.isError]).toEqual([label, true]);
    expect([label, viaMcp.text]).toEqual([label, expect.stringContaining(`(HTTP ${rest.status}) [${rest.json.code}]`)]);
    const viaCli = await cliReport(who, body);
    expect([label, viaCli.code]).toEqual([label, rest.status === 400 ? 6 : 3]);
    expect([label, JSON.parse(viaCli.stdout)]).toEqual([label, rest.json]);
  }
  // The named codes, so the loop above cannot pass on four copies of one refusal.
  expect((await restReport(CONN, cases[1][2])).json.code).toBe('TELEMETRY_PRODUCT_NOT_DECLARED');
  expect((await restReport(CONN, cases[2][2])).json.code).toBe('INVALID_QUOTA_SNAPSHOT');
  expect((await restReport(ACCOUNT_BEARER, cases[3][2])).json.code).toBe('TELEMETRY_PRINCIPAL_NO_CONNECTOR');
  // The dashboard does not report (machines report): the login session is refused like the Account's bearer.
  const session = await restReport(OWNER, cases[3][2]);
  expect([session.status, session.json?.code]).toEqual([403, 'TELEMETRY_PRINCIPAL_NO_CONNECTOR']);
  // Nothing was stored for this provider account by any refused report.
  expect(await storedRows(providerAccountId)).toEqual([]);
});

// ═════════════════════ (P) the four planes ═════════════════════

test('UQ planes (P, E537): the dashboard, REST, the CLI and MCP list the same quotas to the same Account; a stranger\'s never; the same refusal without services:read', async () => {
  const mine = `acct-p-${tag()}`;
  const theirs = `acct-x-${tag()}`;
  expect((await restReport(CONN, snapshot(mine, 20))).json.outcome).toBe('accepted');
  expect(mcpBody(await mcpReport(SIBLING, snapshot(mine, 15, 7))).outcome).toBe('accepted');
  expect((await restReport(STRANGER_CONN, snapshot(theirs, 10))).json.outcome).toBe('accepted');

  const dashboard = await call(OWNER, 'GET', '/telemetry/quotas');
  const restAccount = await call(ACCOUNT_BEARER, 'GET', '/telemetry/quotas');
  const restConnector = await call(CONN, 'GET', '/telemetry/quotas');
  const cliConnector = await cli(CONN.token!, ['quotas', 'list', '--json']);
  expect([cliConnector.code, cliConnector.stderr]).toEqual([0, '']);
  const mcpConnector = mcpBody(await mcp(CONN, 'relayhall_usage_quota_list', { response_format: 'detailed' }));
  expect([dashboard.status, restAccount.status, restConnector.status]).toEqual([200, 200, 200]);
  // The same answer on every plane, field for field (stale is computed at read time, within seconds here).
  for (const [plane, body] of [['REST Account bearer', restAccount.json], ['REST Connector bearer', restConnector.json],
    ['CLI', JSON.parse(cliConnector.stdout)], ['MCP', mcpConnector]] as const) {
    expect([plane, body]).toEqual([plane, dashboard.json]);
  }
  // MCP's detailed answer IS the REST body, byte for byte.
  expect(JSON.stringify(mcpConnector)).toBe(restConnector.text);
  // Both of the Account's Connectors' snapshots, and only this Account's.
  const rows = (dashboard.json.accounts as any[]).filter((row) => row.providerAccountId === mine);
  expect(rows.map((row) => row.connectorId).sort()).toEqual([CONN.principalId, SIBLING.principalId].sort());
  for (const text of [dashboard.text, restAccount.text, restConnector.text, cliConnector.stdout, JSON.stringify(mcpConnector)]) {
    expect(text).not.toContain(theirs);
    expect(text).not.toContain(STRANGER_CONN.principalId);
  }
  // The stranger sees its own and none of the Account's, on its session, its bearer and MCP.
  const strangerSession = await call(STRANGER, 'GET', '/telemetry/quotas');
  const strangerMcp = mcpBody(await mcp(STRANGER_CONN, 'relayhall_usage_quota_list', { response_format: 'detailed' }));
  for (const body of [strangerSession.json, strangerMcp]) {
    expect((body.accounts as any[]).map((row) => row.providerAccountId)).toContain(theirs);
    expect(JSON.stringify(body)).not.toContain(mine);
  }
  // Concise MCP output fences the reported text.
  const concise = await mcp(CONN, 'relayhall_usage_quota_list', {});
  expect(concise.isError).toBe(false);
  expect(concise.text).toContain(mine);
  expect(concise.text).toMatch(/untrusted/i);
  // Without services:read: the same refusal on REST, MCP and the CLI.
  const restRefused = await call(NO_READ, 'GET', '/telemetry/quotas');
  expect(restRefused.status).toBe(403);
  const mcpRefused = await mcp(NO_READ, 'relayhall_usage_quota_list', {});
  expect(mcpRefused.isError).toBe(true);
  expect(mcpRefused.text).toContain(`(HTTP 403)${restRefused.json?.code ? ` [${restRefused.json.code}]` : ''}`);
  const cliRefused = await cli(NO_READ.token!, ['quotas', 'list', '--json']);
  expect(cliRefused.code).toBe(3);
  expect(JSON.parse(cliRefused.stdout)).toEqual(restRefused.json);
});

// ═════════════════════ (S) one real-process stdio report ═════════════════════

test('UQ stdio (S): the real stdio MCP entry reports one usage quota, read back over REST', async () => {
  const providerAccountId = `acct-s-${tag()}`;
  await pause(1100); // the per-connector rate window, so the child's one report is not refused RATE_LIMITED
  const child = spawn(process.execPath, [TSX_CLI, 'src/mcp/stdio.ts'], {
    cwd: BACKEND_DIR, env: { ...process.env, RELAYHALL_TOKEN: CONN.token! }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (data: string) => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
  const send = (message: unknown): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };
  const frame = async (id: number): Promise<any> => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        try { const parsedFrame = JSON.parse(line); if (parsedFrame.id === id) return parsedFrame; } catch { /* a partial line */ }
      }
      if (Date.now() > deadline) throw new Error(`no frame ${id} from the stdio entry; stderr:\n${stderr}`);
      await pause(50);
    }
  };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'usage-quota-planes', version: '0.0.0' } } });
    expect((await frame(1)).result).toBeDefined();
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'relayhall_usage_quota_report', arguments: { ...snapshot(providerAccountId, 5), response_format: 'detailed' } } });
    const answer = await frame(2);
    expect([answer.result?.isError ?? false, String(answer.result?.content?.[0]?.text ?? '')])
      .toEqual([false, expect.stringContaining('"outcome":"accepted"')]);
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
  }
  const readBack = await call(CONN, 'GET', '/telemetry/quotas');
  const rows = (readBack.json.accounts as any[]).filter((row) => row.providerAccountId === providerAccountId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ connectorId: CONN.principalId, sourceProduct: PRODUCT, status: 'reported' });
  // The stored row carries the caller's own Connector and its Account: nothing else was written.
  expect(await storedRows(providerAccountId)).toEqual([{ account_id: OWNER.principalId, connector_id: CONN.principalId }]);
});
