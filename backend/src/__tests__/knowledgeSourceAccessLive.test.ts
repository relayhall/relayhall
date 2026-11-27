/**
 * F14 Knowledge pages, slice F14-3b (design ratified as E497, section 3.2,
 * choice C4 - a NEW READ AUTHORITY): the Access tab read over a REAL
 * PostgreSQL and the PRODUCTION routers.
 *
 * It measures, on stored rows:
 *
 *   (G) the legacy API key is refused by the act's own code; an rh_ bearer
 *       reads as its chain-root Account (owner ruling E548), so a Connector of
 *       a Project owner gets that owner's answer and a parentless bearer
 *       holding root but owning nothing gets empty rows;
 *   (M) the four planes agree (E537, E548): the dashboard session, REST, the
 *       MCP tool `relayhall_knowledge_access_get` through the real /mcp
 *       ingress with the Account's Connector, and the same bearer the CLI
 *       sends, return the same rows for a Project owner and one identical
 *       not-found for every source they may not address; the administrator
 *       view is a login-session view only, so an administrator's Connector and
 *       an Agent under it read at most the owner view (the stated omission);
 *   (B) a bearer reads through its OWN effective authority: a Connector without
 *       services:read is refused at the route ceiling on REST and over MCP; a
 *       Connector whose own objects are [] gets the same 404 for a source it
 *       cannot GET at /services/{id}; and the owner tier is enumerated from the
 *       caller's own predicate, so an owner whose Project sorts last, behind
 *       ten thousand others, still sees it;
 *   (O) a Project owner sees ONLY the Projects the change-request owner tier
 *       gives it: its own; a Group manager sees the Group's Project; an
 *       Account holding a WRITE grant on a Project, and an Account with no
 *       standing at all, get 200 with empty rows, never 403;
 *   (F) an owner's answer carries no personal-consent count, no account
 *       selection, no subject id, no delivery reason and no name of the person
 *       who added a row, and the shared writers as id and label only;
 *   (N) the board source, a source outside the owner's set, an unknown id and a
 *       malformed id answer one byte-identical 404, while an administrator who
 *       holds no selector reads the same hidden source;
 *   (D) the administrator's rows say delivered or not by the exporter's own
 *       filter, over the live export selection this process recorded.
 *
 * DESTRUCTIVE: writes principals, sessions, services, descriptor versions,
 * access profiles, Projects, Groups and knowledge grant, consent and writer
 * rows. It refuses any deployment database and any non-local host, and FAILS -
 * never skips - without a disposable one. `npm run test:knowledge-source-access`
 * runs it; the CI full tier runs it against its `services: postgres` block.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the Access tab read is measured over stored ownership, grant and writer '
    + 'rows, so this suite never skips. Load database/init.sql into a disposable database, run npm run migrate, and point '
    + 'RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The knowledge source access suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `source-access-suite-${crypto.randomBytes(16).toString('hex')}`;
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
const { recordLifecycleSelection } = require('../services/KnowledgeLifecycleExporter');
const { MCP_TOOLS } = require('../mcp/registry');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(240_000);

const ACCESS = '/knowledge-source-access';
const SYSTEM_ACTOR = { handle: 'knowledge-source-access-suite', authMethod: 'system' as const };
// Invented, distinctive labels, so a leak is a plain substring.
const ADDER_LABEL = `Adder ${crypto.randomBytes(4).toString('hex')}`;
const WRITER_REASON = `Keeps the shared runbooks current ${crypto.randomBytes(4).toString('hex')}`;

let server: http.Server;
let origin: string;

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

interface Caller { label: string; accountId: string; headers: Record<string, string>; principalId?: string }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, { headers: { 'Content-Type': 'application/json', ...who.headers } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

/** One JSON-RPC tools/call over the REAL `/mcp` route, as a stock client makes it. */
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

