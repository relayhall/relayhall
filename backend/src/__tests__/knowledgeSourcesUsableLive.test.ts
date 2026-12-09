/**
 * "Sources I can use" (owner ruling E622, the knowledge-source administration
 * amendment's K-C8 option A) over a REAL PostgreSQL and the PRODUCTION routers.
 *
 * It measures, on stored rows:
 *
 *   (S) the set is the caller's own `GET /knowledge-sources` set and nothing
 *       else: a source outside it is absent from the list and answers the same
 *       404 an unknown id answers on the status and Access reads, on REST, the
 *       MCP tool and the CLI; a caller with no grant sees an empty list that
 *       names no registered source;
 *   (W) each source says WHY it is usable, from the arm that admitted it: an
 *       access grant (`grant`), an access profile selector (`selector`), the
 *       caller's own compartment rows (Account and Group; a Project the caller
 *       cannot read is never named), root for a root session and
 *       `administrator` for an administrator Account's Connector;
 *   (O) the own-searches line counts the caller's own searches only (a signed-in
 *       Account with its own Connector's, owner rulings E563/E574; a Connector
 *       its own), never another Account's;
 *   (R) Request access files the EXISTING change kinds through the existing
 *       doors: a knowledge.compartment change on a usable source and a
 *       grant.rows read on a knowledge Service, from a session, a Connector
 *       (REST and MCP) and an Agent (REST and MCP), each landing as the change
 *       target it names, and the Agent's two doors answering alike; a
 *       grant.rows read on a knowledge source OUTSIDE the grantee's set files
 *       pending on the dashboard door, REST, MCP and the CLI, while one inside
 *       it (grant, selector, root) is ALREADY_HELD and a Service that is no
 *       knowledge source keeps the point-read answer; filing on a source
 *       outside the filer's set tells her nothing about it;
 *   (P) the planes agree: the bearer's REST reads, the MCP tool
 *       `relayhall_knowledge_access_get` without `source` (detailed) and the CLI
 *       `relayhall knowledge-access --json` without a source id return one
 *       identical body;
 *   (X) no body on any plane carries a credential reference or an endpoint.
 *
 * DESTRUCTIVE: writes principals, sessions, services, descriptor versions,
 * grants, access profiles, Projects, Groups, compartment rows, audit rows and
 * approvals. It refuses any deployment database and any non-local host, and
 * FAILS - never skips - without a disposable one.
 * `npm run test:knowledge-source-access` runs it; the CI full tier runs it
 * against its `services: postgres` block.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the sources-I-can-use view is measured over stored grant, profile, '
    + 'compartment and audit rows, so this suite never skips. Load database/init.sql into a disposable database, run '
    + 'npm run migrate, and point RELAYHALL_TEST_DB_URL at it.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('The sources-I-can-use suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `sources-usable-suite-${crypto.randomBytes(16).toString('hex')}`;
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
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const { insertGroupRow } = require('./support/groupRows');

jest.setTimeout(240_000);

const SYSTEM_ACTOR = { handle: 'sources-usable-suite', authMethod: 'system' as const };
const CLI_PATH = path.resolve(__dirname, '../../../cli/relayhall');
const REASON = 'The work on this card needs these notes to be readable.';
const HOUR = 3600 * 1000;

let server: http.Server;
let origin: string;
let cliHome: string;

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

interface Caller { label: string; accountId: string; principalId: string; token?: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, routePath: string, method = 'GET', body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method, headers: { 'Content-Type': 'application/json', ...who.headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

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
/** A work-plane tools/call, by a credential that compiled its session brief first. */
async function workMcp(who: Caller, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  if (!bootstrapped.has(who.token!)) {
    const brief = await rawMcp(who, 'relayhall_brief_compile', { session: true });
    expect({ who: who.label, bootstrap: brief.isError ? brief.text : 'ok' }).toEqual({ who: who.label, bootstrap: 'ok' });
    bootstrapped.add(who.token!);
  }
  return rawMcp(who, name, args);
}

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

