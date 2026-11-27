/**
 * The administrator bearer, live (the knowledge-source administration
 * amendment, section 3 and slice KA-1, ratified by owner ruling E612).
 *
 * Authority follows the person, on every plane: the knowledge-source
 * administrator reads (the administration list, the three registration reads,
 * and the administrator arms of the status, Access and statistics reads) answer
 * an administrator's dashboard session AND an rh_ credential that is her
 * Account's own credential (K-C13), her appointed Main Connector, or a
 * Connector holding services:admin (K-C4); never an Agent. Measured through the
 * real ingress (authMiddleware, the shared middleware and its scope map, the
 * real `/mcp` route), the real delegation chain and the real Main appointment:
 *
 *   (P) pass:   every role of the session set (admin, operator, orchestrator):
 *               the Account credential, the Main, the services:admin Connector;
 *   (R) refuse: a non-administrator Account's Main and services:admin
 *               Connector, an Agent of an administrator (under her Main, with
 *               services:admin in its credential), an administrator's other
 *               Connector (neither her Main nor holding services:admin), a demoted Account, a
 *               withdrawn and a revoked Main, a credential without services:read;
 *   (X) parity: ONE body on every plane (E537): the dashboard session, REST
 *               with the credential, the CLI as a separate process with the
 *               credential in RELAYHALL_TOKEN, and the MCP tool, for each read;
 *   (S) no secret value in any body on any plane.
 *
 * DESTRUCTIVE: writes principals, credentials, sessions, services, descriptor
 * versions, access profiles, registration and knowledge audit rows. It refuses
 * any deployment database and any non-local host, and FAILS - never skips -
 * without a disposable one. `npm run test:knowledge-source-pages` runs it; the
 * CI full tier runs that script against its `services: postgres` block.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the administrator bearer is measured over stored principals, chains '
    + 'and credentials, so this suite never skips. Load database/init.sql into a disposable database, run npm run migrate, '
    + 'and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The administrator bearer suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `admin-bearer-suite-${crypto.randomBytes(16).toString('hex')}`;
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 29).toString('base64') });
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

jest.setTimeout(240_000);

const SYSTEM_ACTOR = { handle: 'administrator-bearer-suite', authMethod: 'system' as const };
const CHANNEL_SECRET = `channel-bearer-${crypto.randomBytes(12).toString('hex')}`;
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');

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

interface Caller { label: string; accountId: string; principalId: string; token?: string; credentialId?: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, { headers: { 'Content-Type': 'application/json', ...who.headers } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

/** One JSON-RPC tools/call over the REAL `/mcp` route, as a stock client makes it. */
async function rawMcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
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

const bootstrapped = new Set<string>();
/**
 * A tools/call by a credential that has compiled its session brief first: the
 * administrator reads sit on the bootstrap-gated work plane, as their
 * compound's contents reads do.
 */
async function mcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  if (!bootstrapped.has(who.token!)) {
    const brief = await rawMcp(who, 'relayhall_brief_compile', { session: true });
    expect({ who: who.label, bootstrap: brief.isError ? brief.text : 'ok' }).toEqual({ who: who.label, bootstrap: 'ok' });
    bootstrapped.add(who.token!);
  }
  return rawMcp(who, name, args);
}