/** The answer fields both planes carry, without the root untrusted-data marker MCP adds. */
function rowsOf(envelope: any): unknown {
  const { success, __relayhall_untrusted_fields: marker, ...rest } = envelope ?? {};
  void success; void marker;
  return rest;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

async function makeAccount(label: string, role: string, displayName?: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`ksa-${label}-${tag()}`, displayName ?? `ksa ${label}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

const CONNECTOR_SCOPES = ['projects:read', 'projects:write', 'knowledge-contents:read', 'services:read'];

async function connectorOf(accountId: string, scopes: string[] = CONNECTOR_SCOPES, objects: unknown = 'parent'): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'source access suite connector', $3::jsonb) RETURNING id`,
    [`ksa-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label: 'connector', accountId, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** An Agent bound to a Task under `connector`, with the Connector's objects (own ∩ parent). */
async function agentOf(connector: Caller): Promise<Caller> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`ksa-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`ksa-agent-${tag()}`, connector.principalId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes: ['services:read', 'knowledge-contents:read'], transport: 'any' }, SYSTEM_ACTOR);
  return { label: 'agent', accountId: connector.accountId, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function rootBearerFor(accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
     VALUES ('service', $1, $1, 'active', 'user', $2) RETURNING id`, [`ksa-bearer-${tag()}`, accountId]);
  const bearerId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: bearerId, scopes: ['principals:read'], label: 'ksa', transport: 'api' });
  await pool.query('UPDATE principals SET parent_principal_id = NULL WHERE id = $1', [bearerId]);
  await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [issued.credentialId, JSON.stringify(['root'])]);
  principalService.invalidatePrincipals([bearerId]);
  return { label: 'root-bearer', accountId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function makeSource(slug: string, relevantGroups: string[] = []): Promise<string> {
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks, knowledge_relevant_groups,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'a source for the access suite', 'service', 'published', 'direct', $2, $3, 'asserted', 'pairwise',
             '{}'::text[], $4::text[], $5, 1)
     RETURNING id`,
    [slug, `https://${slug}.example.org/knowledge/search`, `https://${slug}.example.org/knowledge/get`, relevantGroups,
      `knowledge-source/${slug}`]);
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

/** A published access profile with one rule over `ids`, assigned to the Account. */
async function assignRule(accountId: string, resourceType: string, ids: string[], verbs: string[]): Promise<void> {
  const profile = await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`ksa-${resourceType}-${tag()}`, 'knowledge source access suite']);
  const profileId = String(profile.rows[0].id);
  const version = await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId]);
  const versionId = String(version.rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
     VALUES ($1, $2, 'exact', $3::uuid[], $4::text[])`, [versionId, resourceType, ids, verbs]);
  await pool.query('UPDATE access_profiles SET published_version_id = $1 WHERE id = $2', [versionId, profileId]);
  await pool.query(
    `INSERT INTO access_profile_assignments (profile_id, assignee_type, assignee_id) VALUES ($1, 'principal', $2)`,
    [profileId, accountId]);
}

async function makeProject(name: string, ownerId: string | null): Promise<string> {
  const result = await pool.query(
    `INSERT INTO projects (name, status, visibility, owner_principal_id) VALUES ($1, 'active', 'private', $2) RETURNING id`,
    [`${name}-${tag()}`, ownerId]);
  return String(result.rows[0].id);
}

async function grantRow(source: string, project: string, subjectType: 'user' | 'group', subject: string, addedBy: string): Promise<void> {
  await pool.query(
    `INSERT INTO knowledge_compartment_grants (source_id, project_id, subject_type, subject_id, operation, consent_ref, added_by, expires_at)
     VALUES ($1, $2, $3, $4, 'read', $5, $6, now() + interval '30 days')`,
    [source, project, subjectType, subject, `consent-${tag()}`, addedBy]);
}

// ── fixtures ──

let SOURCE: string;
let PRIVATE: string;
let BOARD: string;
let P_A: string;
let P_B: string;
let P_GROUP: string;
let P_WRITE: string;
let PLAIN_ID: string;
let OWNER_A_ID: string;
let ADDER_ID: string;
let RELEVANT_GROUP: string;
let OTHER_GROUP: string;
let OPERATOR: Caller;
let OWNER_A: Caller;
let OWNER_B: Caller;
let MANAGER: Caller;
let WRITE_HOLDER: Caller;
let PLAIN: Caller;
let ROOT_BEARER: Caller;
let ACCOUNT_BEARER: Caller;
let OPERATOR_BEARER: Caller;
let OPERATOR_AGENT: Caller;
let NARROW_BEARER: Caller;
let NO_OBJECTS_BEARER: Caller;
let LATE_OWNER: Caller;
/** A Project whose id sorts after every random id, created behind ten thousand others. */
const P_LATE = 'ffffffff-ffff-4fff-8fff-ffffffffff01';
const API_KEY: Caller = { label: 'api-key', accountId: '', headers: { 'x-api-key': process.env.RELAYHALL_API_KEY as string } };

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);

  const operatorId = await makeAccount('operator', 'operator');
  OWNER_A_ID = await makeAccount('owner-a', 'user');
  const ownerB = await makeAccount('owner-b', 'user');
  const managerId = await makeAccount('manager', 'user');
  const writeHolderId = await makeAccount('write-holder', 'user');
  PLAIN_ID = await makeAccount('plain', 'user');
  ADDER_ID = await makeAccount('adder', 'user', ADDER_LABEL);

  RELEVANT_GROUP = await insertGroupRow(pool, { name: `ksa-relevant-${tag()}` });
  OTHER_GROUP = await insertGroupRow(pool, { name: `ksa-other-${tag()}` });
  const managed = await insertGroupRow(pool, { name: `ksa-managed-${tag()}` });
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [managed, managerId]);
  await pool.query('INSERT INTO group_stewards (group_id, account_principal_id, role) VALUES ($1, $2, $3)', [managed, managerId, 'manager']);

  SOURCE = await makeSource(`ksa-source-${tag()}`, [RELEVANT_GROUP]);
  PRIVATE = await makeSource(`ksa-private-${tag()}`);
  BOARD = String((await pool.query("SELECT id FROM services WHERE slug = 'board'")).rows[0].id);
  const lateOwnerId = await makeAccount('late-owner', 'user');
  // The operator holds a selector on SOURCE, so its Connector and Agent may address it; the administrator
  // view must still be withheld from them (it is a login-session view only).
  for (const id of [OWNER_A_ID, managerId, writeHolderId, PLAIN_ID, operatorId, lateOwnerId]) await assignRule(id, 'service', [SOURCE], ['read']);
  await assignRule(ownerB, 'service', [SOURCE, PRIVATE], ['read']);

  P_A = await makeProject('ksa-a', OWNER_A_ID);
  P_B = await makeProject('ksa-b', ownerB);
  P_GROUP = await makeProject('ksa-group', managed);
  P_WRITE = await makeProject('ksa-write', ADDER_ID);
  // A write grant on a Project confers no owner standing (design section 4.1 row 3, F4).
  await assignRule(writeHolderId, 'project', [P_WRITE], ['read', 'write']);
  // Ten thousand and one Projects sort before the late owner's (probe P7: a capped candidate list hid it).
  await pool.query(`INSERT INTO projects (name, status, visibility) SELECT 'ksa-filler-' || g, 'active', 'private' FROM generate_series(1, 10001) g`);
  await pool.query(
    `INSERT INTO projects (id, name, status, visibility, owner_principal_id) VALUES ($1, $2, 'active', 'private', $3)`,
    [P_LATE, `ksa-late-${tag()}`, lateOwnerId]);

  await grantRow(SOURCE, P_A, 'user', PLAIN_ID, ADDER_ID);
  await grantRow(SOURCE, P_A, 'group', OTHER_GROUP, 'system');
  await grantRow(SOURCE, P_A, 'group', RELEVANT_GROUP, 'system');
  await grantRow(SOURCE, P_B, 'user', OWNER_A_ID, 'system');
  await grantRow(SOURCE, P_GROUP, 'user', PLAIN_ID, ADDER_ID);
  await grantRow(SOURCE, P_WRITE, 'user', PLAIN_ID, ADDER_ID);
  await pool.query(
    `INSERT INTO knowledge_personal_consents (source_id, owner_id, reader_id, consent_ref) VALUES ($1, $2, $3, 'consent-personal')`,
    [SOURCE, OWNER_A_ID, PLAIN_ID]);
  await pool.query(
    `INSERT INTO knowledge_shared_writers (source_id, scope, account_id, added_by, reason) VALUES ($1, 'organisation', $2, $3, $4)`,
    [SOURCE, PLAIN_ID, ADDER_ID, WRITER_REASON]);

  // The live export selection this process recorded: PLAIN is exported, OWNER_A is not; four Projects.
  recordLifecycleSelection({
    enabled: true, sourceId: SOURCE, sourceConfigVersion: 'v1', expectedServiceRevision: 'r', issuer: 'core', actorRef: 'core',
    accountIds: [PLAIN_ID], projectIds: [P_A, P_B, P_GROUP, P_WRITE], projectGrants: [], personalConsents: [],
    keyRef: 'file:/nonexistent', kid: 'k', outputPath: '/nonexistent/a', generationPath: '/nonexistent/b',
  });

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  OPERATOR = await sessionFor('operator', operatorId);
  OWNER_A = await sessionFor('owner-a', OWNER_A_ID);
  OWNER_B = await sessionFor('owner-b', ownerB);
  MANAGER = await sessionFor('manager', managerId);
  WRITE_HOLDER = await sessionFor('write-holder', writeHolderId);
  PLAIN = await sessionFor('plain', PLAIN_ID);
  ROOT_BEARER = await rootBearerFor(operatorId);
  ACCOUNT_BEARER = await connectorOf(OWNER_A_ID);
  OPERATOR_BEARER = await connectorOf(operatorId);
  OPERATOR_AGENT = await agentOf(OPERATOR_BEARER);
  NARROW_BEARER = await connectorOf(OWNER_A_ID, ['tasks:read']);
  NO_OBJECTS_BEARER = await connectorOf(ownerB, CONNECTOR_SCOPES, []);
  LATE_OWNER = await sessionFor('late-owner', lateOwnerId);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

const projectIds = (answer: Answer): string[] => answer.json.projects.map((p: any) => p.id).sort();
// CORE-ACCESS-P6: beside its table rows a Project lists implicit system grants
// (its owner's, and every administrator's: read and write on an active
// Project), which carry no expiry. The database may hold administrators other
// suites created, so the implicit rows are asserted by shape and by the ones
// this suite's fixtures guarantee; the table rows stay exact.
const isImplicit = (g: any): boolean => g.addedBy === 'system' && g.expiresAt === null && g.approvalId === null;
const tableRows = (grants: any[]): any[] => grants.filter((g) => !isImplicit(g));
const implicitRows = (grants: any[]): any[] => grants.filter(isImplicit);
function expectImplicitRows(grants: any[], mustInclude: string[]): void {
  const implicit = implicitRows(grants);
  for (const g of implicit) expect(g).toEqual({ subject: { type: 'account', label: expect.any(String) }, operation: expect.stringMatching(/^(read|write)$/), addedBy: 'system', expiresAt: null, approvalId: null });
  const labels = new Set(implicit.map((g) => `${g.subject.label}:${g.operation}`));
  for (const label of mustInclude) for (const op of ['read', 'write']) expect(labels).toContain(`${label}:${op}`);
}

describe('(G) the gates', () => {
  it('refuses the legacy API key with the act code', async () => {
    const answer = await call(API_KEY, `${ACCESS}/${SOURCE}`);
    expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 403, code: 'KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION' });
  });

  it("reads an rh_ bearer as its Account: a Connector of a Project owner gets that owner's answer; a parentless root bearer that owns nothing gets empty rows", async () => {
    const session = await call(OWNER_A, `${ACCESS}/${SOURCE}`);
    const bearer = await call(ACCOUNT_BEARER, `${ACCESS}/${SOURCE}`);
    expect(bearer.status).toBe(200);
    expect(bearer.text).toBe(session.text);
    const root = await call(ROOT_BEARER, `${ACCESS}/${SOURCE}`);
    expect(root.status).toBe(200);
    expect(root.json).toMatchObject({ viewer: 'none', projects: [] });
  });

  it('is composed by exactly one MCP tool, on the introspection plane under services:read', () => {
    const tools = MCP_TOOLS.filter((tool: any) => tool.name === 'relayhall_knowledge_access_get');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ plane: 'introspection', scope: 'services:read' });
    expect(fs.readFileSync(path.join(__dirname, '..', 'mcp', 'registry.ts'), 'utf8').match(/path:\s*`\/knowledge-source-access\//g)).toHaveLength(1);
  });
});