/** The answer without the root untrusted-data marker MCP adds. */
function unmarked(envelope: any): unknown {
  const { __relayhall_untrusted_fields: marker, ...rest } = envelope ?? {};
  void marker;
  return rest;
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

async function makeAccount(label: string, role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ksu-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

const CONNECTOR_SCOPES = ['projects:read', 'knowledge-contents:read', 'services:read', 'principals:read', 'tasks:read'];

async function connectorOf(label: string, accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'sources usable suite connector', $3::jsonb) RETURNING id`,
    [`ksu-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes: CONNECTOR_SCOPES, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function agentOf(label: string, connector: Caller): Promise<Caller> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`ksu-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`ksu-${label}-${tag()}`, connector.principalId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes: CONNECTOR_SCOPES, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId: connector.accountId, principalId, token: issued.fullKey, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

const SECRET_MARKERS: string[] = [];

async function makeSource(slug: string): Promise<string> {
  const endpoint = `https://${slug}.example.org/knowledge`;
  const credentialRef = `knowledge-source/${slug}-${tag()}`;
  SECRET_MARKERS.push(endpoint, credentialRef);
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks, knowledge_relevant_groups,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'a source for the usable suite', 'service', 'published', 'direct', $2, $3, 'asserted', 'pairwise',
             '{}'::text[], '{}'::text[], $4, 1)
     RETURNING id`,
    [slug, `${endpoint}/search`, `${endpoint}/get`, credentialRef]);
  const id = String(service.rows[0].id);
  const descriptor = {
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
      compartment_mode: 'dynamic-opaque', categories: ['notes'],
    },
  };
  await pool.query(
    `INSERT INTO service_descriptor_versions (service_id, version, descriptor, content_hash) VALUES ($1, 1, $2::jsonb, $3)`,
    [id, JSON.stringify(descriptor), sha256(JSON.stringify(descriptor))]);
  return id;
}

async function grantRead(accountId: string, serviceId: string): Promise<void> {
  await pool.query(
    `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, expires_at)
     VALUES ('principal', $1, 'service', $2, 'read', now() + interval '30 days')`, [accountId, serviceId]);
}

async function assignRule(accountId: string, ids: string[]): Promise<void> {
  const profile = await pool.query('INSERT INTO access_profiles (name, description) VALUES ($1, $2) RETURNING id',
    [`ksu-service-${tag()}`, 'sources usable suite']);
  const profileId = String(profile.rows[0].id);
  const version = await pool.query(
    'INSERT INTO access_profile_versions (profile_id, version_number) VALUES ($1, 1) RETURNING id', [profileId]);
  const versionId = String(version.rows[0].id);
  await pool.query(
    `INSERT INTO access_profile_rules (version_id, resource_type, selector_form, selector_ids, verbs)
     VALUES ($1, 'service', 'exact', $2::uuid[], ARRAY['read']::text[])`, [versionId, ids]);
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

async function compartment(source: string, project: string, subjectType: 'user' | 'group', subject: string): Promise<void> {
  await pool.query(
    `INSERT INTO knowledge_compartment_grants (source_id, project_id, subject_type, subject_id, operation, consent_ref, added_by, expires_at)
     VALUES ($1, $2, $3, $4, 'read', $5, 'system', now() + interval '30 days')`,
    [source, project, subjectType, subject, `consent-${tag()}`]);
}

async function searched(callerId: string, source: string, times: number): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await pool.query(
      `INSERT INTO knowledge_search_audit (audit_ref, occurred_at, caller_principal_id, caller_credential_id, query_text, kinds, fanout)
       VALUES ($1, $2, $3, NULL, $4, ARRAY['docs']::text[], $5::jsonb)`,
      [`ksu-${tag()}`, new Date(Date.now() - HOUR), callerId, `ksu query ${tag()}`,
        JSON.stringify([{ sourceId: source, sourceSlug: 'x', outcome: 'answered', resultCount: 1 }])]);
  }
}

// ── fixtures ──

let S_BOARD: string | null = null;
let S_GRANT: string;
let S_SELECTOR: string;
let S_OUTSIDE: string;
let S_REQUEST: string;
let S_REQUEST_BEARER: string;
let S_REQUEST_MCP: string;
let S_REQUEST_CLI: string;
let S_PLAIN: string;
let P_OWN: string;
let P_OTHER: string;
let P_HIDDEN: string;
let P_HIDDEN_NAME: string;
let P_FILER_A: string;
let P_FILER_B: string;
let P_FILER_C: string;
let P_FILER_D: string;
let GROUP: string;
let READER: Caller;
let READER_CONNECTOR: Caller;
let OTHER: Caller;
let NOBODY: Caller;
let NOBODY_CONNECTOR: Caller;
let ADMIN: Caller;
let ADMIN_CONNECTOR: Caller;
let FILER_CONNECTOR: Caller;
let FILER_AGENT: Caller;
const UNKNOWN = '6b0e7d1c-0000-4000-8000-00000000c0de';

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);
  cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ksu-cli-home-'));

  const readerId = await makeAccount('reader', 'user');
  const otherId = await makeAccount('other', 'user');
  const nobodyId = await makeAccount('nobody', 'user');
  const adminId = await makeAccount('admin', 'admin');
  const filerId = await makeAccount('filer', 'user');

  const boardRow = await pool.query(`SELECT id::text AS id FROM services WHERE slug = 'board' AND status = 'published' LIMIT 1`);
  S_BOARD = boardRow.rows[0]?.id ? String(boardRow.rows[0].id) : null;
  S_GRANT = await makeSource(`ksu-grant-${tag()}`);
  S_SELECTOR = await makeSource(`ksu-selector-${tag()}`);
  S_OUTSIDE = await makeSource(`ksu-outside-${tag()}`);
  S_REQUEST = await makeSource(`ksu-request-${tag()}`);
  S_REQUEST_BEARER = await makeSource(`ksu-request-bearer-${tag()}`);
  S_REQUEST_MCP = await makeSource(`ksu-request-mcp-${tag()}`);
  S_REQUEST_CLI = await makeSource(`ksu-request-cli-${tag()}`);
  // A Service that is no knowledge source: no endpoint, no descriptor block.
  S_PLAIN = String((await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode)
     VALUES ($1, $1, 'not a knowledge source', 'service', 'published', 'direct') RETURNING id`,
    [`ksu-plain-${tag()}`])).rows[0].id);

  await grantRead(readerId, S_GRANT);
  await assignRule(readerId, [S_SELECTOR]);
  await grantRead(otherId, S_GRANT);
  await grantRead(otherId, S_OUTSIDE);
  await grantRead(filerId, S_GRANT);

  P_OWN = await makeProject('ksu-own', readerId);
  P_OTHER = await makeProject('ksu-other', readerId);
  P_HIDDEN = await makeProject('ksu-hidden', otherId);
  P_FILER_A = await makeProject('ksu-filer-a', filerId);
  P_FILER_B = await makeProject('ksu-filer-b', filerId);
  P_FILER_C = await makeProject('ksu-filer-c', filerId);
  P_FILER_D = await makeProject('ksu-filer-d', filerId);
  P_HIDDEN_NAME = String((await pool.query('SELECT name FROM projects WHERE id = $1', [P_HIDDEN])).rows[0].name);
  GROUP = await insertGroupRow(pool, { name: `ksu-group-${tag()}` });
  await pool.query(`INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`, [GROUP, readerId]);

  await compartment(S_GRANT, P_OWN, 'user', readerId);
  await compartment(S_GRANT, P_OWN, 'group', GROUP);
  // A row on a Project the reader cannot read: never named to the reader.
  await compartment(S_GRANT, P_HIDDEN, 'user', readerId);
  // Another Account's row: never the reader's reason.
  await compartment(S_GRANT, P_OTHER, 'user', otherId);

  recordLifecycleSelection({
    enabled: true, sourceId: S_GRANT, sourceConfigVersion: 'v1', expectedServiceRevision: 'r', issuer: 'core', actorRef: 'core',
    accountIds: [readerId, filerId], projectIds: [P_OWN, P_OTHER, P_FILER_A, P_FILER_B, P_FILER_C, P_FILER_D], projectGrants: [], personalConsents: [],
    keyRef: 'file:/nonexistent', kid: 'k', outputPath: '/nonexistent/a', generationPath: '/nonexistent/b',
  });

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  READER = await sessionFor('reader', readerId);
  READER_CONNECTOR = await connectorOf('reader-connector', readerId);
  OTHER = await sessionFor('other', otherId);
  NOBODY = await sessionFor('nobody', nobodyId);
  NOBODY_CONNECTOR = await connectorOf('nobody-connector', nobodyId);
  ADMIN = await sessionFor('admin', adminId);
  ADMIN_CONNECTOR = await connectorOf('admin-connector', adminId);
  FILER_CONNECTOR = await connectorOf('filer-connector', filerId);
  FILER_AGENT = await agentOf('filer-agent', FILER_CONNECTOR);

  // Own searches: the reader's Account 2, its Connector 1, another Account 3.
  await searched(readerId, S_GRANT, 2);
  await searched(READER_CONNECTOR.principalId, S_GRANT, 1);
  await searched(otherId, S_GRANT, 3);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  if (cliHome) fs.rmSync(cliHome, { recursive: true, force: true });
});

