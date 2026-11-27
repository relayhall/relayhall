/**
 * Universal change requests, train T3 slice S8 (design ratified by owner ruling
 * E325, sections 3, 4.1, 4.2, 5.1, 5.4, 5.5, 7.2, 7.4 and 11; plugin defaults
 * owner ruling E313): the plugin.capability target and the file-or-table read,
 * on a REAL PostgreSQL, the production routers, the real PluginLoader reading a
 * real installation file and a real plugin upstream over HTTP.
 *
 * The proof of design section 11: a non-view capability (`generate`) is granted
 * to an Account by a request, takes effect at the next proxy request with no
 * restart, and ends at its date. Every effect is read back from the row it wrote
 * and from what reached the upstream.
 *
 * DESTRUCTIVE: writes principals, approvals, step-up tokens, plugin access rows
 * and audit rows. It refuses any deployment database and any non-local host, and
 * FAILS, never skips, without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: plugin access is measured on stored rows, so this suite never skips. '
    + 'Load database/init.sql into a disposable database, run npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The plugin access suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  DOCKER_HOST_ALIAS: '127.0.0.1',
  RELAYHALL_APPROVAL_QUOTA_PENDING: '1000', RELAYHALL_APPROVAL_QUOTA_DAILY: '1000',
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
const { changeRevertService } = require('../services/ChangeRevertService');
const { PluginLoader } = require('../services/PluginLoader');
const { setPluginLoader } = require('../routes/plugins');
const { setPluginHostLoader, PLUGIN_EFFECTIVE_SETTINGS_ROUTE_PATH, pluginEffectiveSettingsHandler } = require('../routes/pluginHost');
const { createPluginProxy } = require('../middleware/pluginProxy');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { MCP_TOOLS } = require('../mcp/registry');
const pluginChangeTargets = require('../services/PluginChangeTargets');
const { pluginAccountCan, pluginAccountHasExplicitGrant } = require('../services/PluginHostContract');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(240_000);

const REASON = 'Plugin access drill: this Account needs the capability to finish its handover.';
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
const tag = (): string => crypto.randomBytes(5).toString('hex');
const parseJson = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : value);
const SYSTEM = { handle: 'system', principalId: null, authMethod: 'system' };
const soon = (): string => new Date(Date.now() + 4000).toISOString();
const waitPast = async (instant: string): Promise<void> => {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const row = await pool.query(`SELECT clock_timestamp() >= $1::timestamptz + interval '250 milliseconds' AS past`, [instant]);
    if (row.rows[0].past === true) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`the database clock never passed ${instant}`);
};

/** The default-view fixture: the file lists one Account for generate. */
const STUDIO = `studio-${tag()}`;
/** No view default: only the Accounts the file names see it. */
const GATED = `gated-${tag()}`;
/** A legacy (non-v1) entry: outside the capability vocabulary. */
const LEGACY = `claw-legacy-${tag()}`;
const NOT_FOUND = '{"code":"PLUGIN_NOT_FOUND"}';
const keyEnv = (name: string): string => `PLUGIN_ACCESS_TEST_KEY_${name.toUpperCase().replace(/-/g, '_')}`;