let cliHome: string;
/** The `relayhall` CLI as a separate process against the running board, the credential in RELAYHALL_TOKEN. */
function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [CLI_PATH, '--api', origin, ...args],
      { env: { ...process.env, RELAYHALL_TOKEN: token, HOME: cliHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

async function makeAccount(label: string, role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`kab-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function credentialFor(label: string, accountId: string, principalId: string, scopes: string[]): Promise<Caller> {
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId, principalId, token: issued.fullKey, credentialId: issued.credentialId,
    headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/**
 * The Account's OWN credential (K-C13). New issuance keeps Accounts keyless, so
 * the row is minted on a scratch Connector and then moved to the Account: the
 * stored shape a deployment can still hold, which the read rule must answer.
 */
async function accountCredential(label: string, accountId: string, scopes = READ_SCOPES): Promise<Caller> {
  const scratch = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression)
     VALUES ('service', $1, $1, 'active', $2, $3::jsonb) RETURNING id`,
    [`kab-scratch-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const minted = await credentialFor(label, accountId, String(scratch.rows[0].id), scopes);
  await pool.query('UPDATE principal_credentials SET principal_id = $2 WHERE id = $1', [minted.credentialId, accountId]);
  principalService.invalidatePrincipals([accountId, String(scratch.rows[0].id)]);
  return { ...minted, principalId: accountId };
}

/**
 * A Connector of `accountId`, its own expression `parent`, optionally appointed
 * the Account's Main. `storedScopes` (when given) is written onto the stored
 * credential row after issuance: a non-administrator cannot be issued
 * `services:admin`, and the read rule must refuse such a row whatever it says.
 */
async function connectorOf(label: string, accountId: string, scopes: string[], main = false, storedScopes?: string[]): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'administrator bearer suite connector', $3::jsonb) RETURNING id`,
    [`kab-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  if (main) await appointMain(id, accountId);
  const minted = await credentialFor(label, accountId, id, scopes);
  if (storedScopes) {
    await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [minted.credentialId, JSON.stringify(storedScopes)]);
  }
  return minted;
}

async function appointMain(connectorId: string, accountId: string | null): Promise<void> {
  await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connectorId, accountId]);
  principalService.invalidatePrincipals([connectorId]);
}

/**
 * An Agent bound to a fresh open Task under `parentId`. Issuance never puts
 * `*:admin` on an Agent, so `storedScopes` (when given) is written onto the
 * stored row afterwards: the read rule must refuse it whatever the row says.
 */
async function agentOf(label: string, accountId: string, parentId: string, scopes: string[], storedScopes?: string[]): Promise<Caller> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`kab-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`kab-${label}-${tag()}`, parentId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const minted = await credentialFor(label, accountId, String(created.rows[0].id), scopes);
  if (storedScopes) {
    await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [minted.credentialId, JSON.stringify(storedScopes)]);
  }
  return minted;
}

async function makeSource(slug: string): Promise<string> {
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'a source for the administrator bearer suite', 'service', 'published', 'direct', $2, $3, 'asserted', 'pairwise', '{}'::text[], $4, 1)
     RETURNING id`,
    [slug, `https://${slug}.example.org/knowledge/search`, `https://${slug}.example.org/knowledge/get`, `knowledge-source/${slug}`]);
  const id = String(service.rows[0].id);
  const descriptor = {
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
      compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'],
    },
  };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))]);
  return id;
}

