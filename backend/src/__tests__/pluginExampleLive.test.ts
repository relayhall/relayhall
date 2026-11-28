/**
 * Card bedf50cc slice 4 (epic F3): the reference example plugin proves the
 * plugin host contract v1 as written, live, with a negative control for each
 * clause. It loads the SHIPPED docs/example-plugin/plugin.json through the
 * real PluginLoader, runs the SHIPPED docs/example-plugin/server.js as a child
 * process, and drives it through the PRODUCTION routers (the protected
 * registry and host routes, the host proxy and the backend effective-settings
 * read, mounted as server.ts mounts them) over a REAL PostgreSQL.
 *
 * A recorder sits between the core and the plugin and keeps every request the
 * plugin receives, byte for byte: the outside anchor for what reached it.
 *
 *   (L) the example loads under rh.plugin/1 and refuses every path but
 *       /health without the core's assertion;
 *   (N) no board credential reaches the plugin, and the assertion it sees is
 *       the core's, never the client's;
 *   (A) another Account's request is refused: data is scoped by the
 *       assertion's Account, never by a body; a Connector acts for its Account;
 *   (P) another plugin's request is refused: its assertion, its audience and
 *       its key; two installations cannot share a key;
 *   (V) the deployment view default never writes, at the core or the plugin;
 *   (R) a revoked credential, a withdrawn write scope and a withdrawn Account
 *       grant are refused on the next request;
 *   (D) a disabled plugin (by an administrator, or enabled: false in the file)
 *       is refused everywhere;
 *   (S) the plugin backend reads each Account's own effective settings with
 *       the assertion alone;
 *   (X) removing the plugin keeps its data, in the core and in the plugin;
 *   (Q) the planes: the example adds no MCP tool and no core route.
 *
 * Installation hardening of the plugin container (network, filesystem,
 * privileges) is installer guidance in docs/example-plugin/README.md; the core
 * does not run plugin containers and this suite claims nothing about it.
 *
 * DESTRUCTIVE: writes principals, credentials, sessions, step-up tokens and
 * plugin rows. It refuses any deployment database and any non-local host, and
 * FAILS (never skips) without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the example plugin is proven on stored rows, so this suite never '
    + 'skips. Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The example plugin suite refuses a non-disposable database target');
}

const KEY = `example-plugin-suite-key-${crypto.randomBytes(24).toString('hex')}`;
const OTHER_KEY = `other-plugin-suite-key-${crypto.randomBytes(24).toString('hex')}`;
Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  DOCKER_HOST_ALIAS: '127.0.0.1',
  EXAMPLE_PLUGIN_ASSERTION_KEY: KEY,
  EXAMPLE_SUITE_OTHER_PLUGIN_KEY: OTHER_KEY,
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `example-plugin-suite-${crypto.randomBytes(16).toString('hex')}`;

const express = require('express');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { stepUpService } = require('../services/StepUpService');
const { principalService } = require('../services/PrincipalService');
const { PluginLoader } = require('../services/PluginLoader');
const { setPluginLoader } = require('../routes/plugins');
const { setPluginHostLoader, PLUGIN_EFFECTIVE_SETTINGS_ROUTE_PATH, pluginEffectiveSettingsHandler } = require('../routes/pluginHost');
const { createPluginProxy } = require('../middleware/pluginProxy');
const { MCP_TOOLS } = require('../mcp/registry');

jest.setTimeout(180_000);

const EXAMPLE_DIR = path.join(__dirname, '..', '..', '..', 'docs', 'example-plugin');
const NAME = 'example-plugin';
const OTHER = 'other-plugin';
const KEY_ENV = 'EXAMPLE_PLUGIN_ASSERTION_KEY';
const OTHER_KEY_ENV = 'EXAMPLE_SUITE_OTHER_PLUGIN_KEY';
const NOT_FOUND = '{"code":"PLUGIN_NOT_FOUND"}';

interface Caller { label: string; principalId: string; headers: Record<string, string>; secret: string }
interface Answer { status: number; json: any; text: string }
interface Received { method: string; url: string; raw: string; headers: http.IncomingHttpHeaders; body: string }

let server: http.Server;
let recorder: http.Server;
let otherUpstream: http.Server;
let origin: string;
let recorderPort: number;
let otherPort: number;
let pluginPort = 0;
let plugin: ChildProcess | null = null;
let loader: any;
let proxy: any;
let directory: string;
let dataDir: string;
let loadLines: string[] = [];
const received: Received[] = [];
let otherReceived: Received[] = [];

const tag = (): string => crypto.randomBytes(5).toString('hex');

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

/** A request straight to the plugin process, bypassing the core (what a neighbour on its network could send). */
async function direct(method: string, routePath: string, headers: Record<string, string> = {}, body?: unknown): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${pluginPort}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`ex-${label}-${tag()}`, `EX ${label}`, role]);
  return String(result.rows[0].id);
}
async function person(label: string, role = 'editor'): Promise<Caller> {
  const principalId = await makeAccount(role, label);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` }, secret: String(minted.token) };
}
async function connectorOf(accountId: string, scopes: string[]): Promise<Caller & { credentialId: string; accountId: string }> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'example plugin drill connector', $3::jsonb) RETURNING id`,
    [`ex-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `ex-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId: id, headers: { Authorization: `Bearer ${issued.fullKey}` }, secret: String(issued.fullKey),
    credentialId: String(issued.credentialId), accountId };
}