let server: http.Server;
let upstream: http.Server;
let origin: string;
let loader: any;
let directory: string;
let reached: Array<{ path: string; method: string; assertion: string | undefined }> = [];

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Bearer extends Caller { credentialId: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', Connection: 'close', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function makeAccount(role: string, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ucr-s8-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}
async function person(label: string, role = 'editor', id?: string): Promise<Caller> {
  const principalId = id ?? await makeAccount(role, label);
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}
async function connectorOf(accountId: string, scopes: string[]): Promise<Bearer> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'plugin access drill connector', $3::jsonb) RETURNING id`,
    [`ucr-s8-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `ucr-s8-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId: id, credentialId: String(issued.credentialId), headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

const refused = async (who: Caller, body: Record<string, unknown>): Promise<[number, string]> => {
  const answered = await call(who, 'POST', '/approvals/requests', { reason: REASON, targetType: 'plugin.capability', ...body });
  return [answered.status, answered.status === 202 ? 'FILED' : String(answered.json?.code)];
};
const fileOk = async (who: Caller, body: Record<string, unknown>): Promise<string> => {
  const answered = await call(who, 'POST', '/approvals/requests', { reason: REASON, targetType: 'plugin.capability', ...body });
  expect([answered.status, answered.status === 202 ? null : answered.json?.code]).toEqual([202, null]);
  return String(answered.json.approval.id);
};
async function decide(decider: Caller, id: string, decision: 'approve' | 'deny' = 'approve', body: Record<string, unknown> = {}): Promise<Answer & { tokenId: string }> {
  const stepUp = await stepUpService.mint(decider.principalId, 'approval.decide', id, 'password');
  const answered = await call(decider, 'POST', `/approvals/${id}/${decision}`, { stepUpToken: stepUp.token, ...body });
  return { ...answered, tokenId: stepUp.tokenId };
}

const approvalRow = async (id: string): Promise<any> => (await pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0];
const entries = async (plugin: string, account: string): Promise<any[]> => (await pool.query(
  'SELECT * FROM plugin_access_entries WHERE plugin_name = $1 AND account_id = $2 ORDER BY capability', [plugin, account])).rows;
const tokenConsumed = async (tokenId: string): Promise<boolean> => (await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [tokenId])).rows[0]?.consumed_at != null;
const auditOf = async (action: string, approvalId: string): Promise<any[]> => (await pool.query(
  `SELECT * FROM audit_events WHERE action = $1 AND metadata->>'approvalId' = $2 ORDER BY occurred_at, id`, [action, approvalId]))
  .rows.map((row: any) => ({ ...row, metadata: parseJson(row.metadata) }));

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: who.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return response.json();
}

const grantRow = (plugin: string, who: Caller, capability: string): Promise<unknown> => pool.query(
  `INSERT INTO plugin_access_entries (plugin_name, account_id, capability, added_by) VALUES ($1, $2, $3, 'system')`, [plugin, who.principalId, capability]);

/** One proxied call as `who`: the status, and whether the upstream was reached. */
async function proxied(who: Caller, plugin: string, method: string, sub: string): Promise<{ status: number; text: string; reachedUpstream: boolean; capability: string | null }> {
  reached = [];
  const answer = await call(who, method, `/plugins/${plugin}${sub}`);
  const assertion = reached[0]?.assertion;
  const capability = assertion ? String(JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString()).capability ?? '') : null;
  return { status: answer.status, text: answer.text, reachedUpstream: reached.length > 0, capability };
}
const generate = (who: Caller, plugin = STUDIO) => proxied(who, plugin, 'POST', '/run');
const auditReport = (who: Caller, plugin = STUDIO) => proxied(who, plugin, 'GET', '/audit-report');
const registryEntry = async (who: Caller, plugin = STUDIO): Promise<any> =>
  ((await call(who, 'GET', '/plugins')).json?.plugins ?? []).find((entry: any) => entry.name === plugin) ?? null;
const effective = (plugin: string, assertion: string | undefined) => call({ label: 'plugin-backend', principalId: '', headers: {} }, 'GET',
  `/plugin-host/${plugin}/settings/effective`, undefined, assertion === undefined ? {} : { 'X-RelayHall-Assertion': assertion });

function manifest(name: string, port: number, v1 = true): any {
  return {
    ...(v1 ? { schema_version: 'rh.plugin/1' } : {}), name, version: '1.0.0', description: `${name} fixture`,
    docker: { image: 'fixture:1', ports: {}, network_mode: 'host' },
    api: { base_path: '/plugins/' + name.replace(/^claw-/, ''), internal_port: port, health: '/health', allow: [
      { path: '/', methods: ['GET', 'HEAD'], capability: 'view' },
      { path: '/run', methods: ['POST'], match: 'exact', capability: 'generate' },
      // A read a capability guards, and the settings entry behind a capability.
      { path: '/audit-report', methods: ['GET'], match: 'exact', capability: 'audit' },
      { path: '/studio-settings', methods: ['GET', 'PUT'], match: 'exact', capability: 'configure' },
    ] },
    ui: { enabled: true, sidebar: [{ label: `${name} label`, icon: 'circle', path: '/plugins/' + name }],
      settings: v1 ? [{ id: 'studio-settings', label: 'Studio settings', scope: 'deployment', path: '/studio-settings', capability: 'configure' }] : undefined },
    ...(v1 ? { relayhall: { api_version: 1, trust: 'installed', capabilities: [] } } : {}),
  };
}

let ADMIN: Caller; let OPERATOR: Caller; let FILE_HOLDER: Caller; let VIEWER: Caller; let OUTSIDER: Caller;

beforeAll(async () => {
  ADMIN = await person('admin', 'admin');
  OPERATOR = await person('operator', 'operator');
  FILE_HOLDER = await person('file-holder');
  VIEWER = await person('viewer', 'viewer');
  OUTSIDER = await person('outsider');

  upstream = http.createServer((req, res) => {
    if (req.url === '/health') { res.end('ok'); return; }
    req.resume();
    req.on('end', () => {
      reached.push({ path: String(req.url), method: String(req.method), assertion: req.headers['x-relayhall-assertion'] as string | undefined });
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-access-'));
  const write = (name: string, body: any): string => {
    const source = path.join(directory, name);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify(body));
    return source;
  };
  const own = (name: string): string => {
    process.env[keyEnv(name)] = `plugin-access-test-only-key-${name}-0123456789abcdef`;
    return keyEnv(name);
  };
  const plugins = [
    { name: STUDIO, source: write(STUDIO, manifest(STUDIO, port)), enabled: true,
      access: { default: ['view'], accounts: { [FILE_HOLDER.principalId]: ['generate'] }, assertion_key_env: own(STUDIO) } },
    { name: GATED, source: write(GATED, manifest(GATED, port)), enabled: true,
      access: { accounts: { [FILE_HOLDER.principalId]: ['view'] }, assertion_key_env: own(GATED) } },
    { name: LEGACY, source: write(LEGACY, manifest(LEGACY, port, false)), enabled: true },
  ];
  fs.writeFileSync(path.join(directory, 'relayhall.plugins.json'), JSON.stringify({ plugins }));
  loader = new PluginLoader(path.join(directory, 'relayhall.plugins.json'), 3_600_000);
  const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
  const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try { await loader.initialize(); } finally { logged.mockRestore(); warned.mockRestore(); }
  setPluginLoader(loader); setPluginHostLoader(loader);

  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  app.use(createPluginProxy(loader));
  app.get(PLUGIN_EFFECTIVE_SETTINGS_ROUTE_PATH, pluginEffectiveSettingsHandler);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  loader?.stop();
  for (const target of [server, upstream]) if (target) await new Promise<void>((resolve) => target.close(() => resolve()));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  await pool.query(`DELETE FROM plugin_access_entries WHERE plugin_name = ANY($1::text[])`, [[STUDIO, GATED, LEGACY]]);
  await pool.end();
});

describe('the proof: generate granted to an Account by a request (design section 11, T3 S8)', () => {
  it('P1: refused before, filed, decided with one step-up, reaches the upstream at the next request, audited, and the row says who and why', async () => {
    const alice = await person('alice');
    // The file names nobody here: view by default (E313), generate refused and concealed.
    const before = await generate(alice);
    expect([before.status, before.text, before.reachedUpstream]).toEqual([404, NOT_FOUND, false]);
    expect((await proxied(alice, STUDIO, 'GET', '/item')).status).toBe(200);

    const until = inDays(7);
    const id = await fileOk(alice, { targetId: STUDIO, change: { capability: 'generate', expiresAt: until } });
    const filed = await approvalRow(id);
    expect([filed.kind, filed.status, filed.target_type, filed.target_id, String(filed.grantee_principal_id), filed.grantee_type])
      .toEqual(['change', 'pending', 'plugin.capability', `${STUDIO}:${alice.principalId}`, alice.principalId, 'principal']);
    // Filing changes no authority.
    expect((await generate(alice)).status).toBe(404);
    expect(await entries(STUDIO, alice.principalId)).toEqual([]);

    const decided = await decide(ADMIN, id);
    expect(decided.status).toBe(200);
    expect(await tokenConsumed(decided.tokenId)).toBe(true);
    const rows = await entries(STUDIO, alice.principalId);
    expect(rows.map((row) => [row.capability, String(row.approval_id), row.added_by, new Date(row.expires_at).toISOString()]))
      .toEqual([['generate', id, ADMIN.principalId, new Date(until).toISOString()]]);
    const after = await generate(alice);
    expect([after.status, after.reachedUpstream, after.capability]).toEqual([200, true, 'generate']);

    const audit = await auditOf('plugin.access.set', id);
    expect(audit.map((row) => [row.outcome, row.resource_type, row.resource_id, row.metadata.accountId, row.metadata.capability, row.metadata.kind, row.metadata.targetType]))
      .toEqual([['success', 'plugin', STUDIO, alice.principalId, 'generate', 'change', 'plugin.capability']]);
    const row = await approvalRow(id);
    expect([row.status, row.applied_at !== null, new Date(row.revert_at).toISOString(), row.decider_standing])
      .toEqual(['approved', true, new Date(until).toISOString(), 'root']);
  });

  it('P2: a denial writes nothing and the capability stays refused', async () => {
    const carol = await person('carol');
    const id = await fileOk(carol, { targetId: STUDIO, change: { capability: 'generate' } });
    expect((await decide(ADMIN, id, 'deny', { reason: 'Not needed for this handover at all.' })).status).toBe(200);
    expect(await entries(STUDIO, carol.principalId)).toEqual([]);
    expect((await generate(carol)).status).toBe(404);
  });
});

describe('file or table, both ways (design section 3, E313)', () => {
  it('U1: file-granted, table empty: the capability holds as it always did', async () => {
    expect(await entries(STUDIO, FILE_HOLDER.principalId)).toEqual([]);
    const answer = await generate(FILE_HOLDER);
    expect([answer.status, answer.capability]).toEqual([200, 'generate']);
  });

  it('U2a: file-denied, table-granted: a write rule opens', async () => {
    const who = await person('table-write');
    await grantRow(STUDIO, who, 'generate');
    expect((await generate(who)).status).toBe(200);
  });

  it('U2b: file-denied, table-granted: a read rule guarded by a capability opens', async () => {
    const who = await person('table-read');
    await grantRow(STUDIO, who, 'audit');
    expect((await auditReport(who)).status).toBe(200);
  });

  it('U2c: the row opens only the capability it names', async () => {
    const who = await person('table-one');
    await grantRow(STUDIO, who, 'generate');
    const other = await auditReport(who);
    expect([other.status, other.text]).toEqual([404, NOT_FOUND]);
  });

  it('U3a: another Account\'s row gives nothing', async () => {
    const who = await person('none');
    await grantRow(STUDIO, await person('neighbour'), 'generate');
    const answer = await generate(who);
    expect([answer.status, answer.text, answer.reachedUpstream]).toEqual([404, NOT_FOUND, false]);
  });

  it('U3b: a row on another plugin gives nothing', async () => {
    const who = await person('elsewhere');
    await grantRow(GATED, who, 'generate');
    const answer = await generate(who);
    expect([answer.status, answer.text, answer.reachedUpstream]).toEqual([404, NOT_FOUND, false]);
  });

  it('U4a: a row gives what the file would and nothing beyond it: the guarded rule opens, the plugin is not listed and its view rule stays closed', async () => {
    const who = await person('no-view');
    await grantRow(GATED, who, 'generate');
    expect((await generate(who, GATED)).status).toBe(200);
    expect((await proxied(who, GATED, 'GET', '/item')).status).toBe(404);
    expect(await registryEntry(who, GATED)).toBeNull();
  });

  it('U4b: availability is ANDed after the capability: a disabled plugin stays closed to a table row', async () => {
    const who = await person('disabled-plugin');
    await grantRow(GATED, who, 'generate');
    await pool.query(`INSERT INTO plugin_policies (plugin_name, availability) VALUES ($1, 'disabled') ON CONFLICT (plugin_name) DO UPDATE SET availability = 'disabled'`, [GATED]);
    try {
      const closed = await generate(who, GATED);
      expect([closed.status, closed.text]).toEqual([404, NOT_FOUND]);
    } finally {
      await pool.query('DELETE FROM plugin_policies WHERE plugin_name = $1', [GATED]);
    }
  });

  it('U4c: view is never taken from a row: the file or the default gives it (E313)', () => {
    const config = { name: GATED, access: { accounts: {} } } as any;
    expect([pluginAccountCan(config, 'someone', 'view', new Set(['view'])), pluginAccountHasExplicitGrant(config, 'someone', 'view', new Set(['view']))])
      .toEqual([false, false]);
    expect(pluginAccountHasExplicitGrant(config, null, 'generate', new Set(['generate']))).toBe(false);
  });

  it('U5a: a row shows the settings entry behind its capability in the registry', async () => {
    const who = await person('settings-listed');
    expect((await registryEntry(who)).settings).toEqual([]);
    await grantRow(STUDIO, who, 'configure');
    expect((await registryEntry(who)).settings.map((entry: any) => entry.id)).toEqual(['studio-settings']);
  });

  it('U5b: the registry states that entry writable for the row holder', async () => {
    const who = await person('settings-writable');
    await grantRow(STUDIO, who, 'configure');
    expect((await registryEntry(who)).settings.map((entry: any) => entry.readOnly)).toEqual([false]);
    // And it is: the row is what opens the write through the proxy.
    expect((await proxied(who, STUDIO, 'PUT', '/studio-settings')).status).toBe(200);
  });

  it('U5c: the registry describes the row holder as write-capable through the proxy', async () => {
    const who = await person('settings-capable');
    expect((await registryEntry(who)).hostProxyAccess.writeCapable).toBe(false);
    await grantRow(STUDIO, who, 'generate');
    expect((await registryEntry(who)).hostProxyAccess.writeCapable).toBe(true);
  });

  it('U6: the plugin backend\'s effective read honours a table capability, and refuses once the row is gone', async () => {
    const who = await person('effective');
    await grantRow(STUDIO, who, 'generate');
    reached = [];
    expect((await generate(who)).status).toBe(200);
    const assertion = reached[0].assertion;
    expect((await effective(STUDIO, assertion)).status).toBe(200);
    await pool.query('DELETE FROM plugin_access_entries WHERE plugin_name = $1 AND account_id = $2', [STUDIO, who.principalId]);
    const gone = await effective(STUDIO, assertion);
    expect([gone.status, gone.text]).toEqual([404, NOT_FOUND]);
  });

  it('U7: a Connector of the Account carries the Account\'s row, read and write scope still apply', async () => {
    const who = await person('connector-owner');
    await grantRow(STUDIO, who, 'generate');
    const writer = await connectorOf(who.principalId, ['services:read', 'services:write']);
    expect((await generate(writer)).status).toBe(200);
    const reader = await connectorOf(who.principalId, ['services:read']);
    const answer = await generate(reader);
    expect([answer.status, answer.reachedUpstream]).toEqual([403, false]);
  });
});

/** A Task its Account reads, so the filing may relate to it. */
async function taskReadBy(who: Caller): Promise<string> {
  const project = await call(ADMIN, 'POST', '/projects', { name: `ucr-s8-${tag()}` });
  expect(project.status).toBe(201);
  const created = await call(ADMIN, 'POST', '/tasks', { title: 'ucr-s8 task', description: 'plugin access drill', status: 'todo', project: String(project.json?.project?.id ?? project.json?.id) });
  expect(created.status).toBe(201);
  const task = String(created.json?.task?.id);
  await pool.query(`INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read')`, [who.principalId, task]);
  return task;
}