/** The view's body with each status's `windowStart` (the read's own clock) taken out, so two reads compare. */
function steady(body: any): any {
  const ownSearches: Record<string, unknown> = {};
  for (const [id, status] of Object.entries(body?.ownSearches ?? {})) {
    if (status && typeof status === 'object') {
      const { windowStart: clock, ...rest } = status as Record<string, unknown>;
      void clock;
      ownSearches[id] = rest;
    } else ownSearches[id] = status;
  }
  return { ...body, ownSearches };
}

const ids = (answer: Answer): string[] => (answer.json?.sources ?? []).map((source: any) => String(source.id)).sort();
const why = (answer: Answer, id: string): unknown => (answer.json?.sources ?? []).find((source: any) => source.id === id)?.usableBecause;

describe('(S) the set is the caller\'s own GET /knowledge-sources set', () => {
  it('lists the reader\'s two sources and never the outside one', async () => {
    const listed = await call(READER, '/knowledge-sources');
    expect(listed.status).toBe(200);
    expect(ids(listed)).toEqual([S_GRANT, S_SELECTOR, ...(S_BOARD ? [S_BOARD] : [])].sort());
    expect(listed.text).not.toContain(S_OUTSIDE);
  });

  it('answers an outside source exactly as an unknown id on the status and Access reads, for a session and a bearer', async () => {
    for (const who of [READER, READER_CONNECTOR]) {
      for (const read of ['/knowledge-source-status', '/knowledge-source-access']) {
        const outside = await call(who, `${read}/${S_OUTSIDE}`);
        const unknown = await call(who, `${read}/${UNKNOWN}`);
        expect({ who: who.label, read, status: outside.status }).toEqual({ who: who.label, read, status: 404 });
        expect(outside.text).toBe(unknown.text);
      }
    }
  });

  it('gives a caller with no grant an empty set that names no registered source, on REST, MCP and the CLI', async () => {
    const rest = await call(NOBODY, '/knowledge-sources');
    expect(rest.status).toBe(200);
    expect(rest.json.sources).toEqual([]);
    const tool = await rawMcp(NOBODY_CONNECTOR, 'relayhall_knowledge_access_get', { response_format: 'detailed' });
    expect(tool.isError).toBe(false);
    expect(unmarked(JSON.parse(tool.text))).toEqual({ sources: [], ownSearches: {} });
    const text = await rawMcp(NOBODY_CONNECTOR, 'relayhall_knowledge_access_get', {});
    expect(text.text).toContain('sources you can use: none');
    const command = await cli(NOBODY_CONNECTOR.token!, ['knowledge-access', '--json']);
    expect(command.code).toBe(0);
    expect(JSON.parse(command.stdout)).toEqual({ sources: [], ownSearches: {} });
    for (const body of [rest.text, tool.text, text.text, command.stdout]) {
      for (const source of [S_GRANT, S_SELECTOR, S_OUTSIDE, S_REQUEST]) expect(body).not.toContain(source);
      expect(body).not.toContain('ksu-');
    }
  });

  it('answers an outside source as not found on MCP and the CLI as well', async () => {
    const outside = await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', { source: S_OUTSIDE });
    const unknown = await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', { source: UNKNOWN });
    expect(outside.isError).toBe(true);
    expect(outside.text.replace(S_OUTSIDE, '<id>')).toBe(unknown.text.replace(UNKNOWN, '<id>'));
    const listed = await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', {});
    expect(listed.text).not.toContain(S_OUTSIDE);
    const command = await cli(READER_CONNECTOR.token!, ['knowledge-access', S_OUTSIDE, '--json']);
    expect(command.code).not.toBe(0);
    expect(`${command.stdout}${command.stderr}`).toContain('KNOWLEDGE_SOURCE_NOT_FOUND');
  });
});