/** One proxied request; answers the status, the body and what the plugin received for it (if anything). */
async function proxied(who: Caller, method: string, sub: string, body?: unknown, extra: Record<string, string> = {}, name = NAME):
  Promise<Answer & { seen?: Received }> {
  const log = name === NAME ? received : otherReceived;
  const before = log.length;
  const answer = await call(who, method, `/plugins/${name}${sub}`, body, extra);
  const seen = log.slice(before).find((entry) => entry.url !== '/health');
  return { ...answer, seen };
}
const assertionOf = (seen: Received | undefined): string => String(seen?.headers['x-relayhall-assertion'] ?? '');
const effective = (name: string, assertion: string) =>
  call({ label: 'plugin-backend', principalId: '', headers: {}, secret: '' }, 'GET', `/plugin-host/${name}/settings/effective`, undefined,
    { 'X-RelayHall-Assertion': assertion });
const registryEntry = async (who: Caller, name = NAME): Promise<any> =>
  ((await call(who, 'GET', '/plugins')).json?.plugins ?? []).find((entry: any) => entry.name === name);
const storeFile = (): any => {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'notes.json'), 'utf8')); } catch { return { accounts: {} }; }
};
const forPluginRequests = () => received.filter((entry) => entry.url !== '/health').length;

/** A token signed like the core's, with any key, audience, Account and jti the test chooses. */
function mint(key: string, claims: { sub: string; actor: string; capability: string; aud?: string; jti?: string }): string {
  return jwt.sign({ actor: claims.actor, capability: claims.capability }, key, {
    algorithm: 'HS256', issuer: 'relayhall', audience: claims.aud ?? NAME, subject: claims.sub, expiresIn: 60,
    jwtid: claims.jti ?? crypto.randomBytes(18).toString('base64url'),
  });
}

async function startPlugin(): Promise<void> {
  const child = spawn(process.execPath, [path.join(EXAMPLE_DIR, 'server.js')], {
    env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, [KEY_ENV]: KEY, RELAYHALL_CORE_URL: origin },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  plugin = child;
  pluginPort = await new Promise<number>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('the example plugin did not start within 15 s')), 15_000);
    child.stdout!.on('data', (chunk) => {
      output += String(chunk);
      const match = /listening on port (\d+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`the example plugin exited early (${code})`)); });
  });
}
async function stopPlugin(): Promise<void> {
  const child = plugin;
  plugin = null;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill('SIGTERM'); });
}

function recordingServer(log: () => Received[], forward: () => number | null): http.Server {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const raw = req.rawHeaders.join('\n');
      log().push({ method: String(req.method), url: String(req.url), raw, headers: req.headers, body: body.toString('utf8') });
      const port = forward();
      if (port === null) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"status":"ok"}'); return; }
      const upstream = http.request({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode || 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on('error', () => { res.writeHead(502); res.end(); });
      upstream.end(body);
    });
  });
}