describe('how a row ends: expiry and revocation (design section 7.4)', () => {
  it('E1: an expired row stops at the next request, before any sweep, and the listed description follows', async () => {
    const who = await person('expired');
    const at = soon();
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate', expiresAt: at } });
    expect((await decide(ADMIN, id)).status).toBe(200);
    expect((await generate(who)).status).toBe(200);
    await waitPast(at);
    // The row is still stored; the read refuses it.
    expect((await entries(STUDIO, who.principalId)).length).toBe(1);
    const answer = await generate(who);
    expect([answer.status, answer.text]).toEqual([404, NOT_FOUND]);
  });

  it('E2: the date sweep removes the row, stamps the request once and audits the revert', async () => {
    const who = await person('swept');
    const at = soon();
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate', expiresAt: at } });
    expect((await decide(ADMIN, id)).status).toBe(200);
    await waitPast(at);
    await changeRevertService.sweepChangeReverts(SYSTEM);
    expect(await entries(STUDIO, who.principalId)).toEqual([]);
    const row = await approvalRow(id);
    expect([row.status, row.reverted_at !== null]).toEqual(['approved', true]);
    const audit = await auditOf('approval.revert', id);
    expect(audit.map((entry) => [entry.metadata.path, entry.metadata.removed, entry.metadata.outcome])).toEqual([['revert', true, 'removed']]);
    await changeRevertService.sweepChangeReverts(SYSTEM);
    expect((await auditOf('approval.revert', id)).length).toBe(1);
  });

  async function expiredThenRefiled(label: string): Promise<{ who: Caller; first: string; second: string }> {
    const who = await person(label);
    const at = soon();
    const first = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate', expiresAt: at } });
    expect((await decide(ADMIN, first)).status).toBe(200);
    await waitPast(at);
    // Expired but unswept: a fresh request is admitted, and approving it replaces the dead row.
    const second = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    expect((await decide(ADMIN, second)).status).toBe(200);
    return { who, first, second };
  }

  it('E3a: a fresh request replaces an expired row the sweep has not reached', async () => {
    const { who, second } = await expiredThenRefiled('replaced');
    expect((await entries(STUDIO, who.principalId)).map((row) => String(row.approval_id))).toEqual([second]);
    expect((await generate(who)).status).toBe(200);
  });

  it('E3b: the sweep removes only the row its decision wrote: the later row stands and the first request records why', async () => {
    const { who, first, second } = await expiredThenRefiled('resurrected');
    await changeRevertService.sweepChangeReverts(SYSTEM);
    expect((await entries(STUDIO, who.principalId)).map((row) => String(row.approval_id))).toEqual([second]);
    expect((await generate(who)).status).toBe(200);
    const audit = await auditOf('approval.revert', first);
    expect(audit.map((entry) => [entry.metadata.removed, entry.metadata.outcome])).toEqual([[false, 'changed-since']]);
  });

  it('E4: a row removed by any means bites on the next request, with no restart', async () => {
    const who = await person('revoked');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    expect((await decide(ADMIN, id)).status).toBe(200);
    expect((await generate(who)).status).toBe(200);
    await pool.query('DELETE FROM plugin_access_entries WHERE approval_id = $1', [id]);
    const answer = await generate(who);
    expect([answer.status, answer.reachedUpstream]).toEqual([404, false]);
  });

  it('E5: until-task: a row decided to end with its Task ends at the Task\'s terminal', async () => {
    const who = await person('task-bound');
    const task = await taskReadBy(who);
    const id = await fileOk(who, { targetId: STUDIO, relatedTaskId: task, lifetime: { choice: 'until-task' }, change: { capability: 'generate' } });
    expect((await decide(ADMIN, id)).status).toBe(200);
    expect((await generate(who)).status).toBe(200);
    const row = await approvalRow(id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM approvals WHERE id = $1 FOR UPDATE', [id]);
      await changeRevertService.reapTaskBoundChanges(client, [id], { reason: 'TASK_COMPLETED', where: { taskId: task } }, SYSTEM);
      await client.query('COMMIT');
    } finally { client.release(); }
    expect(String(row.related_task_id)).toBe(task);
    expect(await entries(STUDIO, who.principalId)).toEqual([]);
    expect((await generate(who)).status).toBe(404);
  });

  it('E6: a disabled Account loses a table row at once, as it loses a file entry', async () => {
    const who = await person('disabled');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    expect((await decide(ADMIN, id)).status).toBe(200);
    const writer = await connectorOf(who.principalId, ['services:read', 'services:write']);
    expect((await generate(writer)).status).toBe(200);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [who.principalId]);
    principalService.invalidatePrincipals([who.principalId, writer.principalId]);
    expect((await generate(writer)).reachedUpstream).toBe(false);
  });
});

