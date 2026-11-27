/**
 * F14 Knowledge pages, slice F14-3c (design ratified as E497, sections 3.1 and
 * 3.4): the status panel's recorded figures, GET /knowledge-source-statistics,
 * over a REAL PostgreSQL and the PRODUCTION routers and middleware.
 *
 * It measures, on stored audit rows:
 *
 *   (G) the gates: the services:read ceiling refuses a Connector
 *       without it; the legacy API key is refused; root and an administrator
 *       session read the estate; a root bearer and an administrator's Connector
 *       read only their OWN principal's rows, never the estate;
 *   (E) the estate figures per source, by the outcome classes of design section
 *       3.1, and the share reached with a refusal outside it;
 *   (O) the OWN arm: a session reads its Account's rows AND those of the
 *       Account's own Connectors and Agents (owner ruling E563), a Connector or
 *       Agent its own principal's rows only (not its Account's or parent's), a
 *       SECOND Account's searches and its Connector's never change them, and no
 *       request parameter widens them;
 *   (S) the Account subtree: a search by an Account's Connector, by an Agent
 *       under that Connector and by an Agent directly under the Account each
 *       move the Account's view and only their own principal's; the walk starts
 *       only at a parentless Account; a disabled Agent's and a terminated
 *       Connector's past searches stay in the Account's view (owner ruling E575);
 *       only Connectors and Agents are the Account's own (owner ruling E577): a
 *       person's row under the Account is not counted, a disabled Connector's is;
 *   (D) queries per UTC day: a search is one query whatever it fanned out to, a
 *       row a minute inside the window's first midnight counts on that day, a
 *       row a minute before it does not;
 *   (N) a source outside the caller's own set is absent from its answer;
 *   (A) aggregates only: seeded query text, audit references, credential ids,
 *       compartments and result counts appear nowhere in any answer;
 *   (K) a Connector holding services:read but not knowledge-contents:read
 *       gets its own queries per day and no source, as its own source list
 *       refuses it; (R) an Agent reads its own rows, never its parent
 *       Connector's; a row dated in the future is counted nowhere;
 *   (M) REST and the MCP tool relayhall_knowledge_statistics_get agree for a
 *       Connector; an administrator's Connector never reads the estate over MCP;
 *       the ceiling refuses alike;
 *   (I) no migration.
 *
 * DESTRUCTIVE: writes principals, sessions, services, descriptor versions,
 * access profiles and knowledge audit rows (append-only, so the estate figures
 * of the suite's own NEW sources are exact, and the estate query counts are
 * measured as a difference). It refuses any deployment database and any
 * non-local host, and FAILS - never skips - without a disposable one.
 * `npm run test:knowledge-statistics` runs it; the CI full tier runs it against
 * its `services: postgres` block.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the recorded figures are measured over stored source, grant and audit '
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
  throw new Error('The knowledge statistics suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `statistics-suite-${crypto.randomBytes(16).toString('hex')}`;
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 29).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { principalService } = require('../services/PrincipalService');
const { readKnowledgeStatistics } = require('../services/KnowledgeStatistics');
const jwt = require('jsonwebtoken');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(240_000);

const STATISTICS = '/knowledge-source-statistics';
const SYSTEM_ACTOR = { handle: 'knowledge-statistics-suite', authMethod: 'system' as const };
const LEAK_QUERY = `LEAK-QUERY-${crypto.randomBytes(6).toString('hex')}`;
const LEAK_REF_PREFIX = `ka_LEAK${crypto.randomBytes(6).toString('hex')}`;
const LEAK_CREDENTIAL = crypto.randomUUID();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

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

interface Caller { label: string; accountId: string; principalId: string; headers: Record<string, string> }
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

async function makeAccount(label: string, role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`kst-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, principalId: accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorOf(label: string, accountId: string, scopes: string[]): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'statistics suite connector', $3::jsonb) RETURNING id`,
    [`kst-${label}-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

/** The CLI login of an Account: the dashboard JWT `relayhall login` caches (a login-session kind). */
async function cliLoginFor(label: string, accountId: string): Promise<Caller> {
  const row = await pool.query('SELECT handle FROM principals WHERE id = $1', [accountId]);
  const token = jwt.sign({ v: 2, sub: accountId, handle: String(row.rows[0].handle), kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '30m' });
  return { label, accountId, principalId: accountId, headers: { Authorization: `Bearer ${token}` } };
}