function exampleEntry(access: Record<string, unknown>, extra: Record<string, unknown> = {}): any {
  return { name: NAME, source: EXAMPLE_DIR, enabled: true, access: { assertion_key_env: KEY_ENV, ...access },
    // The deployment override the installation file already supports: the
    // test reaches the plugin through the recorder on the loopback.
    config_override: { docker: { network_mode: 'host' }, api: { internal_port: recorderPort } }, ...extra };
}
function otherEntry(keyEnv = OTHER_KEY_ENV): any {
  return { name: OTHER, source: path.join(directory, OTHER), enabled: true, access: { default: ['view'], assertion_key_env: keyEnv },
    config_override: { docker: { network_mode: 'host' }, api: { internal_port: otherPort } } };
}
let ALICE: Caller; let BOB: Caller; let CAROL: Caller; let ADMIN: Caller;
let ALICE_CONNECTOR: Caller & { credentialId: string; accountId: string };
const standardAccess = () => ({ default: ['view'], accounts: { [ALICE.principalId]: ['view', 'generate'], [BOB.principalId]: ['view', 'generate'] } });

/** A loader over a fresh installation file; the proxy and the routers follow it (a backend restart). */
async function install(plugins: any[], file = 'relayhall.plugins.json'): Promise<any> {
  loader?.stop();
  const target = path.join(directory, file);
  fs.writeFileSync(target, JSON.stringify({ plugins }));
  const next = new PluginLoader(target, 3_600_000);
  const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
  const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await next.initialize();
    loadLines = [...logged.mock.calls, ...warned.mock.calls].map((args) => args.map(String).join(' '));
  } finally { logged.mockRestore(); warned.mockRestore(); quiet.mockRestore(); }
  loader = next;
  setPluginLoader(loader); setPluginHostLoader(loader);
  proxy = createPluginProxy(loader);
  return loader;
}

async function resetRows(): Promise<void> {
  for (const name of [NAME, OTHER]) {
    await pool.query('DELETE FROM plugin_policies WHERE plugin_name = $1', [name]);
    await pool.query('DELETE FROM plugin_settings WHERE plugin_name = $1', [name]);
    await pool.query('DELETE FROM plugin_account_choices WHERE plugin_name = $1', [name]);
  }
}
async function storedRows(): Promise<string> {
  const rows = await pool.query(
    `SELECT 'p' AS t, plugin_name, availability::text AS a, NULL::uuid AS account, NULL::jsonb AS v FROM plugin_policies WHERE plugin_name = $1
     UNION ALL SELECT 's', plugin_name, layer, account_principal_id, settings_values FROM plugin_settings WHERE plugin_name = $1
     UNION ALL SELECT 'c', plugin_name, enabled::text, account_principal_id, NULL FROM plugin_account_choices WHERE plugin_name = $1
     ORDER BY 1, 3, 4`, [NAME]);
  return JSON.stringify(rows.rows);
}
async function adminPolicy(availability: string): Promise<Answer> {
  const row = (await pool.query('SELECT version FROM plugin_policies WHERE plugin_name = $1', [NAME])).rows[0];
  const stepUpToken = (await stepUpService.mint(ADMIN.principalId, 'plugin.admin', NAME, 'password')).token;
  return call(ADMIN, 'PUT', `/plugin-admin/${NAME}/policy`, { availability, stepUpToken }, { 'If-Match': String(row ? Number(row.version) : 0) });
}
async function ownGreeting(who: Caller, greeting: string): Promise<Answer> {
  const row = (await pool.query(`SELECT version FROM plugin_settings WHERE plugin_name = $1 AND layer = 'account' AND account_principal_id = $2`,
    [NAME, who.principalId])).rows[0];
  return call(who, 'PUT', `/plugin-host/${NAME}/settings/account`, { values: { greeting } }, { 'If-Match': String(row ? Number(row.version) : 0) });
}

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'example-plugin-suite-'));
  dataDir = path.join(directory, 'plugin-data');
  await resetRows();
  ALICE = await person('alice'); BOB = await person('bob'); CAROL = await person('carol');
  ADMIN = await person('admin', 'admin');
  ALICE_CONNECTOR = await connectorOf(ALICE.principalId, ['services:read', 'services:write']);

  // The second installation: the example's own manifest under another name, behind a plain recorder.
  const otherManifest = JSON.parse(fs.readFileSync(path.join(EXAMPLE_DIR, 'plugin.json'), 'utf8'));
  otherManifest.name = OTHER;
  otherManifest.api.base_path = `/plugins/${OTHER}`;
  otherManifest.ui.sidebar = [{ label: 'Other plugin', icon: 'box', path: `/${OTHER}` }];
  otherManifest.ui.routes = [{ path: `/${OTHER}`, proxy_to: '/ui' }];
  fs.mkdirSync(path.join(directory, OTHER), { recursive: true });
  fs.writeFileSync(path.join(directory, OTHER, 'plugin.json'), JSON.stringify(otherManifest));

  recorder = recordingServer(() => received, () => pluginPort);
  otherUpstream = recordingServer(() => otherReceived, () => null);
  for (const target of [recorder, otherUpstream]) await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  recorderPort = (recorder.address() as { port: number }).port;
  otherPort = (otherUpstream.address() as { port: number }).port;

  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use((req: any, res: any, next: any) => proxy(req, res, next));
  app.get(PLUGIN_EFFECTIVE_SETTINGS_ROUTE_PATH, pluginEffectiveSettingsHandler);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  await startPlugin();
  await install([exampleEntry(standardAccess()), otherEntry()]);
});