describe('filing: the shape, the manifest and concealment (design sections 3, 4.1, 4.2)', () => {
  it('C1a: a plugin the file does not show the filer answers exactly as an absent one, and names nothing', async () => {
    const who = await person('concealed');
    const [hidden, absent] = await Promise.all([GATED, `absent-${tag()}`].map((name) => call(who, 'POST', '/approvals/requests',
      { reason: REASON, targetType: 'plugin.capability', targetId: name, change: { capability: 'generate' } })));
    expect([hidden.status, hidden.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
    expect(JSON.stringify(hidden.json)).toBe(JSON.stringify(absent.json));
    const previewHidden = await call(who, 'GET', `/approvals/requests/preview?targetType=plugin.capability&targetId=${GATED}`);
    expect([previewHidden.json.requestable, previewHidden.json.refused]).toEqual([[], [{ targetType: 'plugin.capability', code: 'TARGET_NOT_FOUND' }]]);
  });

  it('C1b: a legacy entry has no capability vocabulary: absent, even to an administrator', async () => {
    const answer = await call(ADMIN, 'POST', '/approvals/requests',
      { reason: REASON, targetType: 'plugin.capability', targetId: LEGACY, change: { capability: 'generate' } });
    expect([answer.status, answer.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
  });

  it('C1c: a plugin disabled for everyone reads as absent to an ordinary user, and stays filable by an administrator', async () => {
    const who = await person('policy-disabled');
    await pool.query(`INSERT INTO plugin_policies (plugin_name, availability) VALUES ($1, 'disabled') ON CONFLICT (plugin_name) DO UPDATE SET availability = 'disabled'`, [STUDIO]);
    try {
      expect(await refused(who, { targetId: STUDIO, change: { capability: 'generate' } })).toEqual([404, 'TARGET_NOT_FOUND']);
      await fileOk(ADMIN, { targetId: STUDIO, granteePrincipalId: who.principalId, change: { capability: 'generate' } });
    } finally {
      await pool.query('DELETE FROM plugin_policies WHERE plugin_name = $1', [STUDIO]);
    }
  });

  it('C2a: a filing names its capability', async () => {
    expect(await refused(await person('c2a'), { targetId: STUDIO, change: {} })).toEqual([422, 'CAPABILITY_REQUIRED']);
  });
  it('C2b: view is the E313 default and not requestable', async () => {
    expect(await refused(await person('c2b'), { targetId: STUDIO, change: { capability: 'view' } })).toEqual([422, 'TARGET_NOT_REQUESTABLE']);
  });
  it('C2c: the capability is validated against the loaded manifest', async () => {
    expect(await refused(await person('c2c'), { targetId: STUDIO, change: { capability: 'not-in-the-manifest' } })).toEqual([422, 'INVALID_ACCESS_REQUEST']);
  });
  it('C2d: a change carries capability and expiresAt only', async () => {
    expect(await refused(await person('c2d'), { targetId: STUDIO, change: { capability: 'generate', extra: true } })).toEqual([422, 'INVALID_ACCESS_REQUEST']);
  });
  it('C2e: the target names a plugin', async () => {
    const who = await person('c2e');
    expect(await refused(who, { change: { capability: 'generate' } })).toEqual([422, 'INVALID_ACCESS_REQUEST']);
    expect(await refused(who, { targetId: `${STUDIO}:not-an-account`, change: { capability: 'generate' } })).toEqual([422, 'INVALID_ACCESS_REQUEST']);
  });
  it('C2f: a request-made row always expires, within 90 days', async () => {
    const who = await person('c2f');
    expect(await refused(who, { targetId: STUDIO, change: { capability: 'generate', expiresAt: inDays(91) } })).toEqual([422, 'INVALID_LIFETIME']);
    expect(await refused(who, { targetId: STUDIO, lifetime: { choice: 'keep' }, change: { capability: 'generate' } })).toEqual([422, 'INVALID_LIFETIME']);
    expect((await pool.query('SELECT 1 FROM approvals WHERE requester_principal_id = $1', [who.principalId])).rows).toEqual([]);
  });

  it('C3a: what the file already gives is refused', async () => {
    expect(await refused(FILE_HOLDER, { targetId: STUDIO, change: { capability: 'generate' } })).toEqual([409, 'ALREADY_HELD']);
  });
  it('C3b: what a live row already gives is refused', async () => {
    const who = await person('held');
    await grantRow(STUDIO, who, 'generate');
    expect(await refused(who, { targetId: STUDIO, change: { capability: 'generate' } })).toEqual([409, 'ALREADY_HELD']);
  });

  it('C4a: an ordinary user asks for itself only; root and an administrator name any Account; a Connector is inert', async () => {
    const who = await person('ordinary');
    const other = await person('other');
    // Design section 4.1 row 4: plugin.capability for itself, whatever the ordinary role.
    await fileOk(VIEWER, { targetId: STUDIO, change: { capability: 'generate' } });
    expect(await refused(who, { targetId: STUDIO, granteePrincipalId: other.principalId, change: { capability: 'generate' } })).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);
    const id = await fileOk(ADMIN, { targetId: STUDIO, granteePrincipalId: other.principalId, change: { capability: 'audit' } });
    expect((await approvalRow(id)).target_id).toBe(`${STUDIO}:${other.principalId}`);
    const conn = await connectorOf(other.principalId, ['services:read']);
    expect(await refused(ADMIN, { targetId: STUDIO, granteePrincipalId: conn.principalId, change: { capability: 'audit' } })).toEqual([422, 'GRANTEE_INERT']);
  });
  it('C4b: a plugin capability is never a Group\'s', async () => {
    const group = String(await insertGroupRow(pool, { name: `ucr-s8-group-${tag()}` }));
    expect(await refused(ADMIN, { targetId: STUDIO, granteePrincipalId: group, granteeType: 'group', change: { capability: 'audit' } })).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);
  });
  it('C4c: the Account in a pair target is the grantee: it cannot name another', async () => {
    const who = await person('pair');
    const other = await person('pair-other');
    expect(await refused(who, { targetId: `${STUDIO}:${other.principalId}`, change: { capability: 'generate' } })).toEqual([422, 'GRANTEE_NOT_ADMISSIBLE']);
    const id = await fileOk(who, { targetId: `${STUDIO}:${who.principalId}`, change: { capability: 'generate' } });
    expect((await approvalRow(id)).target_id).toBe(`${STUDIO}:${who.principalId}`);
  });

  it('C5: a repeated filing converges on the filer\'s own pending request', async () => {
    const who = await person('repeat');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    const again = await call(who, 'POST', '/approvals/requests', { reason: REASON, targetType: 'plugin.capability', targetId: STUDIO, change: { capability: 'generate' } });
    expect([again.status, again.json.code, again.json.approvalId ?? again.json.details?.approvalId ?? again.json.refusal?.approvalId]).toEqual([409, 'CHANGE_PENDING', id]);
    // Another capability on the same plugin is its own request.
    await fileOk(who, { targetId: STUDIO, change: { capability: 'audit' } });
  });

  it('C6: the preview names the plugin\'s capabilities to one who may read it, its deciders and its lifetimes, and writes nothing', async () => {
    const who = await person('preview');
    const count = async (): Promise<number> => Number((await pool.query('SELECT count(*) AS n FROM approvals')).rows[0].n);
    const before = await count();
    const own = await call(who, 'GET', `/approvals/requests/preview?targetType=plugin.capability&targetId=${STUDIO}`);
    expect(own.status).toBe(200);
    expect(own.json.refused).toEqual([]);
    const entry = own.json.requestable[0];
    expect([entry.targetType, entry.grantees, entry.fields, entry.bound.capabilities, entry.lifetimes.options, entry.deciders.map((d: any) => d.standing)])
      .toEqual(['plugin.capability', 'self', ['capability', 'expiresAt'], ['audit', 'configure', 'generate'], ['until-date', 'until-task'], ['root', 'administrator']]);
    const admin = await call(ADMIN, 'GET', `/approvals/requests/preview?targetType=plugin.capability&targetId=${GATED}`);
    expect(admin.json.requestable[0].grantees).toBe('any');
    expect(await count()).toBe(before);
  });
});

describe('who decides (design sections 5.1, 5.4, 5.5)', () => {
  it('D1: root or an administrator session decides; an ordinary user and a bearer do not', async () => {
    const who = await person('asked');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    const stranger = await decide(OUTSIDER, id);
    expect([stranger.status, stranger.json?.code]).toEqual([404, 'APPROVAL_NOT_FOUND']);
    expect(await tokenConsumed(stranger.tokenId)).toBe(false);
    const bearer = await connectorOf(ADMIN.principalId, ['services:read', 'services:write']);
    const refusedBearer = await decide(bearer, id);
    expect(refusedBearer.status).toBe(403);
    const byOperator = await decide(OPERATOR, id);
    expect(byOperator.status).toBe(200);
    expect((await approvalRow(id)).decider_standing).toBe('administrator');
    expect((await generate(who)).status).toBe(200);
  });

  it('D2: section 5.5: the grantee does not decide its own capability, and a stranger does not see the request of another', async () => {
    const who = await person('self');
    const own = await fileOk(who, { targetId: STUDIO, change: { capability: 'audit' } });
    const answer = await decide(who, own);
    expect(answer.status).toBe(403);
    expect(await entries(STUDIO, who.principalId)).toEqual([]);
    // An administrator who is the grantee, on a stored session: the shipped section 5.5 exception, recorded as a self-approval.
    const target = await person('grantee-operator', 'operator');
    const filed = await fileOk(ADMIN, { targetId: STUDIO, granteePrincipalId: target.principalId, change: { capability: 'audit' } });
    const named = await decide(OUTSIDER, filed);
    expect(named.status).toBe(404);
    const self = await decide(target, filed);
    expect(self.status).toBe(200);
    const events = (await pool.query(`SELECT metadata FROM approval_events WHERE approval_id = $1 AND action = 'approval.approved'`, [filed])).rows;
    expect(parseJson(events[0].metadata)).toMatchObject({ selfApproved: true, selfCases: ['b', 'd'] });
  });

  it('D3: a decider narrows the date only: later, or any other field, is refused; the narrowed date is what the row and the revert carry', async () => {
    const who = await person('narrowed');
    const asked = inDays(30);
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate', expiresAt: asked } });
    const later = await decide(ADMIN, id, 'approve', { editedChange: { expiresAt: inDays(60) } });
    expect([later.status, later.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
    const other = await decide(ADMIN, id, 'approve', { editedChange: { capability: 'audit' } });
    expect([other.status, other.json?.code]).toEqual([422, 'EDIT_ONLY_NARROWS']);
    expect(await entries(STUDIO, who.principalId)).toEqual([]);
    const shorter = inDays(3);
    expect((await decide(ADMIN, id, 'approve', { editedChange: { expiresAt: shorter } })).status).toBe(200);
    const rows = await entries(STUDIO, who.principalId);
    expect(new Date(rows[0].expires_at).toISOString()).toBe(new Date(shorter).toISOString());
    expect(new Date((await approvalRow(id)).revert_at).toISOString()).toBe(new Date(shorter).toISOString());
  });

  it('D4: section 6: what changed between filing and decide lapses the request and applies nothing', async () => {
    const who = await person('stale');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    await grantRow(STUDIO, who, 'generate');
    const answer = await decide(ADMIN, id);
    expect([answer.status, answer.json?.code]).toEqual([409, 'EDIT_STALE']);
    const row = await approvalRow(id);
    expect([row.status, row.lapse_reason]).toEqual(['lapsed', 'TARGET_CHANGED']);
    expect((await entries(STUDIO, who.principalId)).map((entry) => entry.approval_id)).toEqual([null]);
  });

  it('D5: section 6: a capability the plugin no longer declares lapses the request at decide', async () => {
    const who = await person('manifest-moved');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'audit' } });
    const plugin = loader.getPlugin(STUDIO);
    const saved = plugin.manifest.api.allow;
    plugin.manifest.api.allow = saved.filter((rule: any) => rule.capability !== 'audit');
    try {
      const answer = await decide(ADMIN, id);
      expect([answer.status, answer.json?.code]).toEqual([409, 'EDIT_STALE']);
    } finally { plugin.manifest.api.allow = saved; }
    expect(await entries(STUDIO, who.principalId)).toEqual([]);
  });

  it('D6: section 6: the decider\'s view names the edge the row adds', async () => {
    const who = await person('diffed');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    const item = (await call(ADMIN, 'GET', '/approvals?view=hub&status=all')).json.approvals.find((entry: any) => String(entry.id) === id);
    expect(item).toBeTruthy();
    const edges = JSON.stringify(item);
    expect(edges).toContain(`plugin:${STUDIO}`);
    expect(edges).toContain('plugin-access');
  });

  it('D7: section 6: a plugin no longer installed lapses the request at decide', async () => {
    const who = await person('uninstalled');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'audit' } });
    const spy = jest.spyOn(loader, 'getPlugin').mockImplementation((() => undefined) as never);
    try {
      const answer = await decide(ADMIN, id);
      expect([answer.status, answer.json?.code]).toEqual([409, 'EDIT_STALE']);
    } finally { spy.mockRestore(); }
    expect(await entries(STUDIO, who.principalId)).toEqual([]);
  });

  it('D8: a row that lands between the stale check and the insert refuses by name and leaves the row as it was', async () => {
    const who = await person('raced');
    const id = await fileOk(who, { targetId: STUDIO, change: { capability: 'generate' } });
    await grantRow(STUDIO, who, 'generate');
    const spy = jest.spyOn(pluginChangeTargets, 'pluginStaleReason').mockImplementation((async () => null) as never);
    try {
      const answer = await decide(ADMIN, id);
      expect([answer.status, answer.json?.code]).toEqual([409, 'ALREADY_HELD']);
    } finally { spy.mockRestore(); }
    expect((await entries(STUDIO, who.principalId)).map((row) => row.approval_id)).toEqual([null]);
    expect((await approvalRow(id)).status).toBe('pending');
  });
});