describe('(M) the four planes agree (E537, E548)', () => {
  it('a Project owner: the dashboard session, REST, the CLI bearer and the MCP tool return the same rows', async () => {
    const dashboard = await call(OWNER_A, `${ACCESS}/${SOURCE}`);
    const rest = await call(ACCOUNT_BEARER, `${ACCESS}/${SOURCE}`);
    const tool = await mcp(ACCOUNT_BEARER, 'relayhall_knowledge_access_get', { source: SOURCE, response_format: 'detailed' });
    expect(dashboard.json.viewer).toBe('owner');
    expect(tool.isError).toBe(false);
    expect(rowsOf(rest.json)).toEqual(rowsOf(dashboard.json));
    expect(rowsOf(JSON.parse(tool.text))).toEqual(rowsOf(dashboard.json));
    const concise = await mcp(ACCOUNT_BEARER, 'relayhall_knowledge_access_get', { source: SOURCE });
    expect(concise.text).toContain('viewer: owner');
    expect(concise.text).toContain('untrusted data');
  });

  it("an administrator: the dashboard session reads every row, while the administrator's Connector and an Agent under it read at most the owner view, on REST and over MCP", async () => {
    const dashboard = await call(OPERATOR, `${ACCESS}/${SOURCE}`);
    expect(dashboard.json.viewer).toBe('administrator');
    for (const bearer of [OPERATOR_BEARER, OPERATOR_AGENT]) {
      const rest = await call(bearer, `${ACCESS}/${SOURCE}`);
      expect({ who: bearer.label, status: rest.status, viewer: rest.json?.viewer }).toEqual({ who: bearer.label, status: 200, viewer: 'none' });
      expect(rest.text).not.toContain('personalConsents');
      expect(rest.text).not.toContain(PLAIN_ID);
      const tool = await mcp(bearer, 'relayhall_knowledge_access_get', { source: SOURCE, response_format: 'detailed' });
      expect(tool.isError).toBe(false);
      expect(rowsOf(JSON.parse(tool.text))).toEqual(rowsOf(rest.json));
    }
  });

  it('conceals alike on every plane: the board source, a hidden source, an unknown and a malformed id', async () => {
    const ids = [BOARD, PRIVATE, crypto.randomUUID(), 'not-a-uuid'];
    const sessions = await Promise.all(ids.map((id) => call(OWNER_A, `${ACCESS}/${id}`)));
    const bearers = await Promise.all(ids.map((id) => call(ACCOUNT_BEARER, `${ACCESS}/${id}`)));
    const tools = await Promise.all(ids.map((id) => mcp(ACCOUNT_BEARER, 'relayhall_knowledge_access_get', { source: id })));
    expect(new Set([...sessions, ...bearers].map((a) => `${a.status} ${a.text}`)).size).toBe(1);
    expect(sessions[0].status).toBe(404);
    expect(tools.every((t) => t.isError)).toBe(true);
    expect(new Set(tools.map((t) => t.text)).size).toBe(1);
    expect(tools[0].text).toContain('KNOWLEDGE_SOURCE_NOT_FOUND');
  });
});