describe('(W) each source says why it is usable', () => {
  it('names the grant, the selector and the reader\'s own compartment rows, never a Project it cannot read', async () => {
    const listed = await call(READER, '/knowledge-sources');
    expect(why(listed, S_GRANT)).toEqual([
      { basis: 'grant' },
      expect.objectContaining({ basis: 'project', projectId: P_OTHER }),
      expect.objectContaining({ basis: 'project', projectId: P_OWN }),
      expect.objectContaining({ basis: 'compartment', projectId: P_OWN, operation: 'read', via: 'account' }),
      expect.objectContaining({ basis: 'compartment', projectId: P_OWN, operation: 'read', via: 'group' }),
    ]);
    expect(why(listed, S_SELECTOR)).toEqual([{ basis: 'selector' }]);
    expect(listed.text).not.toContain(P_HIDDEN);
    expect(listed.text).not.toContain(P_HIDDEN_NAME);
  });

  it('gives the Connector the reasons of its own chain', async () => {
    const listed = await call(READER_CONNECTOR, '/knowledge-sources');
    expect(ids(listed)).toEqual([S_GRANT, S_SELECTOR, ...(S_BOARD ? [S_BOARD] : [])].sort());
    expect((why(listed, S_GRANT) as any[]).map((reason) => reason.basis)).toEqual(['grant', 'project', 'project', 'compartment', 'compartment']);
    expect(why(listed, S_SELECTOR)).toEqual([{ basis: 'selector' }]);
  });

  it('says root for a root session and administrator for an administrator Account\'s Connector', async () => {
    const root = await call(ADMIN, '/knowledge-sources');
    expect(ids(root)).toEqual(expect.arrayContaining([S_GRANT, S_SELECTOR, S_OUTSIDE, S_REQUEST]));
    for (const id of [S_GRANT, S_OUTSIDE]) expect(why(root, id)).toEqual([{ basis: 'root' }]);
    const connector = await call(ADMIN_CONNECTOR, '/knowledge-sources');
    expect(ids(connector)).toEqual(expect.arrayContaining([S_GRANT, S_OUTSIDE]));
    for (const id of [S_GRANT, S_OUTSIDE]) expect(why(connector, id)).toEqual([{ basis: 'administrator' }]);
  });
});