describe('the other planes (E537, design section 9)', () => {
  it('M1: a Connector files for its own Account on the bearer door; a person decides on the board; the capability opens', async () => {
    const who = await person('bearer-door');
    const conn = await connectorOf(who.principalId, ['services:read', 'services:write']);
    const filed = await call(conn, 'POST', '/delegation/access-requests',
      { kind: 'change', reason: REASON, targetType: 'plugin.capability', targetId: STUDIO, change: { capability: 'generate' } });
    expect(filed.status).toBe(202);
    const id = String(filed.json.approval.id);
    expect(String((await approvalRow(id)).grantee_principal_id)).toBe(who.principalId);
    expect((await decide(ADMIN, id)).status).toBe(200);
    expect((await generate(conn)).status).toBe(200);
  });

  it('M2: a credential without services:read reads no plugin: concealed as an absent one', async () => {
    const who = await person('no-scope');
    const conn = await connectorOf(who.principalId, ['tasks:read']);
    const filed = await call(conn, 'POST', '/delegation/access-requests',
      { kind: 'change', reason: REASON, targetType: 'plugin.capability', targetId: STUDIO, change: { capability: 'generate' } });
    expect([filed.status, filed.json.code]).toEqual([404, 'TARGET_NOT_FOUND']);
  });

  it('M3: MCP: the filing runs through relayhall_access_request with the same refusals, and there is no plugin tool (design section 9.1)', async () => {
    const who = await person('mcp-door');
    const conn = await connectorOf(who.principalId, ['services:read', 'services:write']);
    await mcpCall(conn, 'relayhall_brief_compile', { session: true });
    const body = { action: 'file', kind: 'change', targetType: 'plugin.capability', targetId: STUDIO, reason: REASON };
    const filed = await mcpCall(conn, 'relayhall_access_request', { ...body, change: { capability: 'generate' } });
    expect(Boolean(filed.result?.isError)).toBe(false);
    const concealed = await mcpCall(conn, 'relayhall_access_request', { ...body, targetId: GATED, change: { capability: 'generate' } });
    expect([Boolean(concealed.result?.isError), JSON.stringify(concealed).includes('TARGET_NOT_FOUND')]).toEqual([true, true]);
    expect(MCP_TOOLS.map((tool: any) => tool.name).filter((name: string) => /plugin/i.test(name))).toEqual([]);
  });
});