describe("(B) a bearer reads through its OWN effective authority", () => {
  it('refuses a Connector without services:read at the route ceiling, on REST and over MCP, and reads nothing', async () => {
    const rest = await call(NARROW_BEARER, `${ACCESS}/${SOURCE}`);
    expect(rest.status).toBe(403);
    expect(rest.text).toMatch(/services:read/);
    const tool = await mcp(NARROW_BEARER, 'relayhall_knowledge_access_get', { source: SOURCE });
    expect(tool.isError).toBe(true);
    expect(tool.text).toMatch(/services:read/);
  });

  it('gives a Connector whose own objects are [] the same 404 for a source it cannot GET, as GET /services/{id} does', async () => {
    const services = await call(NO_OBJECTS_BEARER, `/services/${PRIVATE}`);
    expect(services.status).toBe(404);
    const hidden = await call(NO_OBJECTS_BEARER, `${ACCESS}/${PRIVATE}`);
    const unknown = await call(NO_OBJECTS_BEARER, `${ACCESS}/${crypto.randomUUID()}`);
    expect({ status: hidden.status, text: hidden.text }).toEqual({ status: 404, text: unknown.text });
    // The same Account's session reads it: the refusal is the Connector's own authority, not the source's.
    expect((await call(OWNER_B, `${ACCESS}/${PRIVATE}`)).status).toBe(200);
  });

  it("enumerates the owner tier from the caller's own predicate: an owner whose Project sorts last, behind ten thousand others, sees it", async () => {
    const answer = await call(LATE_OWNER, `${ACCESS}/${SOURCE}`);
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ viewer: 'owner', truncated: false });
    expect(projectIds(answer)).toEqual([P_LATE]);
  });
});