/** A published access profile with one read rule over `ids`, assigned to the Account. */
async function assignServiceSelector(accountId: string, ids: string[]): Promise<void> {
  const profile = await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`kab-sources-${tag()}`, 'administrator bearer suite']);
  const profileId = String(profile.rows[0].id);
  const version = await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId]);
  const versionId = String(version.rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
     VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read'])`, [versionId, ids]);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(
    `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
    [profileId, accountId]);
}

async function seedSearch(caller: string, source: string, hoursAgo: number): Promise<void> {
  await pool.query(
    `INSERT INTO knowledge_search_audit (audit_ref, occurred_at, caller_principal_id, caller_credential_id, query_text, kinds, fanout)
     VALUES ($1, $2, $3, $4, $5, ARRAY['docs']::text[], $6::jsonb)`,
    [`ka_${tag()}`, new Date(Date.now() - hoursAgo * 3600_000), caller, crypto.randomUUID(), `query ${tag()}`,
      JSON.stringify([{ sourceId: source, sourceSlug: 'x', outcome: 'answered', resultCount: 3 }])]);
}

const READ_SCOPES = ['tasks:read', 'knowledge-contents:read', 'services:read', 'projects:read'];

// ── fixtures ──

let HAND: string;
let REGISTERED: string;
let ADMIN_ID: string;
let USER_ID: string;
let ADMIN_SESSION: Caller;
let ADMIN_ACCOUNT: Caller;   // her own Account credential (K-C13)
let ADMIN_MAIN: Caller;      // her appointed Main Connector (K-C4)
let ADMIN_SADMIN: Caller;    // her Connector holding services:admin (K-C4)
let ADMIN_PLAIN: Caller;     // her other Connector: neither Main nor services:admin
let ADMIN_AGENT: Caller;     // an Agent under her Main, its credential naming services:admin
let USER_MAIN: Caller;       // a non-administrator Account's Main
let USER_SADMIN: Caller;     // a non-administrator Account's Connector whose credential names services:admin
let USER_ACCOUNT: Caller;    // a non-administrator Account's own credential

const ADMIN_READS = (): string[] => [
  '/knowledge-source-administration',
  '/knowledge-source-registrations',
  `/knowledge-source-registrations/${REGISTERED}`,
  `/knowledge-source-registrations/${REGISTERED}/return-bundle`,
];

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);
  cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kab-cli-home-'));

  const handSlug = `kab-hand-${tag()}`;
  HAND = await makeSource(handSlug);
  REGISTERED = await makeSource(`kab-registered-${tag()}`);
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ [`knowledge-source/${handSlug}`]: { bearer: CHANNEL_SECRET } });

  ADMIN_ID = await makeAccount('admin', 'admin');
  USER_ID = await makeAccount('user', 'user');
  await assignServiceSelector(USER_ID, [HAND, REGISTERED]);
  await pool.query(
    `INSERT INTO knowledge_source_registrations (service_id, certificate_sha256, fingerprint_confirmation, confirmed_by, bundle_sha256, step_up_token_id)
     VALUES ($1, $2, 'typed', $3, $4, gen_random_uuid())`,
    [REGISTERED, crypto.randomBytes(32).toString('hex'), ADMIN_ID, crypto.randomBytes(32).toString('hex')]);

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // As a deployment declares it (setup.sh writes it): the return bundle's issuer is this URL on every plane.
  process.env.RELAYHALL_PUBLIC_API_URL = `${origin}/api`;

  ADMIN_SESSION = await sessionFor('admin-session', ADMIN_ID);
  ADMIN_ACCOUNT = await accountCredential('admin-account', ADMIN_ID);
  ADMIN_MAIN = await connectorOf('admin-main', ADMIN_ID, READ_SCOPES, true);
  ADMIN_SADMIN = await connectorOf('admin-services-admin', ADMIN_ID, [...READ_SCOPES, 'services:admin']);
  ADMIN_PLAIN = await connectorOf('admin-plain', ADMIN_ID, [...READ_SCOPES, 'services:write', 'principals:read']);
  ADMIN_AGENT = await agentOf('admin-agent', ADMIN_ID, ADMIN_MAIN.principalId, READ_SCOPES, [...READ_SCOPES, 'services:admin']);
  USER_MAIN = await connectorOf('user-main', USER_ID, READ_SCOPES, true);
  USER_SADMIN = await connectorOf('user-services-admin', USER_ID, READ_SCOPES, false, [...READ_SCOPES, 'services:admin']);
  USER_ACCOUNT = await accountCredential('user-account', USER_ID);

  // Searches of HAND by the non-administrator Account: the estate counts them, a bearer's own arm does not.
  await seedSearch(USER_ID, HAND, 1);
  await seedSearch(USER_ID, HAND, 2);
});

afterAll(async () => {
  delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;
  delete process.env.RELAYHALL_PUBLIC_API_URL;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  if (cliHome) fs.rmSync(cliHome, { recursive: true, force: true });
});

/** What an administrator reads, decided from the four admin reads and the three arms. */
async function standing(who: Caller): Promise<Record<string, unknown>> {
  const answer: Record<string, unknown> = {};
  for (const route of ADMIN_READS()) {
    const read = await call(who, route);
    answer[route.replace(REGISTERED, '{id}')] = read.status === 200 ? 200 : `${read.status} ${read.json?.code ?? ''}`;
  }
  const status = await call(who, `/knowledge-source-status/${HAND}`);
  answer.status = status.status === 200 ? status.json.audience : `${status.status} ${status.json?.code ?? ''}`;
  const access = await call(who, `/knowledge-source-access/${HAND}`);
  answer.access = access.status === 200 ? access.json.viewer : `${access.status} ${access.json?.code ?? ''}`;
  const statistics = await call(who, '/knowledge-source-statistics');
  answer.statistics = statistics.status === 200 ? statistics.json.audience : `${statistics.status} ${statistics.json?.code ?? ''}`;
  return answer;
}

const ADMINISTRATOR = {
  '/knowledge-source-administration': 200, '/knowledge-source-registrations': 200,
  '/knowledge-source-registrations/{id}': 200, '/knowledge-source-registrations/{id}/return-bundle': 200,
  status: 'estate', access: 'administrator', statistics: 'estate',
};
const REFUSED_ADMIN_READS = {
  '/knowledge-source-administration': '403 KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION',
  '/knowledge-source-registrations': '403 KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION',
  '/knowledge-source-registrations/{id}': '403 KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION',
  '/knowledge-source-registrations/{id}/return-bundle': '403 KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION',
};
/**
 * A bearer that is not an administrator: the four admin reads refused by the
 * act's own code, and never the administrator arm of the other three (its own
 * rows, or the concealed not-found where its own authority does not reach the
 * source).
 */
function expectNotAdministrator(read: Record<string, unknown>, label: string): void {
  expect({ label, admin: Object.fromEntries(Object.entries(read).filter(([key]) => key.startsWith('/'))) })
    .toEqual({ label, admin: REFUSED_ADMIN_READS });
  expect({ label, status: ['own', '404 KNOWLEDGE_SOURCE_NOT_FOUND'].includes(String(read.status)) }).toEqual({ label, status: true });
  expect({ label, access: ['none', 'owner', '404 KNOWLEDGE_SOURCE_NOT_FOUND'].includes(String(read.access)) }).toEqual({ label, access: true });
  expect({ label, statistics: read.statistics }).toEqual({ label, statistics: 'own' });
}

// ═══════════ (P) who passes ═══════════

describe('(P) an administrator reads the administrator views on every credential that is hers (E612)', () => {
  it("her dashboard session (the baseline the bearers must equal)", async () => {
    expect(await standing(ADMIN_SESSION)).toEqual(ADMINISTRATOR);
  });

  it.each([
    ['her own Account credential (K-C13)', () => ADMIN_ACCOUNT],
    ['her appointed Main Connector (K-C4)', () => ADMIN_MAIN],
    ['her Connector holding services:admin (K-C4)', () => ADMIN_SADMIN],
  ])('%s', async (_label, who) => {
    expect(await standing(who())).toEqual(ADMINISTRATOR);
  });

  it.each(['operator', 'orchestrator'])('the same for an %s Account: its own credential, its Main and its services:admin Connector', async (role) => {
    const accountId = await makeAccount(`${role}-matrix`, role);
    for (const who of [
      await accountCredential(`${role}-account`, accountId),
      await connectorOf(`${role}-main`, accountId, READ_SCOPES, true),
      await connectorOf(`${role}-services-admin`, accountId, [...READ_SCOPES, 'services:admin']),
    ]) {
      expect({ who: who.label, standing: await standing(who) }).toEqual({ who: who.label, standing: ADMINISTRATOR });
    }
  });
});

// ═══════════ (R) who is refused ═══════════

describe('(R) every other credential keeps its own view, and the four administrator reads refuse it by the act code', () => {
  it("an administrator's other Connector, neither her Main nor holding services:admin", async () => {
    expectNotAdministrator(await standing(ADMIN_PLAIN), ADMIN_PLAIN.label);
  });

  it('an Agent of an administrator, under her Main, its stored credential naming services:admin: never (*:admin never reaches an Agent)', async () => {
    expectNotAdministrator(await standing(ADMIN_AGENT), ADMIN_AGENT.label);
  });

  it("a non-administrator Account's own credential, its Main and its Connector whose credential names services:admin", async () => {
    for (const who of [USER_ACCOUNT, USER_MAIN, USER_SADMIN]) {
      const read = await standing(who);
      expectNotAdministrator(read, who.label);
      // This Account's selector reaches the source: its credentials read their own rows of it.
      expect({ who: who.label, status: read.status }).toEqual({ who: who.label, status: 'own' });
    }
  });

  it.each(['user', 'editor', 'viewer', 'reviewer'])('a %s Account: its own credential and its services:admin Connector are refused', async (role) => {
    const accountId = await makeAccount(`${role}-refused`, role);
    for (const who of [
      await accountCredential(`${role}-account`, accountId, ['services:read']),
      await connectorOf(`${role}-services-admin`, accountId, ['services:read'], true, ['services:read', 'services:admin']),
    ]) {
      const read = await call(who, '/knowledge-source-administration');
      expect({ who: who.label, status: read.status, code: read.json?.code })
        .toEqual({ who: who.label, status: 403, code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION' });
    }
  });

  it('a demoted Account: the very next request of her Account credential and of her Main is refused', async () => {
    const accountId = await makeAccount('demoted', 'admin');
    const own = await accountCredential('demoted-account', accountId);
    const main = await connectorOf('demoted-main', accountId, READ_SCOPES, true);
    expect((await call(own, '/knowledge-source-administration')).status).toBe(200);
    expect((await call(main, '/knowledge-source-administration')).status).toBe(200);
    await pool.query(`UPDATE principals SET role = 'user' WHERE id = $1`, [accountId]);
    principalService.invalidatePrincipals([accountId, main.principalId]);
    for (const who of [own, main]) {
      const read = await call(who, '/knowledge-source-administration');
      expect({ who: who.label, status: read.status, code: read.json?.code })
        .toEqual({ who: who.label, status: 403, code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION' });
      expect((await call(who, `/knowledge-source-status/${HAND}`)).json?.audience).not.toBe('estate');
    }
  });

  it('a withdrawn Main appointment, and a revoked Main credential', async () => {
    const main = await connectorOf('withdrawn-main', ADMIN_ID, READ_SCOPES, true);
    expect((await call(main, '/knowledge-source-registrations')).status).toBe(200);
    await appointMain(main.principalId, null);
    const withdrawn = await call(main, '/knowledge-source-registrations');
    expect({ status: withdrawn.status, code: withdrawn.json?.code }).toEqual({ status: 403, code: 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION' });
    expect((await call(main, `/knowledge-source-status/${HAND}`)).json?.audience).toBe('own');

    const revoked = await connectorOf('revoked-main', ADMIN_ID, READ_SCOPES, true);
    expect((await call(revoked, '/knowledge-source-administration')).status).toBe(200);
    await pool.query('UPDATE principal_credentials SET revoked_at = now() WHERE id = $1', [revoked.credentialId]);
    principalService.invalidatePrincipals([revoked.principalId]);
    expect((await call(revoked, '/knowledge-source-administration')).status).toBe(401);
  });

  it('an administrator credential without services:read is refused at the route ceiling, before the handler', async () => {
    const narrow = await accountCredential('admin-narrow', ADMIN_ID, ['tasks:read', 'services:admin']);
    for (const route of [...ADMIN_READS(), `/knowledge-source-status/${HAND}`]) {
      const read = await call(narrow, route);
      expect({ route, status: read.status }).toEqual({ route, status: 403 });
      expect(read.text).toContain('services:read');
    }
  });

  it('the register act stays a login-session act: an administrator credential POSTing a bundle is refused, never performed', async () => {
    for (const who of [ADMIN_ACCOUNT, ADMIN_MAIN, ADMIN_SADMIN]) {
      const response = await fetch(`${origin}/knowledge-source-registrations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...who.headers }, body: JSON.stringify({ bundle: {} }),
      });
      const json: any = await response.json();
      expect({ who: who.label, status: response.status, code: json.code })
        .toEqual({ who: who.label, status: 403, code: 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION' });
    }
  });
});