afterAll(async () => {
  loader?.stop();
  await stopPlugin();
  for (const target of [server, recorder, otherUpstream]) if (target) await new Promise<void>((resolve) => target.close(() => resolve()));
  await resetRows().catch(() => undefined);
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  await pool.end();
});

// ═════════════════════ (L) the example loads ═════════════════════

describe('(L) the example loads as a current-contract plugin', () => {
  it('L1 the shipped plugin.json loads under rh.plugin/1 with no refusal, healthy, and the registry lists it with its settings', async () => {
    const shipped = JSON.parse(fs.readFileSync(path.join(EXAMPLE_DIR, 'plugin.json'), 'utf8'));
    expect(shipped.schema_version).toBe('rh.plugin/1');
    expect(loadLines.filter((line) => line.includes('plugin load failed'))).toEqual([]);
    const loaded = loader.getPlugin(NAME);
    expect({ error: loaded.error, healthy: loaded.healthy, version: loaded.manifest.version }).toEqual({ error: undefined, healthy: true, version: shipped.version });
    const entry = await registryEntry(ALICE);
    expect({ schema: entry?.schema_version, api: entry?.api_base }).toEqual({ schema: 'rh.plugin/1', api: `/plugins/${NAME}` });
    const settings = await call(ALICE, 'GET', `/plugin-host/${NAME}/settings`);
    expect(settings.status).toBe(200);
    // deliver: backend keys never reach the browser.
    expect(Object.keys(settings.json?.values ?? {}).sort()).toEqual(['greeting']);
  });

  it('L2 the plugin answers /health without an assertion and refuses every other path without one', async () => {
    expect((await direct('GET', '/health')).json).toMatchObject({ status: 'ok', plugin: NAME });
    const refused = [];
    for (const [method, sub] of [['GET', '/'], ['GET', '/ui'], ['GET', '/notes'], ['POST', '/notes']]) {
      refused.push(`${method} ${sub} ${(await direct(method, sub, {}, method === 'POST' ? { text: 'x' } : undefined)).status}`);
    }
    expect(refused).toEqual(['GET / 401', 'GET /ui 401', 'GET /notes 401', 'POST /notes 401']);
  });
});

// ═════════════════════ (N) no board credential reaches the plugin ═════════════════════