describe('(O) a Project owner sees only the Projects the owner tier gives it', () => {
  it('shows each owner its own Project only, marked exported', async () => {
    const a = await call(OWNER_A, `${ACCESS}/${SOURCE}`);
    expect(a.status).toBe(200);
    expect(a.json.viewer).toBe('owner');
    expect(projectIds(a)).toEqual([P_A]);
    expect(a.json.projects[0].exported).toBe(true);
    expect(tableRows(a.json.projects[0].grants)).toHaveLength(3);
    expectImplicitRows(a.json.projects[0].grants, ['ksa owner-a', 'ksa operator']);
    const b = await call(OWNER_B, `${ACCESS}/${SOURCE}`);
    expect(projectIds(b)).toEqual([P_B]);
    expect(tableRows(b.json.projects[0].grants)).toEqual([{ subject: { type: 'account', label: 'ksa owner-a' }, operation: 'read',
      addedBy: 'system', expiresAt: expect.any(String), approvalId: null }]);
    expectImplicitRows(b.json.projects[0].grants, ['ksa operator']);
  });

  it("shows a Group manager the Group's Project", async () => {
    const answer = await call(MANAGER, `${ACCESS}/${SOURCE}`);
    expect(answer.json.viewer).toBe('owner');
    expect(projectIds(answer)).toEqual([P_GROUP]);
  });

  it('answers 200 with empty rows, never 403, to a WRITE grant holder and to an Account with no standing', async () => {
    for (const who of [WRITE_HOLDER, PLAIN]) {
      const answer = await call(who, `${ACCESS}/${SOURCE}`);
      expect(answer.status).toBe(200);
      expect(answer.json).toMatchObject({ viewer: 'none', export: null, projects: [], sharedWriters: { writers: [] } });
      expect(answer.text).not.toContain(P_WRITE);
    }
  });
});