describe('(O) the own-searches line is the caller\'s own', () => {
  it('counts the Account with its own Connector for the session, the Connector alone for its bearer, never another Account', async () => {
    const session = await call(READER, `/knowledge-source-status/${S_GRANT}`);
    expect(session.status).toBe(200);
    expect(session.json.audience).toBe('own');
    expect(session.json.reached.searches).toBe(3);
    const bearer = await call(READER_CONNECTOR, `/knowledge-source-status/${S_GRANT}`);
    expect(bearer.json.reached.searches).toBe(1);
    const other = await call(OTHER, `/knowledge-source-status/${S_GRANT}`);
    expect(other.json.reached.searches).toBe(3);
    const tool = JSON.parse((await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', { response_format: 'detailed' })).text);
    expect(tool.ownSearches[S_GRANT].reached.searches).toBe(1);
    expect(tool.ownSearches[S_SELECTOR].reached.searches).toBe(0);
  });
});

describe('(P) the planes agree on one body', () => {
  it('the bearer\'s REST reads, the MCP tool without source and the CLI without a source id are identical', async () => {
    const listed = await call(READER_CONNECTOR, '/knowledge-sources');
    const ownSearches: Record<string, unknown> = {};
    for (const id of ids(listed)) ownSearches[id] = (await call(READER_CONNECTOR, `/knowledge-source-status/${id}`)).json;
    const rest = { sources: listed.json.sources, ownSearches };
    const tool = await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', { response_format: 'detailed' });
    expect(tool.isError).toBe(false);
    expect(steady(unmarked(JSON.parse(tool.text)))).toEqual(steady(rest));
    const command = await cli(READER_CONNECTOR.token!, ['knowledge-access', '--json']);
    expect(command.code).toBe(0);
    expect(steady(JSON.parse(command.stdout))).toEqual(steady(rest));
  });

  it('the concise MCP and CLI answers carry the why and the own-searches lines', async () => {
    const tool = await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', {});
    expect(tool.text).toContain('why: an access grant on this source');
    expect(tool.text).toContain('why: an access profile whose selector covers this source');
    expect(tool.text).toMatch(/your searches, last 7 days: reached 1, failed 0, refused for you 0/);
    const command = await cli(READER_CONNECTOR.token!, ['knowledge-access']);
    expect(command.code).toBe(0);
    expect(command.stdout).toContain('an access grant on this source');
    expect(command.stdout).toContain('an access profile whose selector covers this source');
    expect(command.stdout).toMatch(/Your searches, last 7 days: reached 1, failed 0, refused for you 0/);
  });
});

describe('(R) Request access files the existing change kinds through the existing doors', () => {
  const target = async (approvalId: string): Promise<{ kind: string; target_type: string; status: string }> =>
    (await pool.query('SELECT kind, target_type, status FROM approvals WHERE id = $1', [approvalId])).rows[0];

  it('a session files a knowledge.compartment change on a usable source', async () => {
    const filed = await call(READER, '/approvals/requests', 'POST', {
      targetType: 'knowledge.compartment', change: { sourceId: S_GRANT, operation: 'read', projectIds: [P_OTHER] }, reason: REASON,
    });
    expect(filed.status).toBe(202);
    expect(await target(filed.json.approval.id)).toEqual({ kind: 'change', target_type: 'knowledge.compartment', status: 'pending' });
  });

  const readRow = (source: string) => ({ rules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [source], verbs: ['read'] }] });

  it('a grant.rows read on a knowledge source outside the filer\'s set files pending on the dashboard door, REST, MCP and the CLI', async () => {
    // The dashboard dialog's door: a session on POST /approvals/requests.
    const session = await call(NOBODY, '/approvals/requests', 'POST', { targetType: 'grant.rows', change: readRow(S_REQUEST), reason: REASON });
    expect({ status: session.status, code: session.json?.code }).toEqual({ status: 202, code: undefined });
    // REST: the bearer door.
    const bearer = await call(NOBODY_CONNECTOR, '/delegation/access-requests', 'POST',
      { kind: 'change', targetType: 'grant.rows', change: readRow(S_REQUEST_BEARER), reason: REASON });
    expect({ status: bearer.status, code: bearer.json?.code }).toEqual({ status: 202, code: undefined });
    // MCP.
    const tool = await workMcp(NOBODY_CONNECTOR, 'relayhall_access_request',
      { action: 'file', kind: 'change', targetType: 'grant.rows', change: readRow(S_REQUEST_MCP), reason: REASON });
    expect(tool.isError ? tool.text : 'filed').toBe('filed');
    // The CLI.
    const changeFile = path.join(cliHome, 'grant-rows-read.json');
    fs.writeFileSync(changeFile, JSON.stringify(readRow(S_REQUEST_CLI)));
    const command = await cli(NOBODY_CONNECTOR.token!,
      ['access-request', 'file', '--kind', 'change', '--target-type', 'grant.rows', '--change-file', changeFile, '--reason', REASON]);
    expect({ code: command.code, stderr: command.stderr }).toEqual({ code: 0, stderr: '' });
    const approvalIds = [session.json.approval.id, bearer.json.approval.id, JSON.parse(tool.text).approval.id,
      JSON.parse(command.stdout).approval.id];
    for (const approvalId of approvalIds) {
      expect(await target(approvalId)).toEqual({ kind: 'change', target_type: 'grant.rows', status: 'pending' });
    }
    // Each request names the one source it asks for, and filing grants nothing.
    const sources = [S_REQUEST, S_REQUEST_BEARER, S_REQUEST_MCP, S_REQUEST_CLI];
    for (const [index, approvalId] of approvalIds.entries()) {
      const stored = String((await pool.query('SELECT row_to_json(a)::text AS row FROM approvals a WHERE id = $1', [approvalId])).rows[0].row);
      expect(sources.filter((source) => stored.includes(source))).toEqual([sources[index]]);
    }
    expect((await call(NOBODY, '/knowledge-sources')).json.sources).toEqual([]);
  });

  it('a source already in the grantee\'s set (a grant, a selector, root) is ALREADY_HELD on every door', async () => {
    const answers = [
      await call(READER, '/approvals/requests', 'POST', { targetType: 'grant.rows', change: readRow(S_GRANT), reason: REASON }),
      await call(READER, '/approvals/requests', 'POST', { targetType: 'grant.rows', change: readRow(S_SELECTOR), reason: REASON }),
      await call(READER_CONNECTOR, '/delegation/access-requests', 'POST',
        { kind: 'change', targetType: 'grant.rows', change: readRow(S_SELECTOR), reason: REASON }),
      await call(ADMIN, '/approvals/requests', 'POST', { targetType: 'grant.rows', change: readRow(S_OUTSIDE), reason: REASON }),
    ];
    for (const answer of answers) expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 409, code: 'ALREADY_HELD' });
    const tool = await workMcp(READER_CONNECTOR, 'relayhall_access_request',
      { action: 'file', kind: 'change', targetType: 'grant.rows', change: readRow(S_GRANT), reason: REASON });
    expect({ isError: tool.isError, held: tool.text.includes('ALREADY_HELD') }).toEqual({ isError: true, held: true });
    // Only the read verb asks the knowledge set: a verb the read grant does not
    // confer is not held, exactly as before.
    const use = await call(READER, '/approvals/requests', 'POST', {
      targetType: 'grant.rows', change: { rules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [S_GRANT], verbs: ['use'] }] }, reason: REASON,
    });
    expect({ status: use.status, code: use.json?.code }).toEqual({ status: 202, code: undefined });
  });

  it('a Service that is no knowledge source keeps the point-read answer: ALREADY_HELD on the session and bearer doors alike', async () => {
    const session = await call(NOBODY, '/approvals/requests', 'POST', { targetType: 'grant.rows', change: readRow(S_PLAIN), reason: REASON });
    const bearer = await call(NOBODY_CONNECTOR, '/delegation/access-requests', 'POST',
      { kind: 'change', targetType: 'grant.rows', change: readRow(S_PLAIN), reason: REASON });
    for (const answer of [session, bearer]) {
      expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 409, code: 'ALREADY_HELD' });
      expect(answer.json.message).toContain(`service ${S_PLAIN}`);
    }
  });

  it('filing on a source outside the filer\'s set tells her nothing about it: another Account\'s grant does not change the answer', async () => {
    // S_OUTSIDE is held by another Account; to the filer it answers exactly as
    // a source no one holds did, and the 202 carries nothing of the source.
    const outside = await call(NOBODY, '/approvals/requests', 'POST', { targetType: 'grant.rows', change: readRow(S_OUTSIDE), reason: REASON });
    expect({ status: outside.status, code: outside.json?.code }).toEqual({ status: 202, code: undefined });
    expect(await target(outside.json.approval.id)).toEqual({ kind: 'change', target_type: 'grant.rows', status: 'pending' });
    const slug = String((await pool.query('SELECT slug FROM services WHERE id = $1', [S_OUTSIDE])).rows[0].slug);
    expect(outside.text).not.toContain(slug);
    expect(outside.text).not.toContain('a source for the usable suite');
    expect(outside.text).not.toContain(OTHER.accountId);
    // Her own set is unchanged: the source stays absent and its reads 404.
    expect((await call(NOBODY, '/knowledge-sources')).json.sources).toEqual([]);
    expect((await call(NOBODY_CONNECTOR, `/knowledge-source-status/${S_OUTSIDE}`)).status).toBe(404);
  });

  it('a Connector files the compartment change on REST and on MCP alike, and so does an Agent under it', async () => {
    const compartmentOn = (project: string) => ({ sourceId: S_GRANT, operation: 'read', projectIds: [project] });
    const rest = await call(FILER_CONNECTOR, '/delegation/access-requests', 'POST', {
      kind: 'change', targetType: 'knowledge.compartment', change: compartmentOn(P_FILER_A), reason: REASON,
    });
    expect({ status: rest.status, code: rest.json?.code }).toEqual({ status: 202, code: undefined });
    expect(await target(rest.json.approval.id)).toEqual({ kind: 'change', target_type: 'knowledge.compartment', status: 'pending' });
    const tool = await workMcp(FILER_CONNECTOR, 'relayhall_access_request', {
      action: 'file', kind: 'change', targetType: 'knowledge.compartment', change: compartmentOn(P_FILER_B), reason: REASON,
    });
    expect(tool.isError ? tool.text : 'filed').toBe('filed');
    expect(await target(JSON.parse(tool.text).approval.id)).toEqual({ kind: 'change', target_type: 'knowledge.compartment', status: 'pending' });

    const agentRest = await call(FILER_AGENT, '/delegation/access-requests', 'POST', {
      kind: 'change', targetType: 'knowledge.compartment', change: compartmentOn(P_FILER_C), reason: REASON,
    });
    const agentTool = await workMcp(FILER_AGENT, 'relayhall_access_request', {
      action: 'file', kind: 'change', targetType: 'knowledge.compartment', change: compartmentOn(P_FILER_D), reason: REASON,
    });
    // The Agent files through the existing door exactly as before: the tool says what REST says.
    expect({ rest: agentRest.status, code: agentRest.json?.code, tool: agentTool.isError ? agentTool.text : 'filed' })
      .toEqual({ rest: 202, code: undefined, tool: 'filed' });
    expect(await target(agentRest.json.approval.id)).toEqual({ kind: 'change', target_type: 'knowledge.compartment', status: 'pending' });
    expect(await target(JSON.parse(agentTool.text).approval.id)).toEqual({ kind: 'change', target_type: 'knowledge.compartment', status: 'pending' });
  });
});

describe('(X) no secret on any plane', () => {
  it('carries no endpoint and no credential reference in a REST, MCP or CLI body', async () => {
    const bodies = [
      (await call(READER, '/knowledge-sources')).text,
      (await call(ADMIN, '/knowledge-sources')).text,
      (await call(READER_CONNECTOR, '/knowledge-sources')).text,
      (await rawMcp(READER_CONNECTOR, 'relayhall_knowledge_access_get', { response_format: 'detailed' })).text,
      (await rawMcp(ADMIN_CONNECTOR, 'relayhall_knowledge_access_get', {})).text,
      (await cli(READER_CONNECTOR.token!, ['knowledge-access'])).stdout,
      (await cli(READER_CONNECTOR.token!, ['knowledge-access', '--json'])).stdout,
    ];
    for (const body of bodies) {
      for (const marker of SECRET_MARKERS) expect(body).not.toContain(marker);
      expect(body).not.toContain(READER_CONNECTOR.token!);
    }
  });
});