// ═══════════ (X) one body on every plane (E537) ═══════════

/** The answer fields every plane carries: without the moving window start and the root untrusted-data marker MCP adds. */
function bodyOf(json: any): unknown {
  const { windowStart, __relayhall_untrusted_fields: marker, ...rest } = json ?? {};
  void windowStart; void marker;
  return rest;
}

const PLANES = (): Array<{ read: string; route: string; cli: string[]; tool: string; args: Record<string, unknown> }> => [
  { read: 'administration list', route: '/knowledge-source-administration', cli: ['knowledge-sources', 'admin', '--json'],
    tool: 'relayhall_knowledge_source_administration_list', args: { response_format: 'detailed' } },
  { read: 'registration list', route: '/knowledge-source-registrations', cli: ['knowledge-source-registrations', 'list', '--json'],
    tool: 'relayhall_knowledge_source_registration_list', args: { response_format: 'detailed' } },
  { read: 'one registration', route: `/knowledge-source-registrations/${REGISTERED}`,
    cli: ['knowledge-source-registrations', 'show', REGISTERED, '--json'],
    tool: 'relayhall_knowledge_source_registration_get', args: { source: REGISTERED, response_format: 'detailed' } },
  { read: 'return bundle', route: `/knowledge-source-registrations/${REGISTERED}/return-bundle`,
    cli: ['knowledge-source-registrations', 'return-bundle', REGISTERED, '--json'],
    tool: 'relayhall_knowledge_source_return_bundle_get', args: { source: REGISTERED } },
  { read: 'status (estate)', route: `/knowledge-source-status/${HAND}`, cli: ['knowledge-status', HAND, '--json'],
    tool: 'relayhall_knowledge_source_status_get', args: { source: HAND, response_format: 'detailed' } },
  { read: 'access (administrator view)', route: `/knowledge-source-access/${HAND}`, cli: ['knowledge-access', HAND, '--json'],
    tool: 'relayhall_knowledge_access_get', args: { source: HAND, response_format: 'detailed' } },
  { read: 'statistics (estate)', route: '/knowledge-source-statistics', cli: ['knowledge-statistics', '--json'],
    tool: 'relayhall_knowledge_statistics_get', args: { response_format: 'detailed' } },
];