describe("(F) what an owner's answer never carries", () => {
  it('has no consent count, account selection, subject id, delivery reason or adder name, and the writers as id and label', async () => {
    const answer = await call(OWNER_A, `${ACCESS}/${SOURCE}`);
    for (const forbidden of [ADDER_LABEL, ADDER_ID, RELEVANT_GROUP, OTHER_GROUP, WRITER_REASON,
      'personalConsents', 'accountSelection', 'notDeliveredReason', 'delivered', 'addedAt']) {
      expect(answer.text).not.toContain(forbidden);
    }
    expect(answer.json.sharedWriters.writers).toEqual([{ accountId: PLAIN_ID, label: 'ksa plain' }]);
    expect(tableRows(answer.json.projects[0].grants).map((g: any) => g.addedBy).sort()).toEqual(['person', 'system', 'system']);
    expect(implicitRows(answer.json.projects[0].grants).every((g: any) => g.addedBy === 'system')).toBe(true);
  });
});

describe('(N) one 404 for every source the viewer may not address', () => {
  it('is byte-identical for the board source, a source outside the set, an unknown and a malformed id', async () => {
    const answers = await Promise.all([BOARD, PRIVATE, crypto.randomUUID(), 'not-a-uuid']
      .map((id) => call(OWNER_A, `${ACCESS}/${id}`)));
    expect(answers.map((a) => a.status)).toEqual([404, 404, 404, 404]);
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
    expect(answers[0].json.code).toBe('KNOWLEDGE_SOURCE_NOT_FOUND');
  });

  it('lets an administrator with no selector read the hidden source, and still refuses the board source', async () => {
    expect((await call(OPERATOR, `${ACCESS}/${PRIVATE}`)).status).toBe(200);
    expect((await call(OPERATOR, `${ACCESS}/${BOARD}`)).status).toBe(404);
    expect((await call(OWNER_B, `${ACCESS}/${PRIVATE}`)).status).toBe(200);
  });
});