/** An Agent bound to a Task under `connector` (or directly under a human Account), with its scopes and objects (own and parent). */
async function agentOf(connector: Caller): Promise<Caller> {
  const task = await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`kst-agent-task-${tag()}`]);
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression)
     VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb) RETURNING id`,
    [`kst-agent-${tag()}`, connector.principalId, String(task.rows[0].id), JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes: ['knowledge-contents:read', 'services:read'], transport: 'any' }, SYSTEM_ACTOR);
  return { label: 'agent', accountId: connector.accountId, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function rootBearer(): Promise<Caller> {
  const holder = await makeAccount('root-holder', 'user');
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
     VALUES ('service', $1, $1, 'active', 'user', $2) RETURNING id`, [`kst-bearer-${tag()}`, holder]);
  const bearerId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: bearerId, scopes: ['principals:read'], label: 'kst', transport: 'api' });
  await pool.query('UPDATE principals SET parent_principal_id = NULL WHERE id = $1', [bearerId]);
  await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [issued.credentialId, JSON.stringify(['root'])]);
  principalService.invalidatePrincipals([bearerId]);
  return { label: 'root-bearer', accountId: bearerId, principalId: bearerId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function makeSource(slug: string): Promise<string> {
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'a source for the statistics suite', 'service', 'published', 'direct', $2, $3, 'asserted', 'pairwise', '{}'::text[], $4, 1)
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
    [`kst-sources-${tag()}`, 'knowledge statistics suite']);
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

// ── stored audit rows ──

interface Entry { source: string; outcome: string; invalid?: boolean }
type Fixture =
  | { kind: 'search'; caller: string; at: Date; entries: Entry[] }
  | { kind: 'get'; caller: string; at: Date; source: string; outcome: string };