describe('(N) no board credential reaches the plugin', () => {
  it('N1 a login session cookie and an rh_ bearer never reach the plugin; it sees only the core-signed assertion for the Account', async () => {
    const seen: string[] = [];
    for (const who of [ALICE, ALICE_CONNECTOR]) {
      const answer = await proxied(who, 'GET', '/notes');
      expect(answer.status).toBe(200);
      const raw = (answer.seen?.raw ?? '').toLowerCase();
      seen.push([
        who.label,
        raw.includes(who.secret.toLowerCase()) ? 'secret-present' : 'secret-absent',
        ...['cookie', 'authorization', 'x-api-key'].map((header) => (answer.seen?.headers[header] === undefined ? `${header}-absent` : `${header}-present`)),
        (jwt.verify(assertionOf(answer.seen), KEY, { issuer: 'relayhall', audience: NAME }) as any).sub === ALICE.principalId ? 'sub-account' : 'sub-other',
      ].join(' '));
    }
    expect(seen).toEqual([
      'alice secret-absent cookie-absent authorization-absent x-api-key-absent sub-account',
      'connector secret-absent cookie-absent authorization-absent x-api-key-absent sub-account',
    ]);
  });

  it("N2 a client-supplied X-RelayHall-Assertion is dropped: a validly signed one naming another Account never reaches the plugin", async () => {
    const forged = mint(KEY, { sub: CAROL.principalId, actor: CAROL.principalId, capability: 'generate' });
    const answer = await proxied(ALICE, 'GET', '/notes', undefined, { 'X-RelayHall-Assertion': forged });
    expect(answer.status).toBe(200);
    expect(answer.json?.account).toBe(ALICE.principalId);
    expect(answer.seen?.raw.includes(forged)).toBe(false);
    expect((jwt.decode(assertionOf(answer.seen)) as any)).toMatchObject({ sub: ALICE.principalId, capability: 'view' });
  });
});

// ═════════════════════ (A) another Account ═════════════════════

describe("(A) another Account's request is refused", () => {
  it("A1 one Account never reads another's notes, listed or by id; the plugin's store keeps each under its own Account", async () => {
    const written = await proxied(ALICE, 'POST', '/notes', { text: `alice note ${tag()}` });
    expect(written.status).toBe(201);
    const id = written.json.id;
    const bobList = await proxied(BOB, 'GET', '/notes');
    const bobOne = await proxied(BOB, 'GET', `/notes/${id}`);
    const aliceOne = await proxied(ALICE, 'GET', `/notes/${id}`);
    expect({ bobSees: bobList.json.notes.some((note: any) => note.id === id), bobOne: bobOne.status, aliceOne: aliceOne.status })
      .toEqual({ bobSees: false, bobOne: 404, aliceOne: 200 });
    const store = storeFile();
    expect({
      alice: (store.accounts[ALICE.principalId] ?? []).some((note: any) => note.id === id),
      bob: (store.accounts[BOB.principalId] ?? []).some((note: any) => note.id === id),
    }).toEqual({ alice: true, bob: false });
  });

  it('A2 an owner named in the request body is ignored: the note belongs to the Account of the assertion', async () => {
    const text = `bob note naming alice ${tag()}`;
    const written = await proxied(BOB, 'POST', '/notes',
      { text, sub: ALICE.principalId, account: ALICE.principalId, owner: ALICE.principalId });
    expect(written.status).toBe(201);
    const store = storeFile();
    expect({
      bob: (store.accounts[BOB.principalId] ?? []).some((note: any) => note.text === text),
      alice: (store.accounts[ALICE.principalId] ?? []).some((note: any) => note.text === text),
    }).toEqual({ bob: true, alice: false });
  });

  it("A3 a Connector acts for its Account: the note is the Account's and records the Connector as the actor", async () => {
    const written = await proxied(ALICE_CONNECTOR, 'POST', '/notes', { text: `connector note ${tag()}` });
    expect(written.status).toBe(201);
    expect(written.json.actor).toBe(ALICE_CONNECTOR.principalId);
    const store = storeFile();
    expect((store.accounts[ALICE.principalId] ?? []).some((note: any) => note.id === written.json.id)).toBe(true);
    expect(store.accounts[ALICE_CONNECTOR.principalId]).toBeUndefined();
  });

  it('A4 an assertion naming another Account that the core never issued is refused by the core settings read', async () => {
    const bob = await proxied(BOB, 'GET', '/notes');
    expect((await effective(NAME, assertionOf(bob.seen))).json?.account).toBe(BOB.principalId);
    // The plugin holds its key and can sign any sub; the core admits only a jti it issued for that Account.
    const named = mint(KEY, { sub: ALICE.principalId, actor: BOB.principalId, capability: 'view' });
    expect((await effective(NAME, named)).text).toBe(NOT_FOUND);
  });
});