describe('(X) one body on every plane: dashboard, REST, CLI and MCP (E537)', () => {
  it.each([
    ['her Main Connector', () => ADMIN_MAIN],
    ['her own Account credential', () => ADMIN_ACCOUNT],
    ['her services:admin Connector', () => ADMIN_SADMIN],
  ])('each administrator read answers %s the dashboard session\'s body on REST, the CLI and MCP', async (_label, who) => {
    for (const plane of PLANES()) {
      const dashboard = await call(ADMIN_SESSION, plane.route);
      expect({ read: plane.read, status: dashboard.status }).toEqual({ read: plane.read, status: 200 });
      const rest = await call(who(), plane.route);
      const cliRun = await cli(who().token!, plane.cli);
      const tool = await mcp(who(), plane.tool, plane.args);
      expect({ read: plane.read, cli: cliRun.code, stderr: cliRun.code === 0 ? '' : cliRun.stderr, mcpError: tool.isError ? tool.text : false })
        .toEqual({ read: plane.read, cli: 0, stderr: '', mcpError: false });
      const expected = bodyOf(dashboard.json);
      expect({ read: plane.read, plane: 'REST', body: bodyOf(rest.json) }).toEqual({ read: plane.read, plane: 'REST', body: expected });
      expect({ read: plane.read, plane: 'CLI', body: bodyOf(JSON.parse(cliRun.stdout)) }).toEqual({ read: plane.read, plane: 'CLI', body: expected });
      expect({ read: plane.read, plane: 'MCP', body: bodyOf(JSON.parse(tool.text)) }).toEqual({ read: plane.read, plane: 'MCP', body: expected });
    }
  });

  it('the administrator reads are bootstrap-gated on MCP: an administrator credential that has not compiled its brief reads nothing', async () => {
    const fresh = await connectorOf('fresh-main', ADMIN_ID, READ_SCOPES, true);
    const refused = await rawMcp(fresh, 'relayhall_knowledge_source_administration_list', { response_format: 'detailed' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/bootstrap/i);
    expect(refused.text).not.toContain('"sources"');
    // The same credential reads the list over REST: the gate is MCP's session bootstrap, not authority.
    expect((await call(fresh, '/knowledge-source-administration')).status).toBe(200);
  });

  it('the MCP return bundle refuses by name, rather than name a placeholder issuer, when the deployment declares no public API URL', async () => {
    const declared = process.env.RELAYHALL_PUBLIC_API_URL;
    delete process.env.RELAYHALL_PUBLIC_API_URL;
    try {
      const tool = await mcp(ADMIN_MAIN, 'relayhall_knowledge_source_return_bundle_get', { source: REGISTERED });
      expect(tool.isError).toBe(true);
      expect(tool.text).toContain('RETURN_BUNDLE_ISSUER_UNKNOWN');
      expect(tool.text).not.toContain('"serviceId"');
      // REST answers the issuer of the request it was asked over.
      const rest = await call(ADMIN_MAIN, `/knowledge-source-registrations/${REGISTERED}/return-bundle`);
      expect(rest.json.issuer).toBe(`${origin}/api`);
    } finally {
      process.env.RELAYHALL_PUBLIC_API_URL = declared;
    }
  });

  it('every plane refuses a non-administrator credential by the same act code (REST, the CLI and MCP)', async () => {
    for (const who of [ADMIN_PLAIN, ADMIN_AGENT, USER_MAIN]) {
      for (const plane of PLANES().slice(0, 4)) {
        const rest = await call(who, plane.route);
        const cliRun = await cli(who.token!, plane.cli);
        const tool = await mcp(who, plane.tool, plane.args);
        const code = rest.json?.code;
        expect({ who: who.label, read: plane.read, status: rest.status }).toEqual({ who: who.label, read: plane.read, status: 403 });
        // With --json the CLI prints the board's refusal envelope unchanged, and exits 3.
        expect({ who: who.label, read: plane.read, cli: cliRun.code, body: JSON.parse(cliRun.stdout) })
          .toEqual({ who: who.label, read: plane.read, cli: 3, body: rest.json });
        expect({ who: who.label, read: plane.read, mcp: tool.isError, carries: tool.text.includes(String(code)) })
          .toEqual({ who: who.label, read: plane.read, mcp: true, carries: true });
      }
    }
  });

  it('the estate the administrator bearer reads counts other callers; the same read by her other Connector does not', async () => {
    const estate = await call(ADMIN_MAIN, `/knowledge-source-status/${HAND}`);
    const own = await call(ADMIN_PLAIN, `/knowledge-source-status/${HAND}`);
    expect(estate.json.audience).toBe('estate');
    expect(estate.json.reached.searches).toBeGreaterThanOrEqual(2);
    if (own.status === 200) {
      expect(own.json.audience).toBe('own');
      expect(own.json.reached.searches).toBe(0);
    } else {
      expect(own.json?.code).toBe('KNOWLEDGE_SOURCE_NOT_FOUND');
    }
  });
});

// ═══════════ (S) no secret in any body ═══════════

describe('(S) no secret value in any body on any plane', () => {
  it('no channel bearer and no credential appears in any administrator read, REST, CLI or MCP', async () => {
    for (const plane of PLANES()) {
      const bodies = [
        (await call(ADMIN_SESSION, plane.route)).text,
        (await call(ADMIN_MAIN, plane.route)).text,
        (await cli(ADMIN_MAIN.token!, plane.cli)).stdout,
        (await mcp(ADMIN_MAIN, plane.tool, plane.args)).text,
      ];
      for (const body of bodies) {
        expect({ read: plane.read, secret: body.includes(CHANNEL_SECRET) }).toEqual({ read: plane.read, secret: false });
        for (const who of [ADMIN_ACCOUNT, ADMIN_MAIN, ADMIN_SADMIN]) {
          const secretHalf = who.token!.split('.').slice(1).join('.');
          expect({ read: plane.read, credential: body.includes(secretHalf) || body.includes(who.token!) })
            .toEqual({ read: plane.read, credential: false });
        }
        expect({ read: plane.read, bearerPrefix: /\brh_[a-z]+_[A-Za-z0-9]+\.[A-Za-z0-9_-]{8,}/.test(body) }).toEqual({ read: plane.read, bearerPrefix: false });
      }
    }
  });
});