async function seed(rows: Fixture[]): Promise<void> {
  for (const row of rows) {
    if (row.kind === 'search') {
      const fanout = row.entries.map((entry) => ({
        sourceId: entry.source, sourceSlug: 'x', outcome: entry.outcome, resultCount: 77, ...(entry.invalid ? { invalidResults: true } : {}),
      }));
      await pool.query(
        `INSERT INTO knowledge_search_audit (audit_ref, occurred_at, caller_principal_id, caller_credential_id, query_text, kinds, fanout)
         VALUES ($1, $2, $3, $4, $5, ARRAY['docs']::text[], $6::jsonb)`,
        [`${LEAK_REF_PREFIX}${tag()}`, row.at, row.caller, LEAK_CREDENTIAL, `${LEAK_QUERY} ${tag()}`, JSON.stringify(fanout)]);
    } else {
      await pool.query(
        `INSERT INTO knowledge_get_audit (occurred_at, caller_principal_id, caller_credential_id, source_id, compartment, ref_sha256, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [row.at, row.caller, LEAK_CREDENTIAL, row.source, `LEAK-COMPARTMENT-${tag()}`, sha256(`${LEAK_QUERY}${tag()}`), row.outcome]);
    }
  }
}

/** Midnight UTC of the window's first day, as the server computes it. */
function windowStart(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 6 * DAY;
}

// ── fixtures ──

let NOTES: string;
let PRIVATE: string;
let ADMIN: Caller;
let OPERATOR: Caller;
let EDITOR_A: Caller;
let EDITOR_B: Caller;
let A_CONNECTOR: Caller;
let ADMIN_CONNECTOR: Caller;
let NARROW_CONNECTOR: Caller;
/** A Connector of Account A holding services:read but NOT knowledge-contents:read (review round 1, B1). */
let SERVICES_ONLY: Caller;
/** An Agent under A's Connector (review round 1, M2). */
let AGENT: Caller;
let ROOT_BEARER: Caller;
/** Account B's Connector: another Account's principal, never in A's view (E563). */
let B_CONNECTOR: Caller;
/** An Agent directly under Account A (Account -> Agent, no Connector) (E563). */
let DIRECT_AGENT: Caller;
/** Every principal of Account A's own subtree, the Account first. */
let A_SUBTREE: string[] = [];
let B_SUBTREE: string[] = [];
const API_KEY: Caller = { label: 'api-key', accountId: '', principalId: '', headers: { 'x-api-key': process.env.RELAYHALL_API_KEY as string } };

let SEARCHES: Fixture[] = [];
let ESTATE_BEFORE: Answer;

const searchOf = (caller: string, at: Date, ...entries: Entry[]): Fixture => ({ kind: 'search', caller, at, entries });
const getOf = (caller: string, at: Date, source: string, outcome: string): Fixture => ({ kind: 'get', caller, at, source, outcome });

function fixtures(a: string, b: string, aConnector: string, adminConnector: string, notes: string, privateSource: string,
  agent: string, servicesOnly: string, bConnector: string, directAgent: string): Fixture[] {
  const recent = (minutes: number) => new Date(Date.now() - minutes * MINUTE);
  const start = windowStart();
  return [
    // Account A: a clean answer, an answer with dropped invalid results, a timeout, a source refusal, a skipped search (a query,
    // dialling nothing), a search of two sources, one a minute inside the window's first midnight, one a minute before it.
    searchOf(a, recent(1), { source: notes, outcome: 'answered' }),
    searchOf(a, recent(2), { source: notes, outcome: 'answered', invalid: true }),
    searchOf(a, recent(3), { source: notes, outcome: 'timedOut' }),
    searchOf(a, recent(4), { source: notes, outcome: 'refusedBySource' }),
    searchOf(a, recent(5), { source: notes, outcome: 'skipped' }),
    searchOf(a, recent(6), { source: notes, outcome: 'answered' }, { source: privateSource, outcome: 'unavailable' }),
    searchOf(a, new Date(start + MINUTE), { source: notes, outcome: 'answered' }),
    searchOf(a, new Date(start - MINUTE), { source: notes, outcome: 'answered' }),
    getOf(a, recent(1), notes, 'ok'),
    getOf(a, recent(2), notes, 'transport'),
    getOf(a, recent(3), notes, 'source_refused'),
    getOf(a, recent(4), notes, 'not_authorized'),
    getOf(a, recent(5), privateSource, 'ok'),
    getOf(a, new Date(start - MINUTE), notes, 'ok'),
    // Account B.
    searchOf(b, recent(1), { source: notes, outcome: 'answered' }),
    searchOf(b, recent(2), { source: notes, outcome: 'unavailable' }),
    getOf(b, recent(3), notes, 'ok'),
    // Account A's Connector: its own rows, never its Account's.
    searchOf(aConnector, recent(1), { source: notes, outcome: 'answered' }),
    searchOf(aConnector, recent(2), { source: notes, outcome: 'answered' }),
    getOf(aConnector, recent(3), notes, 'transport'),
    // An administrator's Connector.
    searchOf(adminConnector, recent(1), { source: notes, outcome: 'answered' }),
    // An Agent under A's Connector: its own rows, never its parent Connector's (and the Connector never counts the Agent's).
    searchOf(agent, recent(1), { source: notes, outcome: 'answered' }),
    getOf(agent, recent(2), notes, 'ok'),
    // The services:read-only Connector: one search of its own.
    searchOf(servicesOnly, recent(1), { source: notes, outcome: 'answered' }),
    // Account B's Connector: in B's view, never in A's.
    searchOf(bConnector, recent(1), { source: notes, outcome: 'answered' }),
    getOf(bConnector, recent(2), notes, 'ok'),
    // An Agent directly under Account A.
    searchOf(directAgent, recent(1), { source: notes, outcome: 'answered' }),
    // A row dated a day in the FUTURE: counted nowhere, neither per day nor per source.
    searchOf(a, new Date(Date.now() + 24 * 60 * MINUTE), { source: notes, outcome: 'answered' }),
    getOf(a, new Date(Date.now() + 24 * 60 * MINUTE), notes, 'ok'),
  ];
}

const dayOf = (at: Date) => at.toISOString().slice(0, 10);
/** The queries per day the stored searches of `callers` (one principal, or an Account's subtree) should give, inside the window. */
function expectedDays(callers: string | string[]): Record<string, number> {
  const set = new Set(Array.isArray(callers) ? callers : [callers]);
  const out: Record<string, number> = {};
  for (const row of SEARCHES) {
    if (row.kind !== 'search' || !set.has(row.caller) || row.at.getTime() < windowStart() || row.at.getTime() > Date.now()) continue;
    out[dayOf(row.at)] = (out[dayOf(row.at)] ?? 0) + 1;
  }
  return out;
}
const nonZeroDays = (answer: Answer): Record<string, number> =>
  Object.fromEntries((answer.json.days as Array<{ date: string; queries: number }>).filter((d) => d.queries > 0).map((d) => [d.date, d.queries]));
const totalQueries = (answer: Answer): number => (answer.json.days as Array<{ queries: number }>).reduce((n, d) => n + d.queries, 0);
const sourceOf = (answer: Answer, id: string) => (answer.json.sources as any[]).find((s) => s.sourceId === id);
const figures = (row: any) => ({
  reached: row.reached, sourceFailure: row.sourceFailure, refusedForCaller: row.refusedForCaller, shareReached: row.shareReached,
});

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);

  NOTES = await makeSource(`kst-notes-${tag()}`);
  PRIVATE = await makeSource(`kst-private-${tag()}`);
  const adminId = await makeAccount('admin', 'admin');
  const operatorId = await makeAccount('operator', 'operator');
  const a = await makeAccount('editor-a', 'user');
  const b = await makeAccount('editor-b', 'user');
  await assignServiceSelector(a, [NOTES, PRIVATE]);
  await assignServiceSelector(b, [NOTES]);

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  ADMIN = await sessionFor('admin', adminId);
  OPERATOR = await sessionFor('operator', operatorId);
  EDITOR_A = await sessionFor('editor-a', a);
  EDITOR_B = await sessionFor('editor-b', b);
  A_CONNECTOR = await connectorOf('a-connector', a, ['knowledge-contents:read', 'services:read']);
  ADMIN_CONNECTOR = await connectorOf('admin-connector', adminId, ['knowledge-contents:read', 'services:read']);
  NARROW_CONNECTOR = await connectorOf('narrow-connector', a, ['tasks:read']);
  SERVICES_ONLY = await connectorOf('services-only-connector', a, ['services:read']);
  AGENT = await agentOf(A_CONNECTOR);
  ROOT_BEARER = await rootBearer();
  B_CONNECTOR = await connectorOf('b-connector', b, ['knowledge-contents:read', 'services:read']);
  DIRECT_AGENT = await agentOf({ label: 'a', accountId: a, principalId: a, headers: {} });
  A_SUBTREE = [a, A_CONNECTOR.principalId, NARROW_CONNECTOR.principalId, SERVICES_ONLY.principalId, AGENT.principalId, DIRECT_AGENT.principalId];
  B_SUBTREE = [b, B_CONNECTOR.principalId];

  ESTATE_BEFORE = await call(OPERATOR, STATISTICS);
  SEARCHES = fixtures(a, b, A_CONNECTOR.principalId, ADMIN_CONNECTOR.principalId, NOTES, PRIVATE, AGENT.principalId, SERVICES_ONLY.principalId,
    B_CONNECTOR.principalId, DIRECT_AGENT.principalId);
  await seed(SEARCHES);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ═══════════ (G) the gates ═══════════

describe('(G) the gates', () => {
  it('refuses a Connector without services:read at the route ceiling, before the handler', async () => {
    const answer = await call(NARROW_CONNECTOR, STATISTICS);
    expect(answer.status).toBe(403);
    expect(answer.text).toMatch(/services:read/);
    expect(answer.text).not.toContain(NOTES);
  });

  it('refuses the legacy API key with the act code', async () => {
    const answer = await call(API_KEY, STATISTICS);
    expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 403, code: 'KNOWLEDGE_STATISTICS_REQUIRES_SESSION' });
  });

  it('lets an administrator and an operator session read the estate', async () => {
    for (const who of [ADMIN, OPERATOR]) {
      const answer = await call(who, STATISTICS);
      expect({ who: who.label, status: answer.status, audience: answer.json?.audience }).toEqual({ who: who.label, status: 200, audience: 'estate' });
    }
  });

  it("gives an administrator's Connector and a root bearer only their OWN principal's rows, never the estate", async () => {
    const adminConnector = await call(ADMIN_CONNECTOR, STATISTICS);
    expect({ status: adminConnector.status, audience: adminConnector.json?.audience }).toEqual({ status: 200, audience: 'own' });
    expect(nonZeroDays(adminConnector)).toEqual(expectedDays(ADMIN_CONNECTOR.principalId));
    for (const row of adminConnector.json.sources) {
      // Its one stored search, of NOTES, and nothing of anybody else's.
      expect({ id: row.sourceId, searches: row.reached.searches + row.sourceFailure.searches + row.refusedForCaller.searches,
        gets: row.reached.gets + row.sourceFailure.gets + row.refusedForCaller.gets })
        .toEqual({ id: row.sourceId, searches: row.sourceId === NOTES ? 1 : 0, gets: 0 });
    }
    const root = await call(ROOT_BEARER, STATISTICS);
    expect({ status: root.status, audience: root.json?.audience, queries: totalQueries(root) }).toEqual({ status: 200, audience: 'own', queries: 0 });
    // A root bearer lists every source (root is exempt from the selector), and has dialled none of them.
    expect(sourceOf(root, NOTES)).toBeDefined();
    for (const row of root.json.sources) expect(row.reached.searches + row.sourceFailure.searches + row.refusedForCaller.searches).toBe(0);
  });
});

// ═══════════ (E) the estate ═══════════

describe('(E) the estate figures an administrator reads', () => {
  it('folds every caller\'s rows of a source into the design classes, with the share reached outside the refusals', async () => {
    const answer = await call(OPERATOR, STATISTICS);
    // Searches: A 3 reached (two recent, one at the first midnight), 2 failed, 1 refused; B 1 and 1; A's Connector 2; the admin's
    // Connector 1; the Agent 1; the services:read-only Connector 1; B's Connector 1; the Agent directly under A 1. Gets: A ok,
    // transport, source_refused (not_authorized never dialled); B ok; A's Connector transport; the Agent ok; B's Connector ok.
    // A's future-dated search and get are counted nowhere.
    expect(figures(sourceOf(answer, NOTES))).toEqual({
      reached: { searches: 11, gets: 4 }, sourceFailure: { searches: 3, gets: 2 }, refusedForCaller: { searches: 1, gets: 1 },
      shareReached: Math.round((15 / 20) * 10_000) / 10_000,
    });
    expect(figures(sourceOf(answer, PRIVATE))).toEqual({
      reached: { searches: 0, gets: 1 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 }, shareReached: 0.5,
    });
  });

  it('counts each stored search inside the window once on its UTC day, whatever it fanned out to', async () => {
    const after = await call(OPERATOR, STATISTICS);
    const before = Object.fromEntries((ESTATE_BEFORE.json.days as Array<{ date: string; queries: number }>).map((d) => [d.date, d.queries]));
    const delta: Record<string, number> = {};
    for (const day of after.json.days as Array<{ date: string; queries: number }>) {
      const moved = day.queries - (before[day.date] ?? 0);
      if (moved) delta[day.date] = moved;
    }
    const expected: Record<string, number> = {};
    for (const caller of new Set(SEARCHES.map((row) => row.caller))) {
      for (const [date, n] of Object.entries(expectedDays(caller))) expected[date] = (expected[date] ?? 0) + n;
    }
    expect(delta).toEqual(expected);
  });
});

// ═══════════ (O) the own arm ═══════════

describe('(O) every other caller reads its OWN rows only', () => {
  it("Account A and Account B each read only their own and their own Connectors' and Agents' figures (E563), over their own sources", async () => {
    const a = await call(EDITOR_A, STATISTICS);
    const b = await call(EDITOR_B, STATISTICS);
    expect([a.json.audience, b.json.audience]).toEqual(['own', 'own']);
    // A: its own rows (3 reached, 2 failed, 1 refused searches; ok, transport, source_refused gets), its Connector's (2 reached
    // searches, a transport get), the Agent's under that Connector (a reached search, an ok get), the services:read-only
    // Connector's (a reached search) and the Agent's directly under A (a reached search). Never B's, never B's Connector's.
    expect(figures(sourceOf(a, NOTES))).toEqual({
      reached: { searches: 8, gets: 2 }, sourceFailure: { searches: 2, gets: 2 }, refusedForCaller: { searches: 1, gets: 1 },
      shareReached: Math.round((10 / 14) * 10_000) / 10_000,
    });
    expect(figures(sourceOf(a, PRIVATE))).toEqual({
      reached: { searches: 0, gets: 1 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 }, shareReached: 0.5,
    });
    // B: its own rows and its Connector's (a reached search, an ok get).
    expect(figures(sourceOf(b, NOTES))).toEqual({
      reached: { searches: 2, gets: 2 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 },
      shareReached: Math.round((4 / 5) * 10_000) / 10_000,
    });
    expect(nonZeroDays(a)).toEqual(expectedDays(A_SUBTREE));
    expect(nonZeroDays(b)).toEqual(expectedDays(B_SUBTREE));
  });

  it("gives a Connector its own principal's rows only, while its Account's view counts them (E563)", async () => {
    const connector = await call(A_CONNECTOR, STATISTICS);
    expect(connector.json.audience).toBe('own');
    expect(figures(sourceOf(connector, NOTES))).toEqual({
      reached: { searches: 2, gets: 0 }, sourceFailure: { searches: 0, gets: 1 }, refusedForCaller: { searches: 0, gets: 0 },
      shareReached: Math.round((2 / 3) * 10_000) / 10_000,
    });
    expect(nonZeroDays(connector)).toEqual(expectedDays(A_CONNECTOR.principalId));
    const account = await call(EDITOR_A, STATISTICS);
    expect(totalQueries(account)).toBe(Object.values(expectedDays(A_SUBTREE)).reduce((n, v) => n + v, 0));
    expect(totalQueries(account)).toBeGreaterThan(Object.values(expectedDays(EDITOR_A.accountId)).reduce((n, v) => n + v, 0));
  });

  it("never counts another Account's Connector in an Account's view, while that Account's own view does", async () => {
    const aBefore = await call(EDITOR_A, STATISTICS);
    const bBefore = await call(EDITOR_B, STATISTICS);
    const bConnectorBefore = await call(B_CONNECTOR, STATISTICS);
    await seed([searchOf(B_CONNECTOR.principalId, new Date(Date.now() - MINUTE / 5), { source: NOTES, outcome: 'answered' })]);
    const aAfter = await call(EDITOR_A, STATISTICS);
    expect({ days: aAfter.json.days, sources: aAfter.json.sources }).toEqual({ days: aBefore.json.days, sources: aBefore.json.sources });
    expect(totalQueries(await call(EDITOR_B, STATISTICS))).toBe(totalQueries(bBefore) + 1);
    expect(totalQueries(await call(B_CONNECTOR, STATISTICS))).toBe(totalQueries(bConnectorBefore) + 1);
  });

  it("a SECOND Account's searches never change an Account's figures, while the estate's move", async () => {
    const aBefore = await call(EDITOR_A, STATISTICS);
    const estateBefore = await call(OPERATOR, STATISTICS);
    await seed([
      searchOf(EDITOR_B.accountId, new Date(Date.now() - MINUTE / 2), { source: NOTES, outcome: 'answered' }),
      searchOf(EDITOR_B.accountId, new Date(Date.now() - MINUTE / 3), { source: NOTES, outcome: 'refusedBySource' }),
      getOf(EDITOR_B.accountId, new Date(Date.now() - MINUTE / 4), NOTES, 'source_response_invalid'),
    ]);
    const aAfter = await call(EDITOR_A, STATISTICS);
    const estateAfter = await call(OPERATOR, STATISTICS);
    expect({ days: aAfter.json.days, sources: aAfter.json.sources }).toEqual({ days: aBefore.json.days, sources: aBefore.json.sources });
    expect(totalQueries(estateAfter)).toBe(totalQueries(estateBefore) + 2);
    expect(sourceOf(estateAfter, NOTES).reached.searches).toBe(sourceOf(estateBefore, NOTES).reached.searches + 1);
    expect(sourceOf(estateAfter, NOTES).refusedForCaller.searches).toBe(sourceOf(estateBefore, NOTES).refusedForCaller.searches + 1);
    expect(sourceOf(estateAfter, NOTES).sourceFailure.gets).toBe(sourceOf(estateBefore, NOTES).sourceFailure.gets + 1);
  });

  it('no request parameter widens the read', async () => {
    const plain = await call(EDITOR_B, STATISTICS);
    const forced = await call(EDITOR_B, `${STATISTICS}?audience=estate&principal=${EDITOR_A.accountId}&callerPrincipalId=${EDITOR_A.accountId}&all=1`);
    expect(forced.json.audience).toBe('own');
    expect({ days: forced.json.days, sources: forced.json.sources }).toEqual({ days: plain.json.days, sources: plain.json.sources });
  });
});

// ═══════════ (D) the window ═══════════

describe('(D) queries per UTC day', () => {
  it('counts a search a minute inside the first midnight on that day, and not one a minute before it', async () => {
    const a = await call(EDITOR_A, STATISTICS);
    expect(a.json.windowStart).toBe(new Date(windowStart()).toISOString());
    expect(a.json.days).toHaveLength(7);
    expect(a.json.days[0]).toEqual({ date: new Date(windowStart()).toISOString().slice(0, 10), queries: 1 });
  });
});

// ═══════════ (N) and (A) ═══════════

describe('(N) a source outside the caller\'s own set', () => {
  it('is absent from its answer, while an administrator and the Account that may read it see it', async () => {
    const b = await call(EDITOR_B, STATISTICS);
    expect(sourceOf(b, PRIVATE)).toBeUndefined();
    expect(b.text).not.toContain(PRIVATE);
    expect(sourceOf(await call(OPERATOR, STATISTICS), PRIVATE)).toBeDefined();
    expect(sourceOf(await call(EDITOR_A, STATISTICS), PRIVATE)).toBeDefined();
  });
});

describe('(A) aggregates only', () => {
  it('carries no query text, audit reference, credential id, compartment, result count or caller anywhere', async () => {
    for (const who of [ADMIN, OPERATOR, EDITOR_A, EDITOR_B, A_CONNECTOR]) {
      const answer = await call(who, STATISTICS);
      expect(answer.status).toBe(200);
      for (const leak of [LEAK_QUERY, LEAK_REF_PREFIX, LEAK_CREDENTIAL, 'LEAK-COMPARTMENT', 'resultCount', 'query_text', 'audit_ref', 'ref_sha256',
        EDITOR_A.accountId, EDITOR_B.accountId, ADMIN.accountId, A_CONNECTOR.principalId, B_CONNECTOR.principalId,
        AGENT.principalId, DIRECT_AGENT.principalId]) {
        expect({ who: who.label, leak, found: answer.text.includes(leak) }).toEqual({ who: who.label, leak, found: false });
      }
    }
  });
});

// ═══════════ (M) the planes agree ═══════════

describe('(K) the own source list needs the knowledge-sources ceiling (review round 1, B1)', () => {
  it('gives a services:read-only Connector its own queries per day and NO source, as its own source list refuses it', async () => {
    const list = await call(SERVICES_ONLY, '/knowledge-sources');
    expect(list.status).toBe(403);
    const answer = await call(SERVICES_ONLY, STATISTICS);
    expect({ status: answer.status, audience: answer.json?.audience, sources: answer.json?.sources })
      .toEqual({ status: 200, audience: 'own', sources: [] });
    expect(nonZeroDays(answer)).toEqual(expectedDays(SERVICES_ONLY.principalId));
    for (const id of [NOTES, PRIVATE]) expect(answer.text).not.toContain(id);
  });
});

describe('(R) an Agent reads its own rows only (review round 1, M2)', () => {
  it("gives an Agent its own figures, never its parent Connector's, and the Connector never the Agent's", async () => {
    const agent = await call(AGENT, STATISTICS);
    expect(agent.json.audience).toBe('own');
    expect(figures(sourceOf(agent, NOTES))).toEqual({
      reached: { searches: 1, gets: 1 }, sourceFailure: { searches: 0, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 }, shareReached: 1,
    });
    expect(nonZeroDays(agent)).toEqual(expectedDays(AGENT.principalId));
    const connector = await call(A_CONNECTOR, STATISTICS);
    expect(sourceOf(connector, NOTES).reached).toEqual({ searches: 2, gets: 0 });
  });
});

describe('(M) REST, the CLI token and the MCP tool agree (E537)', () => {
  it('gives a Connector the same own figures over REST and through relayhall_knowledge_statistics_get', async () => {
    const rest = await call(A_CONNECTOR, STATISTICS);
    const tool = await mcp(A_CONNECTOR, 'relayhall_knowledge_statistics_get', { response_format: 'detailed' });
    expect(tool.isError).toBe(false);
    expect(rowsOf(JSON.parse(tool.text))).toEqual(rowsOf(rest.json));
    const concise = await mcp(A_CONNECTOR, 'relayhall_knowledge_statistics_get', {});
    expect(concise.text).toContain('audience: own');
    expect(concise.text).toContain('untrusted data');
  });

  it("never gives an administrator's Connector the estate over MCP, while the administrator's session reads it", async () => {
    expect((await call(OPERATOR, STATISTICS)).json.audience).toBe('estate');
    const tool = await mcp(ADMIN_CONNECTOR, 'relayhall_knowledge_statistics_get', { response_format: 'detailed' });
    expect(tool.isError).toBe(false);
    const answer = JSON.parse(tool.text);
    expect(answer.audience).toBe('own');
    expect(rowsOf(answer)).toEqual(rowsOf((await call(ADMIN_CONNECTOR, STATISTICS)).json));
  });

  it('refuses a Connector without services:read over MCP as REST does, and an argument that could choose an audience', async () => {
    const narrow = await mcp(NARROW_CONNECTOR, 'relayhall_knowledge_statistics_get', {});
    expect(narrow.isError).toBe(true);
    expect(narrow.text).toMatch(/services:read/);
    const widened = await mcp(A_CONNECTOR, 'relayhall_knowledge_statistics_get', { audience: 'estate' });
    expect(widened.isError).toBe(true);
    expect(widened.text).not.toContain(NOTES);
  });
});

describe('(I) no migration', () => {
  it('adds no migration: no migration file mentions this read', () => {
    const dir = path.join(__dirname, '..', 'migrations');
    for (const file of fs.readdirSync(dir).filter((f: string) => f.endsWith('.sql'))) {
      expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toMatch(/knowledge-source-statistics|knowledge_statistics/);
    }
  });
});

// ═══════════ (S) the Account subtree (last: it seeds rows the earlier exact figures do not count) ═══════════


/**
 * A principal under `parentId` of any kind, marked as a row the delegation shape checks exempt (the marker the schema
 * gives rows older than the delegation model): the only way a person can sit under an Account. The rule under test
 * reads the principal KIND only, never this marker.
 */
async function exemptChildOf(kind: 'human' | 'service', parentId: string, status: 'active' | 'disabled'): Promise<string> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, legacy_identity)
     VALUES ($1, $2, $2, $3, 'user', $4, TRUE) RETURNING id`,
    [kind, `kst-exempt-${kind}-${tag()}`, status, parentId]);
  return String(created.rows[0].id);
}

describe("(S) an Account's view counts its own Connectors and Agents (owner ruling E563)", () => {
  it("moves an Account's view with each search by its Connector, its Connector's Agent and its own Agent, and each principal's own by one", async () => {
    const account = await call(EDITOR_A, STATISTICS);
    const before = await Promise.all([A_CONNECTOR, AGENT, DIRECT_AGENT].map((who) => call(who, STATISTICS)));
    await seed([
      searchOf(A_CONNECTOR.principalId, new Date(Date.now() - MINUTE / 6), { source: NOTES, outcome: 'answered' }),
      searchOf(AGENT.principalId, new Date(Date.now() - MINUTE / 7), { source: NOTES, outcome: 'answered' }),
      searchOf(DIRECT_AGENT.principalId, new Date(Date.now() - MINUTE / 8), { source: NOTES, outcome: 'answered' }),
    ]);
    const after = await call(EDITOR_A, STATISTICS);
    expect(totalQueries(after)).toBe(totalQueries(account) + 3);
    expect(sourceOf(after, NOTES).reached.searches).toBe(sourceOf(account, NOTES).reached.searches + 3);
    const each = await Promise.all([A_CONNECTOR, AGENT, DIRECT_AGENT].map((who) => call(who, STATISTICS)));
    expect(each.map((answer, i) => totalQueries(answer) - totalQueries(before[i]))).toEqual([1, 1, 1]);
  });

  it('reads the same subtree through the CLI login as on the dashboard', async () => {
    const dashboard = await call(EDITOR_A, STATISTICS);
    const cli = await call(await cliLoginFor('editor-a-cli', EDITOR_A.accountId), STATISTICS);
    expect(cli.status).toBe(200);
    expect(cli.json).toEqual(dashboard.json);
  });

  it('starts the walk only at a parentless Account: a Connector named as the Account reads nothing', async () => {
    const sources = [{ id: NOTES, name: 'notes', inProcess: false }];
    const asConnector = await readKnowledgeStatistics(sources, { kind: 'account', accountId: A_CONNECTOR.principalId });
    expect(asConnector.days.reduce((n: number, d: { queries: number }) => n + d.queries, 0)).toBe(0);
    expect(figures(asConnector.sources[0])).toEqual({
      reached: { searches: 0, gets: 0 }, sourceFailure: { searches: 0, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 }, shareReached: null,
    });
    const asAccount = await readKnowledgeStatistics(sources, { kind: 'account', accountId: EDITOR_A.accountId });
    expect(asAccount.days.reduce((n: number, d: { queries: number }) => n + d.queries, 0)).toBeGreaterThan(0);
  });

  it("keeps a disabled Agent's and a terminated Connector's past searches in the Account's view (E575)", async () => {
    const before = await call(EDITOR_A, STATISTICS);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [DIRECT_AGENT.principalId]);
    await pool.query(`UPDATE principals SET status = 'terminated', terminated_at = now() WHERE id = $1`, [A_CONNECTOR.principalId]);
    principalService.invalidatePrincipals([DIRECT_AGENT.principalId, A_CONNECTOR.principalId]);
    const after = await call(EDITOR_A, STATISTICS);
    expect(after.status).toBe(200);
    expect(after.json).toEqual(before.json);
  });

  it("counts only the Account's Connectors and Agents: never a person's row under it, always a disabled marked Connector's (E577, E575)", async () => {
    const person = await exemptChildOf('human', EDITOR_A.accountId, 'active');
    const oldConnector = await exemptChildOf('service', EDITOR_A.accountId, 'disabled');
    const before = await call(EDITOR_A, STATISTICS);
    await seed([
      searchOf(person, new Date(Date.now() - MINUTE / 9), { source: NOTES, outcome: 'answered' }),
      searchOf(oldConnector, new Date(Date.now() - MINUTE / 10), { source: NOTES, outcome: 'answered' }),
    ]);
    const after = await call(EDITOR_A, STATISTICS);
    expect(totalQueries(after)).toBe(totalQueries(before) + 1);
    expect(sourceOf(after, NOTES).reached.searches).toBe(sourceOf(before, NOTES).reached.searches + 1);
  });
});