// ═════════════════════ (P) another plugin ═════════════════════

describe("(P) another plugin's request is refused", () => {
  it("P1 an assertion the core signed for another plugin is refused by the example and by the example's settings read", async () => {
    const other = await proxied(ALICE, 'GET', '/notes', undefined, {}, OTHER);
    const otherAssertion = assertionOf(other.seen);
    expect((jwt.decode(otherAssertion) as any)?.aud).toBe(OTHER);
    const mine = assertionOf((await proxied(ALICE, 'GET', '/notes')).seen);
    expect({
      plugin: (await direct('GET', '/notes', { 'X-RelayHall-Assertion': otherAssertion })).status,
      exampleRead: (await effective(NAME, otherAssertion)).text,
      otherRead: (await effective(OTHER, mine)).text,
      controlRead: (await effective(NAME, mine)).status,
    }).toEqual({ plugin: 401, exampleRead: NOT_FOUND, otherRead: NOT_FOUND, controlRead: 200 });
  });

  it("P2 a token signed with the example's own key for another audience is refused by the example", async () => {
    const token = mint(KEY, { sub: ALICE.principalId, actor: ALICE.principalId, capability: 'view', aud: OTHER });
    const control = mint(KEY, { sub: ALICE.principalId, actor: ALICE.principalId, capability: 'view' });
    expect([(await direct('GET', '/notes', { 'X-RelayHall-Assertion': token })).status,
      (await direct('GET', '/notes', { 'X-RelayHall-Assertion': control })).status]).toEqual([401, 200]);
  });

  it("P3 a token for the example signed with another installation's key is refused by the example", async () => {
    const token = mint(OTHER_KEY, { sub: ALICE.principalId, actor: ALICE.principalId, capability: 'generate' });
    expect((await direct('POST', '/notes', { 'X-RelayHall-Assertion': token }, { text: 'forged' })).status).toBe(401);
    expect(JSON.stringify(storeFile())).not.toContain('"forged"');
  });

  it('P4 two installations naming one assertion key are both refused at load; the example alone loads', async () => {
    const shared = new PluginLoader(path.join(directory, 'shared.json'), 3_600_000);
    fs.writeFileSync(path.join(directory, 'shared.json'), JSON.stringify({ plugins: [exampleEntry(standardAccess()), otherEntry(KEY_ENV)] }));
    const quiet = [jest.spyOn(console, 'error').mockImplementation(() => {}), jest.spyOn(console, 'warn').mockImplementation(() => {}),
      jest.spyOn(console, 'log').mockImplementation(() => {})];
    try { await shared.initialize(); } finally { shared.stop(); quiet.forEach((spy) => spy.mockRestore()); }
    expect([!!shared.getPlugin(NAME)?.manifest, !!shared.getPlugin(OTHER)?.manifest]).toEqual([false, false]);
    expect(!!loader.getPlugin(NAME)?.manifest).toBe(true);
  });
});

// ═════════════════════ (V) the view default never writes ═════════════════════

describe('(V) the deployment view default never writes', () => {
  it('V1 an Account holding only the default reads but cannot write: the core refuses the write and the plugin never sees it', async () => {
    const read = await proxied(CAROL, 'GET', '/notes');
    expect({ status: read.status, capability: (jwt.decode(assertionOf(read.seen)) as any)?.capability }).toEqual({ status: 200, capability: 'view' });
    const before = forPluginRequests();
    const storeBefore = JSON.stringify(storeFile());
    const write = await proxied(CAROL, 'POST', '/notes', { text: 'carol tries' });
    expect({ status: write.status, text: write.text, reached: forPluginRequests() - before }).toEqual({ status: 404, text: NOT_FOUND, reached: 0 });
    expect(JSON.stringify(storeFile())).toBe(storeBefore);
    expect([(await registryEntry(CAROL))?.hostProxyAccess, (await registryEntry(ALICE))?.hostProxyAccess])
      .toEqual([{ writeCapable: false }, { writeCapable: true }]);
  });

  it("V2 a view assertion never writes at the plugin: replayed straight to the plugin's write path it is refused", async () => {
    const view = assertionOf((await proxied(CAROL, 'GET', '/notes')).seen);
    const storeBefore = JSON.stringify(storeFile());
    const answer = await direct('POST', '/notes', { 'X-RelayHall-Assertion': view }, { text: 'view write' });
    expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 403, code: 'CAPABILITY_REQUIRED' });
    expect(JSON.stringify(storeFile())).toBe(storeBefore);
  });
});