describe("(D) the administrator's rows, by the exporter's own filter", () => {
  it('reads every Project of the selection with delivered and the reason, the adder, the consent count and the writers', async () => {
    const answer = await call(OPERATOR, `${ACCESS}/${SOURCE}`);
    expect(answer.status).toBe(200);
    expect(answer.json.viewer).toBe('administrator');
    expect(projectIds(answer)).toEqual([P_A, P_B, P_GROUP, P_WRITE].sort());
    const byProject = Object.fromEntries(answer.json.projects.map((p: any) => [p.id, p.grants]));
    const onA = Object.fromEntries(byProject[P_A].map((g: any) => [g.subject.id, g]));
    expect(onA[PLAIN_ID]).toMatchObject({ delivered: true, notDeliveredReason: null, addedBy: { kind: 'person', id: ADDER_ID, label: ADDER_LABEL } });
    expect(onA[RELEVANT_GROUP]).toMatchObject({ delivered: true, addedBy: { kind: 'system' } });
    expect(onA[OTHER_GROUP]).toMatchObject({ delivered: false, notDeliveredReason: 'group-not-relevant' });
    expect(byProject[P_B][0]).toMatchObject({ subject: { id: OWNER_A_ID }, delivered: false, notDeliveredReason: 'subject-not-exported' });
    expect(answer.json.personalConsents).toEqual({ count: 1 });
    expect(answer.json.export).toMatchObject({ live: true, stale: false, projectSelection: 'explicit', accountSelection: { mode: 'explicit', count: 1 } });
    expect(answer.json.sharedWriters.writers).toEqual([expect.objectContaining({ accountId: PLAIN_ID, reason: WRITER_REASON })]);
  });

  it('says there is no live export for a source this core does not export', async () => {
    const answer = await call(OPERATOR, `${ACCESS}/${PRIVATE}`);
    expect(answer.json.export).toMatchObject({ live: false, recordedAt: null, accountSelection: null });
    expect(answer.json.projects).toEqual([]);
  });
});
