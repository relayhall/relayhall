/**
 * F14 Knowledge pages, slice F14-3a (design ratified as E497): the two core reads
 * behind the Sources tab, over a REAL PostgreSQL and the PRODUCTION routers.
 *
 * It measures, on stored rows:
 *
 *   (G) the gates: every bearer (a root bearer, an Account bearer, the legacy API
 *       key) is refused the administration list; the legacy API key is refused
 *       the status read and a bearer never reads the estate there; a
 *       non-administrator session is refused the administration list;
 *   (L) the administration list reaches EVERY capable source for an administrator
 *       who holds no `knowledge-contents:read` selector (whose own
 *       `GET /knowledge-sources` is empty), marks the hand-registered one, and
 *       carries not one byte of the seeded channel bearer;
 *   (S) the status aggregates over stored audit rows: the outcome classes of the
 *       design, the seven-day window with a row either side of its edge, rows of
 *       another source ignored, rows nobody dialled not counted;
 *   (O) the OWN arm: a non-administrator session's figures are its own Account's
 *       rows only, a SECOND Account's searches never change them, and a request
 *       parameter cannot widen them;
 *   (A) aggregates only: seeded query text, audit references, credential ids and
 *       result counts appear nowhere in any response;
 *   (N) a source outside the viewer's set, an unknown id and a malformed id answer
 *       one byte-identical 404, while the administrator reads the same hidden
 *       source;
 *   (I) no new index: the get arm of the own figures can use the existing
 *       (source_id, occurred_at DESC) index plus a caller filter;
 *   (E) owner rulings E574 and E575: an Account's per-source line counts the
 *       Account itself AND its own Connectors and Agents (a Connector's Agent
 *       and an Agent directly under the Account), through the dashboard session
 *       and the CLI login alike; a session that resolved to a Connector or an
 *       Agent counts only its own rows; another Account's Connector is never
 *       counted; a disabled Agent's and a terminated Connector's past searches
 *       stay in the Account's line; only Connectors and Agents are the Account's
 *       own (E577): a person's row under the Account is not counted, a disabled
 *       Connector's is;
 *   (M) owner rulings E548 and E537: the status read on MCP and the CLI token.
 *       An Account's Connector bearer reads its OWN principal's rows only, and
 *       the MCP tool relayhall_knowledge_statistics_get with source, through the
 *       real /mcp ingress, returns REST's envelope unchanged; a source outside
 *       its set, an unknown and a malformed id are one 404 on REST and one error
 *       on MCP; a Connector whose own objects are [] gets that same 404 for a
 *       source its Account reads; a bearer that may not read its source list addresses nothing; a
 *       bearer without services:read is refused at the ceiling on both; the
 *       administration list and the registration reads answer the CLI login
 *       exactly as the dashboard session, and every bearer is refused them.
 *
 * DESTRUCTIVE: writes principals, sessions, services, descriptor versions,
 * access profiles and knowledge audit rows. It refuses any deployment database
 * and any non-local host, and FAILS - never skips - without a disposable one.
 * `npm run test:knowledge-source-pages` runs it; the CI full tier runs it against
 * its `services: postgres` block.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import { generateSelfSignedCertificate } from './support/selfSignedCertificate';
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the Sources tab reads are measured over stored source, grant and audit '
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
  throw new Error('The knowledge source pages suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
process.env.RELAYHALL_API_KEY = process.env.RELAYHALL_API_KEY || `source-pages-suite-${crypto.randomBytes(16).toString('hex')}`;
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
const { MCP_TOOLS } = require('../mcp/registry');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');
const jwt = require('jsonwebtoken');

jest.setTimeout(240_000);

const ADMIN_LIST = '/knowledge-source-administration';
const STATUS = '/knowledge-source-status';
const SYSTEM_ACTOR = { handle: 'knowledge-source-pages-suite', authMethod: 'system' as const };
const CHANNEL_SECRET = `channel-bearer-${crypto.randomBytes(12).toString('hex')}`;
const LEAK_QUERY = `LEAK-QUERY-${crypto.randomBytes(6).toString('hex')}`;
const LEAK_REF_PREFIX = `ka_LEAK${crypto.randomBytes(6).toString('hex')}`;
const LEAK_CREDENTIAL = crypto.randomUUID();
const HOUR = 3600_000;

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

interface Caller { label: string; accountId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, routePath: string): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, { headers: { 'Content-Type': 'application/json', ...who.headers } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

async function makeAccount(label: string, role: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [`ksp-${label}-${tag()}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, accountId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId: accountId });
  return { label, accountId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

/** An Account bearer (a Connector of the Account), and a bearer holding root, as the registration drill builds them. */
async function connectorOf(accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'source pages suite connector', $3::jsonb) RETURNING id`,
    [`ksp-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const issued = await principalService.issueCredential(
    { principalId: String(created.rows[0].id), scopes: ['tasks:read', 'knowledge-contents:read', 'services:read'], transport: 'any' }, SYSTEM_ACTOR);
  return { label: 'connector', accountId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function rootBearerFor(accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
     VALUES ('service', $1, $1, 'active', 'user', $2) RETURNING id`, [`ksp-bearer-${tag()}`, accountId]);
  const bearerId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: bearerId, scopes: ['principals:read'], label: 'ksp', transport: 'api' });
  await pool.query('UPDATE principals SET parent_principal_id = NULL WHERE id = $1', [bearerId]);
  await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [issued.credentialId, JSON.stringify(['root'])]);
  principalService.invalidatePrincipals([bearerId]);
  return { label: 'root-bearer', accountId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function makeSource(slug: string): Promise<string> {
  const service = await pool.query(
    `INSERT INTO services (slug, name, description, kind, status, runtime_mode,
                           knowledge_query_endpoint, knowledge_get_endpoint, knowledge_claims_mode,
                           knowledge_subject_mode, knowledge_allowed_networks,
                           knowledge_core_credential_ref, current_descriptor_version)
     VALUES ($1, $1, 'a source for the pages suite', 'service', 'published', 'direct', $2, $3, 'asserted', 'pairwise', '{}'::text[], $4, 1)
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
    [`ksp-sources-${tag()}`, 'knowledge source pages suite']);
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

interface Fixture {
  kind: 'search' | 'get';
  caller: string;
  source: string;
  outcome: string;
  invalid?: boolean;
  hoursAgo: number;
  /** A search row may carry further fan-out entries (a search touches several sources). */
  also?: Array<{ source: string; outcome: string; invalid?: boolean }>;
}

const at = (hoursAgo: number): Date => new Date(Date.now() - hoursAgo * HOUR);

async function seed(rows: Fixture[]): Promise<void> {
  for (const row of rows) {
    if (row.kind === 'search') {
      const entries = [{ source: row.source, outcome: row.outcome, invalid: row.invalid }, ...(row.also ?? [])].map((entry) => ({
        sourceId: entry.source, sourceSlug: 'x', outcome: entry.outcome, resultCount: 77,
        ...(entry.invalid ? { invalidResults: true } : {}),
      }));
      await pool.query(
        `INSERT INTO knowledge_search_audit (audit_ref, occurred_at, caller_principal_id, caller_credential_id, query_text, kinds, fanout)
         VALUES ($1, $2, $3, $4, $5, ARRAY['docs']::text[], $6::jsonb)`,
        [`${LEAK_REF_PREFIX}${tag()}`, at(row.hoursAgo), row.caller, LEAK_CREDENTIAL, `${LEAK_QUERY} ${tag()}`, JSON.stringify(entries)]);
    } else {
      await pool.query(
        `INSERT INTO knowledge_get_audit (occurred_at, caller_principal_id, caller_credential_id, source_id, compartment, ref_sha256, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [at(row.hoursAgo), row.caller, LEAK_CREDENTIAL, row.source, `LEAK-COMPARTMENT-${tag()}`, sha256(`${LEAK_QUERY}${tag()}`), row.outcome]);
    }
  }
}

// ── fixtures ──

let HAND: string;
let REGISTERED: string;
const PINNED_CERT = generateSelfSignedCertificate({ commonName: 'ksp-pinned', dnsNames: ['ksp-pinned.invalid'] });
const PINNED_SHA = crypto.createHash('sha256').update(new crypto.X509Certificate(PINNED_CERT.cert).raw).digest('hex');
let PRIVATE: string;
let ADMIN: Caller;
/** An `operator` session: an administrator who is NOT root, and who holds no `knowledge-contents:read` selector. */
let OPERATOR: Caller;
let EDITOR_A: Caller;
let EDITOR_B: Caller;
let ROOT_BEARER: Caller;
let ACCOUNT_BEARER: Caller;
const API_KEY: Caller = { label: 'api-key', accountId: '', headers: { 'x-api-key': process.env.RELAYHALL_API_KEY as string } };

const FIXTURES = (a: string, b: string, hand: string, other: string): Fixture[] => [
  // Account A, searches of HAND: two clean answers, one answer with dropped invalid results, a timeout, an outage, a source
  // refusal, two rows nobody dialled, one row outside the window, and one row that also touched another source.
  { kind: 'search', caller: a, source: hand, outcome: 'answered', hoursAgo: 1 },
  { kind: 'search', caller: a, source: hand, outcome: 'answered', hoursAgo: 2 },
  { kind: 'search', caller: a, source: hand, outcome: 'answered', invalid: true, hoursAgo: 3 },
  { kind: 'search', caller: a, source: hand, outcome: 'timedOut', hoursAgo: 4 },
  { kind: 'search', caller: a, source: hand, outcome: 'unavailable', hoursAgo: 5 },
  { kind: 'search', caller: a, source: hand, outcome: 'refusedBySource', hoursAgo: 6 },
  { kind: 'search', caller: a, source: hand, outcome: 'skipped', hoursAgo: 1 },
  { kind: 'search', caller: a, source: hand, outcome: 'refusedByPolicy', hoursAgo: 1 },
  { kind: 'search', caller: a, source: hand, outcome: 'answered', hoursAgo: 8 * 24 },
  { kind: 'search', caller: a, source: hand, outcome: 'answered', hoursAgo: 7, also: [{ source: other, outcome: 'unavailable' }] },
  // Account A, gets of HAND, and one of the other source.
  { kind: 'get', caller: a, source: hand, outcome: 'ok', hoursAgo: 2 },
  { kind: 'get', caller: a, source: hand, outcome: 'not_modified', hoursAgo: 3 },
  { kind: 'get', caller: a, source: hand, outcome: 'content_changed', hoursAgo: 4 },
  { kind: 'get', caller: a, source: hand, outcome: 'transport', hoursAgo: 5 },
  { kind: 'get', caller: a, source: hand, outcome: 'source_response_invalid', hoursAgo: 6 },
  { kind: 'get', caller: a, source: hand, outcome: 'source_refused', hoursAgo: 7 },
  { kind: 'get', caller: a, source: hand, outcome: 'not_authorized', hoursAgo: 1 },
  { kind: 'get', caller: a, source: hand, outcome: 'not_authorized', hoursAgo: 2 },
  { kind: 'get', caller: a, source: hand, outcome: 'ok', hoursAgo: 169 },
  { kind: 'get', caller: a, source: other, outcome: 'ok', hoursAgo: 1 },
  // Account B.
  { kind: 'search', caller: b, source: hand, outcome: 'answered', hoursAgo: 0.5 },
  { kind: 'search', caller: b, source: hand, outcome: 'answered', hoursAgo: 9 },
  { kind: 'search', caller: b, source: hand, outcome: 'answered', hoursAgo: 10 },
  { kind: 'search', caller: b, source: hand, outcome: 'timedOut', hoursAgo: 0.25 },
  { kind: 'get', caller: b, source: hand, outcome: 'ok', hoursAgo: 8 },
  { kind: 'get', caller: b, source: hand, outcome: 'ok', hoursAgo: 9 },
  { kind: 'get', caller: b, source: hand, outcome: 'ok', hoursAgo: 167 },
  { kind: 'get', caller: b, source: hand, outcome: 'transport', hoursAgo: 0.1 },
];

const zero = { searches: 0, gets: 0, lastAt: null };
/** The window start moves with the clock; every other field of an answer is the figures. */
const withoutWindow = (json: any) => { const { windowStart, ...rest } = json; void windowStart; return rest; };

function figuresOf(answer: Answer): Record<string, { searches: number; gets: number }> {
  const strip = ({ searches, gets }: { searches: number; gets: number }) => ({ searches, gets });
  return { reached: strip(answer.json.reached), sourceFailure: strip(answer.json.sourceFailure), refusedForCaller: strip(answer.json.refusedForCaller) };
}

beforeAll(async () => {
  const probe = await pool.query('SELECT current_database() AS db');
  expect(String(probe.rows[0].db)).toBe(TEST_DB_NAME);

  const handSlug = `ksp-hand-${tag()}`;
  const registeredSlug = `ksp-registered-${tag()}`;
  HAND = await makeSource(handSlug);
  REGISTERED = await makeSource(registeredSlug);
  PRIVATE = await makeSource(`ksp-private-${tag()}`);
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify({ [`knowledge-source/${handSlug}`]: { bearer: CHANNEL_SECRET } });

  const adminId = await makeAccount('admin', 'admin');
  const operatorId = await makeAccount('operator', 'operator');
  const a = await makeAccount('editor-a', 'user');
  const b = await makeAccount('editor-b', 'user');
  await assignServiceSelector(a, [HAND, REGISTERED, PRIVATE]);
  await assignServiceSelector(b, [HAND, REGISTERED]);

  // A registration row for REGISTERED only, so HAND is a source registered by hand.
  await pool.query(
    `INSERT INTO knowledge_source_registrations (service_id, certificate_sha256, fingerprint_confirmation, confirmed_by, bundle_sha256, step_up_token_id)
     VALUES ($1, $2, 'checked', $3, $4, gen_random_uuid())`,
    [REGISTERED, crypto.randomBytes(32).toString('hex'), adminId, crypto.randomBytes(32).toString('hex')]);
  // D1-d: REGISTERED is pinned to one certificate (migration 175), as a format /2 registration leaves it.
  await pool.query(
    `UPDATE services SET knowledge_endpoint_trust = 'pinned', knowledge_endpoint_certificate_pem = $2,
        knowledge_endpoint_certificate_sha256 = $3 WHERE id = $1`,
    [REGISTERED, PINNED_CERT.cert, PINNED_SHA]);

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  ADMIN = await sessionFor('admin', adminId);
  OPERATOR = await sessionFor('operator', operatorId);
  EDITOR_A = await sessionFor('editor-a', a);
  EDITOR_B = await sessionFor('editor-b', b);
  ROOT_BEARER = await rootBearerFor(adminId);
  ACCOUNT_BEARER = await connectorOf(adminId);

  await seed(FIXTURES(a, b, HAND, REGISTERED));
});

afterAll(async () => {
  delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ═══════════ (G) the gates ═══════════

describe('(G) the gates', () => {
  it.each([
    ['a root bearer', () => ROOT_BEARER],
    ['an Account bearer', () => ACCOUNT_BEARER],
    ['the legacy API key', () => API_KEY],
  ])('%s is refused on the administration list', async (_label, who) => {
    const list = await call(who(), ADMIN_LIST);
    expect({ status: list.status, code: list.json?.code }).toEqual({ status: 403, code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION' });
  });

  it('the legacy API key is refused the status read, whatever the id', async () => {
    for (const id of [HAND, 'not-a-uuid']) {
      const status = await call(API_KEY, `${STATUS}/${id}`);
      expect({ id, status: status.status, code: status.json?.code }).toEqual({ id, status: 403, code: 'KNOWLEDGE_SOURCE_STATUS_REQUIRES_SESSION' });
    }
  });

  it.each([
    ['a root bearer', () => ROOT_BEARER],
    ["an administrator's Connector", () => ACCOUNT_BEARER],
  ])('%s never reads the estate on the status read (E548): its own rows or the concealed not-found', async (_label, who) => {
    for (const id of [HAND, PRIVATE, 'not-a-uuid']) {
      const status = await call(who(), `${STATUS}/${id}`);
      expect({ id, status: status.status, audience: status.json?.audience ?? null, code: status.json?.code ?? null })
        .toEqual(status.status === 200
          ? { id, status: 200, audience: 'own', code: null }
          : { id, status: 404, audience: null, code: 'KNOWLEDGE_SOURCE_NOT_FOUND' });
    }
  });

  it('an operator session, an administrator who is not root, is admitted to both reads', async () => {
    expect((await call(OPERATOR, ADMIN_LIST)).status).toBe(200);
    const status = await call(OPERATOR, `${STATUS}/${HAND}`);
    expect({ status: status.status, audience: status.json?.audience }).toEqual({ status: 200, audience: 'estate' });
  });

  it('a non-administrator session is refused the administration list', async () => {
    for (const who of [EDITOR_A, EDITOR_B]) {
      const list = await call(who, ADMIN_LIST);
      expect({ who: who.label, status: list.status, code: list.json?.code })
        .toEqual({ who: who.label, status: 403, code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_ADMINISTRATOR' });
      expect(list.text).not.toContain(CHANNEL_SECRET);
    }
  });

  it('no MCP tool names either route in its name or description', () => {
    for (const tool of MCP_TOOLS) {
      expect(JSON.stringify({ name: tool.name, description: tool.description })).not.toMatch(/knowledge-source-administration|knowledge-source-status/);
    }
  });
});

// ═══════════ (L) the administration list ═══════════

describe('(L) the administration list', () => {
  it('reaches every capable source for an administrator with no selector, whose own queryable set is empty', async () => {
    // An operator is an administrator but not root: with no selector its own GET /knowledge-sources is empty (the design's R2-B2 case).
    const own = await call(OPERATOR, '/knowledge-sources');
    expect(own.status).toBe(200);
    expect((own.json.sources as any[]).filter((s) => [HAND, REGISTERED, PRIVATE].includes(s.id))).toEqual([]);
    for (const who of [OPERATOR, ADMIN]) {
      const list = await call(who, ADMIN_LIST);
      expect({ who: who.label, status: list.status }).toEqual({ who: who.label, status: 200 });
      const ids = (list.json.sources as any[]).map((s) => s.id);
      for (const id of [HAND, REGISTERED, PRIVATE]) expect(ids).toContain(id);
    }
    const list = await call(OPERATOR, ADMIN_LIST);
    const board = (list.json.sources as any[]).find((s) => s.slug === 'board');
    expect(board).toMatchObject({ registrationOrigin: 'built-in', ownerPlane: null, registration: null, inProcess: true });
  });

  it('marks the hand-registered source, shows the registered one with its state, and carries no secret', async () => {
    const list = await call(ADMIN, ADMIN_LIST);
    const byId = Object.fromEntries((list.json.sources as any[]).map((s) => [s.id, s]));
    expect(byId[HAND]).toMatchObject({ registrationOrigin: 'by-hand', registration: null });
    expect(byId[HAND].ownerPlane).toMatchObject({ credentialResolves: true, claimsMode: 'asserted', subjectMode: 'pairwise' });
    expect(byId[HAND].ownerPlane.credentialReference).toMatch(/^knowledge-source\/ksp-hand-/);
    expect(byId[REGISTERED]).toMatchObject({ registrationOrigin: 'services' });
    expect(byId[REGISTERED].confirmedByLabel).toMatch(/^ksp-admin-/);
    expect(byId[HAND].confirmedByLabel).toBeNull();
    expect(byId[REGISTERED].ownerPlane.credentialResolves).toBe(false);
    expect(byId[REGISTERED].registration).toMatchObject({
      schemaVersion: 'rh.knowledge-source.registration-state/1',
      fingerprint: { confirmation: 'checked' },
      channel: { resolves: false, dial: 'refused' },
    });
    expect(list.text).not.toContain(CHANNEL_SECRET);
    expect(list.text).not.toMatch(/"bearer"/);
  });

  it('reports a pinned registered source as pinned, with its pinned fingerprint (D1-d)', async () => {
    const list = await call(ADMIN, ADMIN_LIST);
    const byId = Object.fromEntries((list.json.sources as any[]).map((s) => [s.id, s]));
    expect(byId[REGISTERED].registration.trust).toMatchObject({ mode: 'pinned', certificate: { sha256: PINNED_SHA } });
  });
});

// ═══════════ (F) the wire shape the page's fixtures copy ═══════════

describe('(F) the wire shape', () => {
  // The page's own tests (frontend KnowledgeSources.test.tsx) build their stand-ins from THESE key lists, byte for byte;
  // a key added, renamed or dropped here reddens that suite as well, so a stand-in cannot drift from the real answer.
  it('an administration source, its owner-plane settings and its registration state carry exactly the keys the page reads', async () => {
    const list = await call(ADMIN, ADMIN_LIST);
    expect(Object.keys(list.json).sort()).toEqual(['defaultConnector', 'schemaVersion', 'sources', 'success']);
    const byId = Object.fromEntries((list.json.sources as any[]).map((s) => [s.id, s]));
    for (const id of [HAND, REGISTERED]) {
      expect(Object.keys(byId[id]).sort()).toEqual([
        'builtInDefault', 'categories', 'classes', 'compartmentMode', 'compartments', 'confirmedByLabel', 'description', 'id',
        'inProcess', 'name', 'ownerPlane', 'protocolVersion', 'registration', 'registrationOrigin', 'slug',
      ]);
      expect(byId[id].builtInDefault).toBe(false);
      expect(Object.keys(byId[id].ownerPlane).sort()).toEqual([
        'allowedNetworks', 'claimsMode', 'credentialReference', 'credentialResolves', 'getEndpoint', 'queryEndpoint', 'relevantGroups',
        'subjectMode', 'writeEndpoint',
      ]);
    }
    expect(Object.keys(byId[REGISTERED].registration).sort()).toEqual([
      'assertionKeysConfigured', 'channel', 'endpoints', 'fingerprint', 'grantsForApproval', 'lifecycleExport', 'operatorSteps',
      // D1-d (E500): how the board trusts the endpoint (default or pinned).
      'schemaVersion', 'service', 'trust',
    ]);
    expect(Object.keys(byId[REGISTERED].registration.fingerprint).sort()).toEqual(['confirmation', 'confirmedAt', 'confirmedBy', 'display', 'sha256']);
    expect(Object.keys(byId[REGISTERED].registration.lifecycleExport).sort()).toEqual([
      'acceptedServiceStates', 'acceptedStateCount', 'configured', 'currentServiceState',
      'keyRecorded', 'lastGoodRenewalAt', 'lastRefusalAt', 'lastRefusalReason', 'pinMode', 'staleSinceAt',
    ]);
  });

  it('a status answer carries exactly the keys the page reads, each class {searches, gets, lastAt}', async () => {
    const answer = await call(ADMIN, `${STATUS}/${HAND}`);
    for (const cls of ['reached', 'sourceFailure', 'refusedForCaller']) {
      expect(Object.keys(answer.json[cls]).sort()).toEqual(['gets', 'lastAt', 'searches']);
    }
    expect(typeof answer.json.windowDays).toBe('number');
    expect(typeof answer.json.recordedBy).toBe('string');
  });
});

// ═══════════ (D) the built-in default knowledge connector (owner ruling E543) ═══════════

describe('(D) the default connector, derived from the stored rows', () => {
  it('carries exactly the keys of its description, and its six step ids', async () => {
    const list = await call(ADMIN, ADMIN_LIST);
    expect(Object.keys(list.json.defaultConnector).sort()).toEqual([
      'builtInDefault', 'credentialEntryConflict', 'credentialReference', 'credentialResolves', 'defaultEndpoints', 'defaultProfile',
      // E1186: the by-hand Service recognised as the default source (null unless one exists).
      'legacySource', 'lifecycleExport', 'name', 'origin', 'pinnedCertificate', 'pluginName', 'serviceId', 'setupSteps', 'slug', 'status', 'trustMode',
    ]);
    const legacy = list.json.defaultConnector.legacySource;
    if (legacy !== null) {
      expect(Object.keys(legacy).sort()).toEqual([
        'lastGoodRenewalAt', 'lastReachedAt', 'lifecycleStaleSinceAt', 'recognisedBy', 'registeredBeforeBundles', 'serviceName', 'serviceSlug', 'summary', 'working',
      ]);
    }
    expect(list.json.defaultConnector.setupSteps.map((step: any) => Object.keys(step).sort()))
      // Each step carries a note: a plain line for a Service registered by hand, else null (the description documents it).
      .toEqual(Array(6).fill(['command', 'done', 'hostOnly', 'id', 'note', 'plane', 'title']));
  });

  it('available with no relaybrain Service; by hand once one exists; step 6 only with a LIVE grant; available again once it is gone', async () => {
    const LEGACY_KEYS = [
      'lastGoodRenewalAt', 'lastReachedAt', 'lifecycleStaleSinceAt', 'recognisedBy',
      'registeredBeforeBundles', 'serviceName', 'serviceSlug', 'summary', 'working',
    ];
    const existing = await pool.query(
      "SELECT id, (retired_at IS NULL AND status <> 'retired') AS live FROM services WHERE slug = 'relaybrain'",
    );
    if (existing.rows.length > 0) {
      // Another suite on this database holds the slug: the description reads the same truth.
      const live = existing.rows.find((r: any) => r.live === true);
      const existingList = await call(ADMIN, ADMIN_LIST);
      expect(existingList.json.defaultConnector.serviceId).toBe(live ? String(live.id) : null);
      if (live) {
        expect(existingList.json.defaultConnector.legacySource).not.toBeNull();
        expect(Object.keys(existingList.json.defaultConnector.legacySource).sort()).toEqual(LEGACY_KEYS);
      }
      return;
    }
    const fresh = await call(ADMIN, ADMIN_LIST);
    expect(fresh.json.defaultConnector).toMatchObject({ status: 'available', serviceId: null, origin: 'unregistered' });
    expect(fresh.json.defaultConnector.legacySource).toBeNull();
    const registrationsBefore = await call(ADMIN, '/knowledge-source-registrations');
    expect(registrationsBefore.json.defaultConnector.status).toBe('available');
    const id = await makeSource('relaybrain');
    try {
      const byHand = await call(ADMIN, ADMIN_LIST);
      expect(byHand.json.defaultConnector).toMatchObject({ status: 'by-hand', origin: 'by-hand', serviceId: id, trustMode: 'default' });
      // V-76: assert legacySource shape unconditionally in the by-hand state (non-vacuous).
      expect(byHand.json.defaultConnector.legacySource).not.toBeNull();
      expect(Object.keys(byHand.json.defaultConnector.legacySource).sort()).toEqual(LEGACY_KEYS);
      expect(byHand.json.defaultConnector.setupSteps[5].done).toBe(false);
      const row = (byHand.json.sources as any[]).find((s) => s.id === id);
      expect(row.builtInDefault).toBe(true);
      await pool.query(
        `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id, expires_at)
         VALUES ('principal', $1, 'service', $2, 'read', $1, NOW() - interval '1 hour')`, [ADMIN.accountId, id]);
      expect((await call(ADMIN, ADMIN_LIST)).json.defaultConnector.setupSteps[5].done).toBe(false);
      await pool.query(`UPDATE grants SET expires_at = NULL WHERE resource_type = 'service' AND resource_id = $1`, [id]);
      expect((await call(ADMIN, ADMIN_LIST)).json.defaultConnector.setupSteps[5].done).toBe(true);
      await pool.query(`UPDATE services SET status = 'retired', retired_at = NOW() WHERE id = $1`, [id]);
      expect((await call(ADMIN, ADMIN_LIST)).json.defaultConnector).toMatchObject({ status: 'available', serviceId: null });
    } finally {
      await pool.query(`DELETE FROM grants WHERE resource_type = 'service' AND resource_id = $1`, [id]);
      await pool.query('DELETE FROM service_descriptor_versions WHERE service_id = $1', [id]);
      await pool.query('DELETE FROM services WHERE id = $1', [id]);
    }
  });
});

// ═══════════ (S)(O)(A) the status aggregates ═══════════

describe('(S) the estate figures an administrator reads', () => {
  it('folds the stored rows into the design classes, inside the seven-day window only', async () => {
    const answer = await call(ADMIN, `${STATUS}/${HAND}`);
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ audience: 'estate', sourceId: HAND, windowDays: 7, schemaVersion: 'rh.knowledge-source.status/1' });
    // Account A + Account B. Skipped, policy-refused and not-authorised rows are not counted; the 8-day and 169-hour rows are outside.
    expect(figuresOf(answer)).toEqual({
      reached: { searches: 6, gets: 6 },
      sourceFailure: { searches: 4, gets: 3 },
      refusedForCaller: { searches: 1, gets: 1 },
    });
  });

  it('cuts the SEARCH figures at seven days: the eight-day-old answered search is outside', async () => {
    const answer = await call(ADMIN, `${STATUS}/${HAND}`);
    // Account A's two clean answers and the one that also touched another source, and Account B's three: six, not seven.
    expect(answer.json.reached.searches).toBe(6);
  });

  it('cuts the GET figures at seven days: the row at 169 hours is outside, the one at 167 hours inside', async () => {
    const answer = await call(ADMIN, `${STATUS}/${HAND}`);
    // Account A: ok, not_modified, content_changed. Account B: ok, ok and the 167-hour ok. The 169-hour ok is outside.
    expect(answer.json.reached.gets).toBe(6);
  });

  it('counts an answer whose invalid results were dropped as a source failure, never as reached', async () => {
    const answer = await call(EDITOR_A, `${STATUS}/${HAND}`);
    // invalid answer, timeout and outage are the three failures; the three clean answers are the reached ones.
    expect({ failed: answer.json.sourceFailure.searches, reached: answer.json.reached.searches }).toEqual({ failed: 3, reached: 3 });
  });

  it('does not count a get the core never dialled (not authorised) in any class', async () => {
    const answer = await call(EDITOR_A, `${STATUS}/${HAND}`);
    const counted = answer.json.reached.gets + answer.json.sourceFailure.gets + answer.json.refusedForCaller.gets;
    // Account A stored three reached, two failed and one refused get outcome inside the window, two not_authorized ones that were
    // never dialled, and one 169-hour row outside it: six are counted.
    expect(counted).toBe(6);
  });

  it('dates each class by its newest row, and leaves a class with no row at null', async () => {
    const answer = await call(ADMIN, `${STATUS}/${HAND}`);
    const near = (iso: string, hoursAgo: number) => Math.abs(new Date(iso).getTime() - at(hoursAgo).getTime()) < 5_000;
    expect(near(answer.json.reached.lastAt, 0.5)).toBe(true);
    expect(near(answer.json.sourceFailure.lastAt, 0.1)).toBe(true);
    expect(near(answer.json.refusedForCaller.lastAt, 6)).toBe(true);
    const quiet = await call(ADMIN, `${STATUS}/${REGISTERED}`);
    // Account A's multi-source search marked it unavailable once, and A read it once.
    expect(figuresOf(quiet)).toEqual({
      reached: { searches: 0, gets: 1 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 },
    });
    const none = await call(ADMIN, `${STATUS}/${PRIVATE}`);
    expect(none.json).toMatchObject({ reached: zero, sourceFailure: zero, refusedForCaller: zero });
  });

  it('reads a source no selector of the administrator covers (the hidden one) and lets the same source 404 for an outsider', async () => {
    for (const who of [ADMIN, OPERATOR]) expect({ who: who.label, status: (await call(who, `${STATUS}/${PRIVATE}`)).status }).toEqual({ who: who.label, status: 200 });
    expect((await call(EDITOR_B, `${STATUS}/${PRIVATE}`)).status).toBe(404);
  });
});

describe('(O) a non-administrator session reads its OWN rows only', () => {
  it('Account A and Account B each see only their own figures', async () => {
    const a = await call(EDITOR_A, `${STATUS}/${HAND}`);
    const b = await call(EDITOR_B, `${STATUS}/${HAND}`);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.audience).toBe('own');
    expect(figuresOf(a)).toEqual({
      reached: { searches: 3, gets: 3 },
      sourceFailure: { searches: 3, gets: 2 },
      refusedForCaller: { searches: 1, gets: 1 },
    });
    expect(figuresOf(b)).toEqual({
      reached: { searches: 3, gets: 3 },
      sourceFailure: { searches: 1, gets: 1 },
      refusedForCaller: { searches: 0, gets: 0 },
    });
  });

  it('a SECOND Account\'s searches never change an Account\'s figures, while the estate figures move', async () => {
    const aBefore = await call(EDITOR_A, `${STATUS}/${HAND}`);
    const estateBefore = await call(ADMIN, `${STATUS}/${HAND}`);
    const accountB = EDITOR_B.accountId;
    await seed([
      { kind: 'search', caller: accountB, source: HAND, outcome: 'answered', hoursAgo: 0.05 },
      { kind: 'search', caller: accountB, source: HAND, outcome: 'unavailable', hoursAgo: 0.04 },
      { kind: 'search', caller: accountB, source: HAND, outcome: 'refusedBySource', hoursAgo: 0.03 },
      { kind: 'get', caller: accountB, source: HAND, outcome: 'ok', hoursAgo: 0.02 },
      { kind: 'get', caller: accountB, source: HAND, outcome: 'source_refused', hoursAgo: 0.01 },
    ]);
    const aAfter = await call(EDITOR_A, `${STATUS}/${HAND}`);
    const estateAfter = await call(ADMIN, `${STATUS}/${HAND}`);
    expect(withoutWindow(aAfter.json)).toEqual(withoutWindow(aBefore.json));
    expect(estateAfter.json.reached.searches).toBe(estateBefore.json.reached.searches + 1);
    expect(estateAfter.json.sourceFailure.searches).toBe(estateBefore.json.sourceFailure.searches + 1);
    expect(estateAfter.json.refusedForCaller.gets).toBe(estateBefore.json.refusedForCaller.gets + 1);
  });

  it('no request parameter widens the read', async () => {
    const plain = await call(EDITOR_A, `${STATUS}/${HAND}`);
    const forced = await call(EDITOR_A, `${STATUS}/${HAND}?audience=estate&account=${EDITOR_B.accountId}&callerPrincipalId=${EDITOR_B.accountId}&all=1`);
    expect(forced.json.audience).toBe('own');
    expect(withoutWindow(forced.json)).toEqual(withoutWindow(plain.json));
  });
});

describe('(A) aggregates only', () => {
  it('carries no query text, audit reference, credential id, compartment, digest, count or caller anywhere', async () => {
    for (const who of [ADMIN, EDITOR_A, EDITOR_B]) {
      for (const id of [HAND, REGISTERED]) {
        const answer = await call(who, `${STATUS}/${id}`);
        expect(answer.status).toBe(200);
        for (const leak of [LEAK_QUERY, LEAK_REF_PREFIX, LEAK_CREDENTIAL, 'LEAK-COMPARTMENT', 'resultCount', 'query_text', 'audit_ref', 'ref_sha256',
          EDITOR_A.accountId, EDITOR_B.accountId, ADMIN.accountId]) {
          expect({ who: who.label, id, leak, found: answer.text.includes(leak) }).toEqual({ who: who.label, id, leak, found: false });
        }
        expect(Object.keys(answer.json).sort()).toEqual([
          'audience', 'lifecyclePin', 'reached', 'recordedBy', 'refusedForCaller', 'schemaVersion', 'sourceFailure', 'sourceId', 'success', 'windowDays', 'windowStart',
        ]);
      }
    }
  });
});

describe('(N) a source the viewer may not address answers one 404', () => {
  it('is byte-identical for a hidden, an unknown and a malformed id', async () => {
    const hidden = await call(EDITOR_B, `${STATUS}/${PRIVATE}`);
    const unknown = await call(EDITOR_B, `${STATUS}/${crypto.randomUUID()}`);
    const malformed = await call(EDITOR_B, `${STATUS}/not-a-uuid`);
    const nearMiss = await call(EDITOR_B, `${STATUS}/${HAND.replace(/.$/, (c) => (c === '0' ? '1' : '0'))}`);
    expect([hidden.status, unknown.status, malformed.status, nearMiss.status]).toEqual([404, 404, 404, 404]);
    expect(new Set([hidden.text, unknown.text, malformed.text, nearMiss.text]).size).toBe(1);
    expect(hidden.json.code).toBe('KNOWLEDGE_SOURCE_NOT_FOUND');
    expect(hidden.text).not.toContain(PRIVATE);
  });
});

// ═══════════ (I) no new index ═══════════

describe('(I) the own get figures use the existing (source_id, occurred_at DESC) index', () => {
  it('plans an index scan on idx_knowledge_get_audit_source with the caller as a filter', async () => {
    const { getStatusSql } = require('../services/KnowledgeSourceStatus');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      const plan = await client.query(`EXPLAIN ${getStatusSql('principal')}`, [HAND, new Date(Date.now() - 7 * 24 * HOUR), EDITOR_A.accountId]);
      const text = plan.rows.map((row: any) => row['QUERY PLAN']).join('\n');
      expect(text).toContain('idx_knowledge_get_audit_source');
      expect(text).toMatch(/Filter: .*caller_principal_id/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it("plans the Account arm's get figures on the same index, with the subtree as a bounded walk (E574)", async () => {
    const { getStatusSql } = require('../services/KnowledgeSourceStatus');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      const plan = await client.query(`EXPLAIN ${getStatusSql('account')}`, [HAND, new Date(Date.now() - 7 * 24 * HOUR), EDITOR_A.accountId]);
      const text = plan.rows.map((row: any) => row['QUERY PLAN']).join('\n');
      expect(text).toContain('idx_knowledge_get_audit_source');
      expect(text).toMatch(/Recursive Union/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('adds no migration: the migrations directory holds no file that mentions these reads', async () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '..', 'migrations');
    for (const file of fs.readdirSync(dir).filter((f: string) => f.endsWith('.sql'))) {
      expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toMatch(/knowledge-source-(status|administration)/);
    }
  });
});

// ═══════════ (E) the Account's own principal chain (last: it seeds rows the earlier exact figures do not count) ═══════════

/** A principal under `parentId`: a Connector, or an Agent bound to a fresh Task. It holds the plain `user` role so a login session of it reads like a person's. */
async function childOf(kind: 'service' | 'agent', parentId: string): Promise<string> {
  const task = kind === 'agent'
    ? String((await pool.query(`INSERT INTO tasks (title, status) VALUES ($1, 'todo') RETURNING id`, [`ksp-agent-task-${tag()}`])).rows[0].id)
    : null;
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, bound_task_id, own_expression)
     VALUES ($1, $2, $2, 'active', 'user', $3, $4, $5::jsonb) RETURNING id`,
    [kind, `ksp-${kind}-${tag()}`, parentId, task, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  return String(created.rows[0].id);
}

/** The CLI login of an Account: the dashboard JWT `relayhall login` caches (a login-session kind). */
async function cliLoginFor(label: string, accountId: string): Promise<Caller> {
  const row = await pool.query('SELECT handle FROM principals WHERE id = $1', [accountId]);
  const token = jwt.sign({ v: 2, sub: accountId, handle: String(row.rows[0].handle), kind: 'human' }, process.env.JWT_SECRET, { expiresIn: '30m' });
  return { label, accountId, headers: { Authorization: `Bearer ${token}` } };
}


/**
 * A principal under `parentId` of any kind, marked as a row the delegation shape checks exempt (the marker the schema
 * gives rows older than the delegation model): the only way a person can sit under an Account. The rule under test
 * reads the principal KIND only, never this marker.
 */
async function exemptChildOf(kind: 'human' | 'service', parentId: string, status: 'active' | 'disabled'): Promise<string> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, legacy_identity)
     VALUES ($1, $2, $2, $3, 'user', $4, TRUE) RETURNING id`,
    [kind, `ksp-exempt-${kind}-${tag()}`, status, parentId]);
  return String(created.rows[0].id);
}

describe("(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575)", () => {
  /** Account A's Connector, that Connector's Agent, an Agent directly under Account A, and Account B's Connector. */
  let A_CONNECTOR: string;
  let A_CONNECTOR_AGENT: string;
  let A_AGENT: string;
  let B_CONNECTOR: string;
  let A_CONNECTOR_SESSION: Caller;
  let A_CONNECTOR_AGENT_SESSION: Caller;
  const line = async (who: Caller) => {
    const answer = await call(who, `${STATUS}/${HAND}`);
    expect({ who: who.label, status: answer.status, audience: answer.json?.audience }).toEqual({ who: who.label, status: 200, audience: 'own' });
    return answer;
  };
  const moved = (after: Answer, before: Answer) => {
    const a = figuresOf(after);
    const b = figuresOf(before);
    return Object.fromEntries(Object.keys(a).map((cls) => [cls, {
      searches: a[cls].searches - b[cls].searches, gets: a[cls].gets - b[cls].gets,
    }]));
  };
  const still = { reached: { searches: 0, gets: 0 }, sourceFailure: { searches: 0, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 } };

  beforeAll(async () => {
    A_CONNECTOR = await childOf('service', EDITOR_A.accountId);
    A_CONNECTOR_AGENT = await childOf('agent', A_CONNECTOR);
    A_AGENT = await childOf('agent', EDITOR_A.accountId);
    B_CONNECTOR = await childOf('service', EDITOR_B.accountId);
    for (const id of [A_CONNECTOR, A_CONNECTOR_AGENT]) await assignServiceSelector(id, [HAND]);
    A_CONNECTOR_SESSION = await sessionFor('a-connector', A_CONNECTOR);
    A_CONNECTOR_AGENT_SESSION = await sessionFor('a-connector-agent', A_CONNECTOR_AGENT);
  });

  it("moves an Account's line with each search and read by its Connector, its Connector's Agent and its own Agent", async () => {
    const before = await line(EDITOR_A);
    await seed([
      { kind: 'search', caller: A_CONNECTOR, source: HAND, outcome: 'answered', hoursAgo: 0.03 },
      { kind: 'get', caller: A_CONNECTOR_AGENT, source: HAND, outcome: 'ok', hoursAgo: 0.02 },
      { kind: 'search', caller: A_AGENT, source: HAND, outcome: 'timedOut', hoursAgo: 0.01 },
    ]);
    const after = await line(EDITOR_A);
    expect(moved(after, before)).toEqual({
      reached: { searches: 1, gets: 1 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 0 },
    });
  });

  it("gives a session of a Connector and of an Agent only its own principal's rows, never its Account's, parent's or sibling's", async () => {
    // Only the rows the previous test seeded are theirs: one answered search for the Connector, one read for its Agent.
    expect(figuresOf(await line(A_CONNECTOR_SESSION))).toEqual({ ...still, reached: { searches: 1, gets: 0 } });
    expect(figuresOf(await line(A_CONNECTOR_AGENT_SESSION))).toEqual({ ...still, reached: { searches: 0, gets: 1 } });
  });

  it("never counts another Account's Connector in an Account's line, while that Account's own line does", async () => {
    const aBefore = await line(EDITOR_A);
    const bBefore = await line(EDITOR_B);
    await seed([{ kind: 'search', caller: B_CONNECTOR, source: HAND, outcome: 'answered', hoursAgo: 0.005 }]);
    expect(withoutWindow((await line(EDITOR_A)).json)).toEqual(withoutWindow(aBefore.json));
    expect(moved(await line(EDITOR_B), bBefore)).toEqual({ ...still, reached: { searches: 1, gets: 0 } });
  });

  it('reads the same line through the CLI login as on the dashboard', async () => {
    const dashboard = await line(EDITOR_A);
    const cli = await line(await cliLoginFor('editor-a-cli', EDITOR_A.accountId));
    expect(withoutWindow(cli.json)).toEqual(withoutWindow(dashboard.json));
  });

  it("keeps a disabled Agent's and a terminated Connector's past searches in the Account's line (E575)", async () => {
    const before = await line(EDITOR_A);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [A_AGENT]);
    await pool.query(`UPDATE principals SET status = 'terminated', terminated_at = now() WHERE id = $1`, [A_CONNECTOR]);
    principalService.invalidatePrincipals([A_AGENT, A_CONNECTOR]);
    const after = await line(EDITOR_A);
    expect(withoutWindow(after.json)).toEqual(withoutWindow(before.json));
    // The rows are the Account's history: its Connector's search, its Connector's Agent's read and its own Agent's timeout.
    expect(after.json.reached.searches).toBeGreaterThanOrEqual(4);
  });

  it("counts only the Account's Connectors and Agents: never a person's row under it, always a disabled marked Connector's (E577, E575)", async () => {
    const person = await exemptChildOf('human', EDITOR_A.accountId, 'active');
    const oldConnector = await exemptChildOf('service', EDITOR_A.accountId, 'disabled');
    const before = await line(EDITOR_A);
    await seed([
      { kind: 'search', caller: person, source: HAND, outcome: 'answered', hoursAgo: 0.004 },
      { kind: 'get', caller: person, source: HAND, outcome: 'ok', hoursAgo: 0.004 },
      { kind: 'search', caller: oldConnector, source: HAND, outcome: 'answered', hoursAgo: 0.003 },
    ]);
    expect(moved(await line(EDITOR_A), before)).toEqual({ ...still, reached: { searches: 1, gets: 0 } });
  });
});

// ═══════════ (M) the status read on MCP and the CLI token (owner rulings E548, E537) ═══════════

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

/** The tool's detailed answer: asserted to be the JSON envelope before it is read, so a concise answer fails at an assertion. */
function detailedOf(text: string): any {
  expect(text.trimStart().startsWith('{')).toBe(true);
  return JSON.parse(text);
}
/** The answer fields both planes carry, without the window start and the root untrusted-data marker MCP adds. */
function envelopeOf(json: any): unknown {
  const { windowStart, __relayhall_untrusted_fields: marker, ...rest } = json ?? {};
  void windowStart; void marker;
  return rest;
}

/** A Connector of `accountId` with exactly `scopes`; its objects its Account's unless `objects` says otherwise. */
async function connectorWith(accountId: string, scopes: string[], label: string, objects: unknown = 'parent'): Promise<Caller & { principalId: string }> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'source pages suite connector', $3::jsonb) RETURNING id`,
    [`ksp-mcp-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects })]);
  const principalId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId, scopes, transport: 'any' }, SYSTEM_ACTOR);
  return { label, accountId, principalId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

describe('(M) the status read on MCP and the CLI token: a bearer reads its OWN rows, MCP is REST (E548, E537)', () => {
  let C_SESSION: Caller;
  let C_BEARER: Caller & { principalId: string };
  let C_NARROW: Caller & { principalId: string };
  let C_NO_CEILING: Caller & { principalId: string };
  let C_NO_OBJECTS: Caller & { principalId: string };
  const statusTool = (who: Caller, source: string, detailed = true) =>
    mcp(who, 'relayhall_knowledge_statistics_get', { source, ...(detailed ? { response_format: 'detailed' } : {}) });

  beforeAll(async () => {
    const c = await makeAccount('editor-c', 'user');
    await assignServiceSelector(c, [HAND, REGISTERED]);
    C_SESSION = await sessionFor('editor-c', c);
    C_BEARER = await connectorWith(c, ['tasks:read', 'knowledge-contents:read', 'services:read'], 'c-connector');
    C_NARROW = await connectorWith(c, ['tasks:read', 'services:read'], 'c-narrow');
    C_NO_CEILING = await connectorWith(c, ['tasks:read', 'knowledge-contents:read'], 'c-no-ceiling');
    C_NO_OBJECTS = await connectorWith(c, ['tasks:read', 'knowledge-contents:read', 'services:read'], 'c-no-objects', []);
    // The Account's own rows and its Connector's: the bearer must see only the Connector's.
    await seed([
      { kind: 'search', caller: c, source: HAND, outcome: 'answered', hoursAgo: 0.2 },
      { kind: 'search', caller: c, source: HAND, outcome: 'answered', hoursAgo: 0.3 },
      { kind: 'get', caller: c, source: HAND, outcome: 'ok', hoursAgo: 0.2 },
      { kind: 'search', caller: C_BEARER.principalId, source: HAND, outcome: 'answered', hoursAgo: 0.1 },
      { kind: 'search', caller: C_BEARER.principalId, source: HAND, outcome: 'timedOut', hoursAgo: 0.1 },
      { kind: 'get', caller: C_BEARER.principalId, source: HAND, outcome: 'source_refused', hoursAgo: 0.1 },
    ]);
  });

  it("the Connector's bearer reads only its OWN principal's rows, never its Account's; the Account's session reads both", async () => {
    const bearer = await call(C_BEARER, `${STATUS}/${HAND}`);
    expect({ status: bearer.status, audience: bearer.json?.audience }).toEqual({ status: 200, audience: 'own' });
    expect(figuresOf(bearer)).toEqual({
      reached: { searches: 1, gets: 0 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 1 },
    });
    const session = await call(C_SESSION, `${STATUS}/${HAND}`);
    expect(figuresOf(session)).toEqual({
      reached: { searches: 3, gets: 1 }, sourceFailure: { searches: 1, gets: 0 }, refusedForCaller: { searches: 0, gets: 1 },
    });
  });

  it('the MCP tool, through the real ingress, returns the envelope REST returns to the same bearer', async () => {
    const rest = await call(C_BEARER, `${STATUS}/${HAND}`);
    const tool = await statusTool(C_BEARER, HAND);
    expect(tool.isError).toBe(false);
    expect(envelopeOf(detailedOf(tool.text))).toEqual(envelopeOf(rest.json));
    const concise = await statusTool(C_BEARER, HAND, false);
    expect(concise.text).toContain('audience: own');
    expect(concise.text).toContain('reached: 1 searches, 0 gets');
  });

  it("the CLI login reads the session's line byte for byte (its token form is the bearer's plane above)", async () => {
    const cli = await call(await cliLoginFor('editor-c-cli', C_SESSION.accountId), `${STATUS}/${HAND}`);
    expect(withoutWindow(cli.json)).toEqual(withoutWindow((await call(C_SESSION, `${STATUS}/${HAND}`)).json));
  });

  it('a source outside the set, an unknown id and a malformed id are ONE 404 on REST and ONE error on MCP', async () => {
    const ids = [PRIVATE, crypto.randomUUID(), 'not-a-uuid'];
    const rests = await Promise.all(ids.map((id) => call(C_BEARER, `${STATUS}/${id}`)));
    const tools = await Promise.all(ids.map((id) => statusTool(C_BEARER, id)));
    expect(rests.map((answer) => answer.status)).toEqual([404, 404, 404]);
    expect(new Set(rests.map((answer) => answer.text)).size).toBe(1);
    expect(rests[0].json.code).toBe('KNOWLEDGE_SOURCE_NOT_FOUND');
    expect(tools.every((tool) => tool.isError)).toBe(true);
    expect(new Set(tools.map((tool) => tool.text)).size).toBe(1);
    expect(tools[0].text).toContain('[KNOWLEDGE_SOURCE_NOT_FOUND]');
  });

  it('a bearer that may not READ its source list (no knowledge-contents:read) addresses no source: the same 404', async () => {
    const narrow = await call(C_NARROW, `${STATUS}/${HAND}`);
    const outside = await call(C_BEARER, `${STATUS}/${PRIVATE}`);
    expect([narrow.status, narrow.text]).toEqual([404, outside.text]);
  });

  it("a Connector whose own objects are [] gets the same 404 on REST and over MCP for a source its Account reads", async () => {
    // The Account reads the source; the Connector's own authority (own ∩ parent) does not, as GET /services/{id} says.
    expect((await call(C_SESSION, `${STATUS}/${HAND}`)).status).toBe(200);
    expect((await call(C_NO_OBJECTS, `/services/${HAND}`)).status).toBe(404);
    const unknown = crypto.randomUUID();
    const rest = await call(C_NO_OBJECTS, `${STATUS}/${HAND}`);
    const restUnknown = await call(C_NO_OBJECTS, `${STATUS}/${unknown}`);
    expect({ status: rest.status, text: rest.text }).toEqual({ status: 404, text: restUnknown.text });
    const tool = await statusTool(C_NO_OBJECTS, HAND);
    const toolUnknown = await statusTool(C_NO_OBJECTS, unknown);
    expect([tool.isError, toolUnknown.isError]).toEqual([true, true]);
    expect(tool.text).toBe(toolUnknown.text);
    expect(tool.text).toContain('[KNOWLEDGE_SOURCE_NOT_FOUND]');
  });

  it('a bearer without services:read is refused at the route ceiling, on REST and over MCP', async () => {
    const rest = await call(C_NO_CEILING, `${STATUS}/${HAND}`);
    const tool = await statusTool(C_NO_CEILING, HAND);
    expect(rest.status).toBe(403);
    expect(rest.text).toContain('services:read');
    expect(tool.isError).toBe(true);
    expect(tool.text).toContain('(HTTP 403)');
    expect(tool.text).toContain('services:read');
  });

  it('the administration list and the registration reads answer the CLI login exactly as the session, and refuse every bearer', async () => {
    const adminCli = await cliLoginFor('admin-cli', ADMIN.accountId);
    for (const path of [ADMIN_LIST, '/knowledge-source-registrations', `/knowledge-source-registrations/${REGISTERED}`]) {
      const session = await call(ADMIN, path);
      const cli = await call(adminCli, path);
      expect({ path, status: session.status }).toEqual({ path, status: 200 });
      expect({ path, text: cli.text }).toEqual({ path, text: session.text });
      for (const bearer of [C_BEARER, ACCOUNT_BEARER, ROOT_BEARER]) {
        const refused = await call(bearer, path);
        expect({ path, bearer: bearer.label, status: refused.status }).toEqual({ path, bearer: bearer.label, status: 403 });
      }
    }
  });
});