// ═════════════════════ (S) the backend settings read ═════════════════════

describe('(S) the plugin backend reads host settings with the assertion alone', () => {
  it("S1 each Account's own greeting reaches the plugin through the effective read; another Account keeps the default", async () => {
    expect((await ownGreeting(ALICE, 'Ahoy')).status).toBe(200);
    const alice = await proxied(ALICE, 'GET', '/notes');
    const bob = await proxied(BOB, 'GET', '/notes');
    expect([alice.json?.greeting, alice.json?.settingsSource, bob.json?.greeting, bob.json?.settingsSource])
      .toEqual(['Ahoy', 'host', 'Hello', 'host']);
  });
});

// ═════════════════════ (R) revoked grants ═════════════════════

describe('(R) a revoked grant is refused', () => {
  it('R1 a revoked credential is refused on its next request and the plugin is not reached', async () => {
    const connector = await connectorOf(BOB.principalId, ['services:read', 'services:write']);
    expect((await proxied(connector, 'GET', '/notes')).status).toBe(200);
    expect(await principalService.revokeCredentialById(connector.credentialId, 'example plugin drill')).toBe(true);
    principalService.invalidatePrincipals([connector.principalId]);
    const before = forPluginRequests();
    const answer = await proxied(connector, 'GET', '/notes');
    expect({ status: answer.status, reached: forPluginRequests() - before }).toEqual({ status: 401, reached: 0 });
  });

  it('R2 a write scope withdrawn from a credential is refused on its next write; its reads continue', async () => {
    const connector = await connectorOf(BOB.principalId, ['services:read', 'services:write']);
    expect((await proxied(connector, 'POST', '/notes', { text: `scoped ${tag()}` })).status).toBe(201);
    await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [connector.credentialId, JSON.stringify(['services:read'])]);
    principalService.invalidatePrincipals([connector.principalId, BOB.principalId]);
    const before = forPluginRequests();
    const write = await proxied(connector, 'POST', '/notes', { text: 'after the scope went' });
    expect({ status: write.status, code: write.json?.code, reached: forPluginRequests() - before })
      .toEqual({ status: 403, code: 'PLUGIN_SCOPE_REQUIRED', reached: 0 });
    expect((await proxied(connector, 'GET', '/notes')).status).toBe(200);
  });

  it("R3 an Account grant removed from the installation file is refused after the reload, and its earlier assertion no longer reads settings", async () => {
    const earlier = await proxied(BOB, 'POST', '/notes', { text: `before removal ${tag()}` });
    expect(earlier.status).toBe(201);
    const generate = assertionOf(earlier.seen);
    expect((jwt.decode(generate) as any)?.capability).toBe('generate');
    expect((await effective(NAME, generate)).status).toBe(200);
    await install([exampleEntry({ default: ['view'], accounts: { [ALICE.principalId]: ['view', 'generate'] } }), otherEntry()]);
    try {
      const before = forPluginRequests();
      const write = await proxied(BOB, 'POST', '/notes', { text: 'after removal' });
      expect({ status: write.status, text: write.text, reached: forPluginRequests() - before }).toEqual({ status: 404, text: NOT_FOUND, reached: 0 });
      expect((await effective(NAME, generate)).text).toBe(NOT_FOUND);
      // The control: his default view stays, and Alice keeps her grant.
      expect([(await proxied(BOB, 'GET', '/notes')).status, (await proxied(ALICE, 'POST', '/notes', { text: `alice still ${tag()}` })).status])
        .toEqual([200, 201]);
    } finally {
      await install([exampleEntry(standardAccess()), otherEntry()]);
    }
  });
});

// ═════════════════════ (D) a disabled plugin ═════════════════════

describe('(D) a disabled plugin is refused', () => {
  it("D1 an administrator's disabled state hides it from every site, the plugin is not reached, and restoring it restores the notes", async () => {
    const live = await proxied(ALICE, 'GET', '/notes');
    const assertion = assertionOf(live.seen);
    const count = live.json.notes.length;
    expect(count).toBeGreaterThan(0);
    expect((await adminPolicy('disabled')).status).toBe(200);
    try {
      const before = forPluginRequests();
      const seen = {
        listed: !!(await registryEntry(ALICE)),
        bridge: (await call(ALICE, 'GET', `/plugin-host/${NAME}/bridge`)).text,
        read: (await proxied(ALICE, 'GET', '/notes')).text,
        write: (await proxied(ALICE, 'POST', '/notes', { text: 'while disabled' })).text,
        settingsRead: (await effective(NAME, assertion)).text,
        reached: forPluginRequests() - before,
      };
      expect(seen).toEqual({ listed: false, bridge: NOT_FOUND, read: NOT_FOUND, write: NOT_FOUND, settingsRead: NOT_FOUND, reached: 0 });
    } finally {
      expect((await adminPolicy('default_on')).status).toBe(200);
    }
    expect((await proxied(ALICE, 'GET', '/notes')).json?.notes.length).toBe(count);
  });

  it('D2 an installation marked enabled: false serves no proxy route and no registry entry', async () => {
    await install([exampleEntry(standardAccess(), { enabled: false }), otherEntry()]);
    try {
      const before = forPluginRequests();
      const read = await proxied(ALICE, 'GET', '/notes');
      // The outside anchor: exactly what a name that was never installed answers.
      const never = await call(ALICE, 'GET', `/plugins/never-installed-${tag()}/notes`);
      expect({ read: [read.status, read.text], listed: !!(await registryEntry(ALICE)), reached: forPluginRequests() - before })
        .toEqual({ read: [never.status, never.text], listed: false, reached: 0 });
    } finally {
      await install([exampleEntry(standardAccess()), otherEntry()]);
    }
    expect((await proxied(ALICE, 'GET', '/notes')).status).toBe(200);
  });
});

// ═════════════════════ (X) removal keeps data ═════════════════════

describe('(X) removing the plugin keeps its data', () => {
  it("X1 removal withdraws every route and keeps the core's rows and the plugin's own data; re-adding it restores both", async () => {
    await pool.query(`INSERT INTO plugin_account_choices (plugin_name, account_principal_id, enabled) VALUES ($1, $2, true)
      ON CONFLICT ON CONSTRAINT plugin_account_choices_pkey DO NOTHING`, [NAME, ALICE.principalId]);
    const notes = (await proxied(ALICE, 'GET', '/notes')).json.notes.map((note: any) => note.id);
    expect(notes.length).toBeGreaterThan(0);
    const rows = await storedRows();
    expect(rows).toContain('"greeting":"Ahoy"');
    const file = JSON.stringify(storeFile());

    // The installation is removed from the file and its container goes away.
    await install([otherEntry()]);
    await stopPlugin();
    try {
      const read = await proxied(ALICE, 'GET', '/notes');
      const never = await call(ALICE, 'GET', `/plugins/never-installed-${tag()}/notes`);
      expect({
        read: [read.status, read.text, !!read.seen],
        listed: !!(await registryEntry(ALICE)),
        settings: (await call(ALICE, 'GET', `/plugin-host/${NAME}/settings`)).text,
      }).toEqual({ read: [never.status, never.text, false], listed: false, settings: NOT_FOUND });
      expect(await storedRows()).toBe(rows);
      expect(JSON.stringify(storeFile())).toBe(file);
    } finally {
      await startPlugin();
      await install([exampleEntry(standardAccess()), otherEntry()]);
    }
    const back = await proxied(ALICE, 'GET', '/notes');
    expect({ ids: back.json?.notes.map((note: any) => note.id), greeting: back.json?.greeting })
      .toEqual({ ids: notes, greeting: 'Ahoy' });
  });
});

// ═════════════════════ (Q) the planes ═════════════════════

describe('(Q) the planes', () => {
  it('Q1 the example adds no MCP tool: it is reached through the REST host proxy and the dashboard frame only', () => {
    const names: string[] = MCP_TOOLS.map((tool: any) => String(tool.name));
    expect(names.filter((name) => /example|plugin_(note|proxy)/.test(name))).toEqual([]);
  });
});
