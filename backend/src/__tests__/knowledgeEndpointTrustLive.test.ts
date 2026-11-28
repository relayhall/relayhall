/**
 * D1-d (the D1 container-profile design, choice C5, owner ruling E500): the
 * per-Service pinned trust dial and "Replace endpoint certificate", over a REAL
 * PostgreSQL and the PRODUCTION routers.
 *
 * It measures, on stored rows:
 *
 *   (M) migration 175: it re-applies cleanly (in a rolled-back transaction);
 *       its CHECKs are pinned BY NAME; a pinned row stays pinned for life (the
 *       trigger), and every existing row is `default`.
 *   (P) a format /2 registration records the endpoint certificate in the same
 *       act and pins the Service: the search reaches the source through that
 *       certificate alone, with NO test trust anchor, while a format /1
 *       registration still dials the default store (refused for the same
 *       self-signed source). A Service pinned to a DIFFERENT certificate with
 *       the same name is refused, nothing sent.
 *   (G) "Replace endpoint certificate" passes the registration gate: every
 *       bearer (a root bearer included) and every non-administrator session is
 *       refused and audited as denied, nothing written; no MCP tool names it.
 *   (S) its step-up is bound to (knowledge.source.certificate_replace, the NEW
 *       fingerprint): none, another action's and another fingerprint's are
 *       refused, nothing written, nothing spent.
 *   (R) refusals by name before any step-up is spent: an unconfirmed
 *       fingerprint, a certificate whose sha256 is not the confirmed one, a
 *       chain, a certificate that does not name the endpoint, the same
 *       certificate, a source that is not pinned, an unknown Service.
 *   (A) the act: the row is re-pinned in one transaction, its revision is NOT
 *       changed (the lifecycle exporter pins it), ONE audit row carries the old
 *       and the new fingerprint, the step-up is spent, and the next search
 *       reaches the source through the new certificate.
 *
 * DESTRUCTIVE: writes principals, services, registrations, step-up tokens and
 * audit rows. It refuses any deployment database and any non-local host, and
 * FAILS — never skips — without a disposable one.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { replayInRolledBackTransaction } from './support/migrationReplay';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the pinned trust dial is measured on stored service, '
    + 'registration, step-up and audit rows, so this suite never skips. Load database/init.sql into a disposable '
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
  throw new Error('The pinned trust dial suite refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname, DB_PORT: parsed.port || '5432', DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username), DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test', RELAYHALL_SESSIONS: 'on', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
});
const ASSERTION_KEY = crypto.generateKeyPairSync('ed25519').privateKey;
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({
  'trust-run': (ASSERTION_KEY.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'trust-run';
process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ 'trust-handle': crypto.randomBytes(32).toString('base64') });
process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'trust-handle';
process.env.RELAYHALL_TELEMETRY_PEPPERS = process.env.RELAYHALL_TELEMETRY_PEPPERS
  || JSON.stringify({ testpepper: Buffer.alloc(32, 31).toString('base64') });
process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER || 'testpepper';
delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;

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
const { MCP_TOOLS } = require('../mcp/registry');
const { KnowledgeSearchStubSource } = require('./support/knowledgeSearchStubSource');

jest.setTimeout(240_000);

const MIGRATION_FILE = path.join(__dirname, '..', 'migrations', '175_knowledge_endpoint_trust.sql');
const REGISTER = 'knowledge.source.register';
const REPLACE = 'knowledge.source.certificate_replace';
const BASE = '/knowledge-source-registrations';

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Answer { status: number; json: any; text: string }

async function call(who: Caller, method: string, routePath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sha256Of = (pem: string): string => crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('hex');
const display = (sha: string): string => (sha.toUpperCase().match(/.{2}/g) ?? []).join(':');

function firstExternalIpv4(): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

async function makeAccount(role: string | null, label: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $2, 'active', $3) RETURNING id`,
    [`ept-${label}-${tag()}`, `EPT ${label}`, role]);
  return String(result.rows[0].id);
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function connectorOf(accountId: string, scopes: string[]): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'pinned trust drill connector', $3::jsonb) RETURNING id`,
    [`ept-connector-${tag()}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })]);
  const id = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: id, scopes, label: `ept-${tag()}`, transport: 'any' });
  return { label: 'connector', principalId: id, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

async function rootBearerFor(accountId: string): Promise<Caller> {
  const created = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id)
     VALUES ('service', $1, $1, 'active', 'user', $2) RETURNING id`, [`ept-bearer-${tag()}`, accountId]);
  const bearerId = String(created.rows[0].id);
  const issued = await principalService.issueCredential({ principalId: bearerId, scopes: ['principals:read'], label: 'ept', transport: 'api' });
  await pool.query('UPDATE principals SET parent_principal_id = NULL WHERE id = $1', [bearerId]);
  await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [issued.credentialId, JSON.stringify(['root'])]);
  principalService.invalidatePrincipals([bearerId]);
  return { label: 'root-bearer', principalId: bearerId, headers: { Authorization: `Bearer ${issued.fullKey}` } };
}

const DESCRIPTOR_V2 = {
  options: [],
  knowledgeSource: {
    classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
    compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'],
  },
};

async function stepUp(principalId: string, targetId: string, action: string): Promise<{ token: string; tokenId: string }> {
  return stepUpService.mint(principalId, action, targetId, 'password');
}

async function tokenConsumed(tokenId: string): Promise<boolean> {
  const row = await pool.query('SELECT consumed_at FROM step_up_tokens WHERE id = $1', [tokenId]);
  return row.rows[0]?.consumed_at != null;
}

async function pinOf(serviceId: string): Promise<{ trust: string; sha: string | null; revision: string }> {
  const row = (await pool.query(
    'SELECT knowledge_endpoint_trust, knowledge_endpoint_certificate_sha256, revision FROM services WHERE id = $1', [serviceId])).rows[0];
  return { trust: row.knowledge_endpoint_trust, sha: row.knowledge_endpoint_certificate_sha256, revision: String(row.revision) };
}

async function replaceDenials(serviceId: string | null, refusal: string): Promise<number> {
  const rows = await pool.query(
    `SELECT 1 FROM audit_events WHERE action = $1 AND outcome = 'denied' AND resource_type = 'service'
        AND resource_id IS NOT DISTINCT FROM $2 AND metadata->>'refusal' = $3`, [REPLACE, serviceId, refusal]);
  return rows.rows.length;
}

async function probe(sql: string, params: unknown[] = []): Promise<{ admitted: boolean; message: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query(sql, params);
      return { admitted: true, message: '' };
    } catch (error: any) {
      return { admitted: false, message: String(error?.message ?? error) };
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

// Two stubs with the SAME name (common name and subjectAltName), each its own certificate.
const STUB_A = new KnowledgeSearchStubSource('ept-search-stub');
const STUB_B = new KnowledgeSearchStubSource('ept-search-stub');
const CREDENTIALS: Record<string, { bearer: string }> = {};

let ADMIN: Caller;
let ADMIN_TWO: Caller;
let EDITOR: Caller;
let ROOT_BEARER: Caller;
let ACCOUNT_BEARER: Caller;
let READER: Caller;
let readerAccount: string;

beforeAll(async () => {
  const probeDb = await pool.query('SELECT current_database() AS db');
  expect(String(probeDb.rows[0].db)).toBe(TEST_DB_NAME);
  const address = firstExternalIpv4();
  expect(address).not.toBeNull();
  await STUB_A.start(address as string);
  await STUB_B.start(address as string);
  const a = new crypto.X509Certificate(STUB_A.certificate.cert);
  const b = new crypto.X509Certificate(STUB_B.certificate.cert);
  expect([a.subject, a.subjectAltName]).toEqual([b.subject, b.subjectAltName]);
  expect(sha256Of(STUB_A.certificate.cert)).not.toBe(sha256Of(STUB_B.certificate.cert));
  STUB_A.bearer = crypto.randomBytes(24).toString('base64url');
  STUB_B.bearer = STUB_A.bearer;
  STUB_A.jwks = [{ ...(crypto.createPublicKey(ASSERTION_KEY).export({ format: 'jwk' }) as Record<string, string>), kid: 'trust-run', alg: 'EdDSA', use: 'sig' }];
  STUB_B.jwks = STUB_A.jwks;

  await new Promise<void>((resolve) => { server = buildApp().listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  ADMIN = await sessionFor('admin', await makeAccount('admin', 'admin'));
  ADMIN_TWO = await sessionFor('admin-two', await makeAccount('admin', 'admin-two'));
  EDITOR = await sessionFor('editor', await makeAccount('editor', 'editor'));
  ROOT_BEARER = await rootBearerFor(ADMIN.principalId);
  ACCOUNT_BEARER = await connectorOf(ADMIN.principalId, ['services:write', 'services:read']);
  readerAccount = await makeAccount('user', 'reader');
  READER = await connectorOf(readerAccount, ['knowledge-contents:read']);
});

afterAll(async () => {
  delete process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS;
  await STUB_A.stop();
  await STUB_B.stop();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

/** Register one source through the production route; returns its Service id. */
async function register(input: { stub: any; schema: 1 | 2; pinPem?: string; slug: string }): Promise<string> {
  // A format /1 bundle's fingerprint is an upload-time check only: a fresh
  // one per registration keeps the duplicate-fingerprint refusal out of the way.
  const fingerprint = input.schema === 2 ? sha256Of(input.pinPem ?? input.stub.certificate.cert) : crypto.randomBytes(32).toString('hex');
  const bundle: Record<string, unknown> = {
    schema: `rh.knowledge-source.registration/${input.schema}`,
    name: `Pinned ${input.slug}`, slug: input.slug,
    endpoint: input.stub.url(`/${input.slug}/search`),
    descriptor: DESCRIPTOR_V2,
    certificateSha256: fingerprint,
    ...(input.schema === 2 ? { certificatePem: input.pinPem ?? input.stub.certificate.cert } : {}),
  };
  const token = await stepUp(ADMIN.principalId, fingerprint, REGISTER);
  const answer = await call(ADMIN, 'POST', BASE, {
    bundle, confirmedFingerprint: display(fingerprint), confirmation: 'checked',
    allowedNetworks: [`${input.stub.host}/32`], stepUpToken: token.token,
  });
  expect({ slug: input.slug, status: answer.status, code: answer.json?.code }).toEqual({ slug: input.slug, status: 201, code: undefined });
  const serviceId = String(answer.json.registration.service.id);
  // The operator's step, the stubs' view of the source, and the reader's grant.
  CREDENTIALS[`knowledge-source/${input.slug}`] = { bearer: input.stub.bearer };
  process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify(CREDENTIALS);
  for (const stub of [STUB_A, STUB_B]) {
    stub.sources.set(input.slug, {
      slug: input.slug, sourceId: serviceId, compartmentId: crypto.randomUUID(), categories: ['relaybrain:note'],
      archiveCategories: [], archiveReaders: new Set<string>(),
    });
  }
  const granted = await call(ADMIN, 'POST', '/grants', { granteeType: 'principal', granteeId: readerAccount, resourceType: 'service', resourceId: serviceId, verb: 'read' });
  expect(granted.status).toBe(201);
  return serviceId;
}

async function search(serviceId: string): Promise<any> {
  const answer = await call(READER, 'POST', '/knowledge-queries', { protocol_version: 2, q: 'pinned needle', sources: [serviceId] });
  expect(answer.status).toBe(200);
  return answer.json;
}

// ═══════════ (M) migration 175 ═══════════

describe('(M) migration 175', () => {
  it('re-applies cleanly and changes nothing, in a rolled-back transaction', async () => {
    const sql = fs.readFileSync(MIGRATION_FILE, 'utf8');
    await replayInRolledBackTransaction(pool, 'the replay of migration 175', async (client) => {
      await client.query(sql);
      await client.query(sql);
    });
    const columns = await pool.query(
      `SELECT column_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'services' AND column_name LIKE 'knowledge_endpoint_%' ORDER BY column_name`);
    expect(columns.rows.map((row: any) => [row.column_name, row.is_nullable])).toEqual([
      ['knowledge_endpoint_certificate_pem', 'YES'], ['knowledge_endpoint_certificate_sha256', 'YES'], ['knowledge_endpoint_trust', 'NO'],
    ]);
    expect(String(columns.rows[2].column_default)).toContain("'default'");
  });

  it('pins its CHECKs by name, and a pinned row stays pinned for life', async () => {
    const service = await pool.query(
      `INSERT INTO services (slug, name, description, kind) VALUES ($1, 'm', '', 'service') RETURNING id, knowledge_endpoint_trust`, [`ept-m-${tag()}`]);
    const id = String(service.rows[0].id);
    expect(service.rows[0].knowledge_endpoint_trust).toBe('default');
    // Certificates of its own, so a failure here leaves no stub's fingerprint behind for the later tests.
    const pem = generateSelfSignedCertificate({ commonName: 'ept-m', dnsNames: ['ept-m.invalid'] }).cert;
    const set = (trust: string, cert: string | null, sha: string | null) => probe(
      `UPDATE services SET knowledge_endpoint_trust = $2, knowledge_endpoint_certificate_pem = $3, knowledge_endpoint_certificate_sha256 = $4 WHERE id = $1`,
      [id, trust, cert, sha]);
    expect(await set('pinned', pem, sha256Of(pem))).toEqual({ admitted: true, message: '' });
    // An unknown mode breaks both CHECKs; with the coherence CHECK set aside
    // (inside the rolled-back probe) the mode CHECK answers by its own name.
    const modeOnly = await probe(
      `DO $$ BEGIN
         ALTER TABLE services DROP CONSTRAINT knowledge_endpoint_trust_certificate;
         UPDATE services SET knowledge_endpoint_trust = 'trusted', knowledge_endpoint_certificate_pem = NULL,
                knowledge_endpoint_certificate_sha256 = NULL WHERE id = '${id}';
       END $$`);
    expect(modeOnly.message).toContain('knowledge_endpoint_trust_mode');
    expect((await set('pinned', null, sha256Of(pem))).message).toContain('knowledge_endpoint_trust_certificate');
    expect((await set('pinned', pem, 'AB'.repeat(32))).message).toContain('knowledge_endpoint_trust_certificate');
    expect((await set('default', pem, sha256Of(pem))).message).toContain('knowledge_endpoint_trust_certificate');
    await pool.query(
      `UPDATE services SET knowledge_endpoint_trust = 'pinned', knowledge_endpoint_certificate_pem = $2, knowledge_endpoint_certificate_sha256 = $3 WHERE id = $1`,
      [id, pem, sha256Of(pem)]);
    // The trigger as the migration FILE defines it, re-applied inside the rolled-back probe.
    const migrationText = fs.readFileSync(MIGRATION_FILE, 'utf8');
    const forLife = await (async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(migrationText);
        await client.query(`UPDATE services SET knowledge_endpoint_trust = 'default', knowledge_endpoint_certificate_pem = NULL,
          knowledge_endpoint_certificate_sha256 = NULL WHERE id = $1`, [id]);
        return '';
      } catch (error: any) {
        return String(error?.message ?? error);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    })();
    expect(forLife).toContain('knowledge_endpoint_trust_pinned_for_life');
    // A new certificate on a pinned row is what the replace act writes.
    const other = generateSelfSignedCertificate({ commonName: 'ept-m', dnsNames: ['ept-m.invalid'] }).cert;
    expect(await probe('UPDATE services SET knowledge_endpoint_certificate_pem = $2, knowledge_endpoint_certificate_sha256 = $3 WHERE id = $1',
      [id, other, sha256Of(other)])).toEqual({ admitted: true, message: '' });
    await pool.query('DELETE FROM services WHERE id = $1', [id]);
  });
});

// ═══════════ (P) the pinned dial through the production routers ═══════════

let PINNED_ID: string;

describe('(P) a format /2 registration pins the Service; its search trusts exactly that certificate', () => {
  it('a /2 registration records the certificate and pins the row in the same act, with one audit row', async () => {
    const slug = `ept-pinned-${tag()}`;
    PINNED_ID = await register({ stub: STUB_A, schema: 2, slug });
    expect(await pinOf(PINNED_ID)).toMatchObject({ trust: 'pinned', sha: sha256Of(STUB_A.certificate.cert) });
    const audits = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = $1 AND outcome = 'success' AND resource_type = 'service' AND resource_id = $2`, [REGISTER, PINNED_ID]);
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].metadata).toMatchObject({ endpointTrust: 'pinned', certificateSha256: sha256Of(STUB_A.certificate.cert) });
    const state = await call(ADMIN, 'GET', `${BASE}/${PINNED_ID}`);
    expect(state.json.registration.trust).toMatchObject({
      mode: 'pinned', certificate: { sha256: sha256Of(STUB_A.certificate.cert), current: true },
      replace: { path: `${BASE}/${PINNED_ID}/endpoint-certificate`, stepUpAction: REPLACE },
    });
  });

  it('the administration read (the Knowledge page) reports the pinned source as pinned, with the pinned fingerprint', async () => {
    const list = await call(ADMIN, 'GET', '/knowledge-source-administration');
    expect(list.status).toBe(200);
    const source = (list.json.sources as any[]).find((entry) => entry.id === PINNED_ID);
    expect(source?.registration?.trust).toMatchObject({ mode: 'pinned', certificate: { sha256: sha256Of(STUB_A.certificate.cert) } });
  });

  it('the search reaches the pinned source with no test trust anchor', async () => {
    const sent = STUB_A.requests.length;
    const answer = await search(PINNED_ID);
    expect(answer.coverage.answered).toEqual([PINNED_ID]);
    expect(STUB_A.requests.length).toBe(sent + 1);
  });

  it('a format /1 registration of the same kind of source still dials the default store, which refuses it', async () => {
    const slug = `ept-default-${tag()}`;
    const id = await register({ stub: STUB_B, schema: 1, slug });
    expect(await pinOf(id)).toMatchObject({ trust: 'default', sha: null });
    const sent = STUB_B.requests.length;
    const answer = await search(id);
    expect(answer.coverage.unavailable).toEqual([{ id, reason: 'transport' }]);
    expect(STUB_B.requests.length).toBe(sent);
    const state = await call(ADMIN, 'GET', `${BASE}/${id}`);
    expect(state.json.registration.trust).toEqual({ mode: 'default', certificate: null, replace: null });
  });
});

// ═══════════ "Replace endpoint certificate" ═══════════

describe('"Replace endpoint certificate": a session + step-up act on a pinned source', () => {
  // A source at STUB_B pinned to STUB_A's certificate: the same name, a different certificate.
  let serviceId: string;
  let revision: string;
  // A third certificate with the same name, for the step-up drill after the act.
  const STUB_C = new KnowledgeSearchStubSource('ept-search-stub');
  const NEW_PEM = (): string => STUB_B.certificate.cert;
  const NEW_SHA = (): string => sha256Of(NEW_PEM());
  const replace = (who: Caller, body: Record<string, unknown>, id = serviceId) =>
    call(who, 'POST', `${BASE}/${id}/endpoint-certificate`, body);

  beforeAll(async () => {
    const slug = `ept-replace-${tag()}`;
    // Registered pinned to STUB_B's own certificate, then re-pinned below.
    const token = await stepUp(ADMIN.principalId, NEW_SHA(), REGISTER);
    const answer = await call(ADMIN, 'POST', BASE, {
      bundle: {
        schema: 'rh.knowledge-source.registration/2', name: `Replace ${slug}`, slug,
        endpoint: STUB_B.url(`/${slug}/search`), descriptor: DESCRIPTOR_V2,
        certificateSha256: NEW_SHA(), certificatePem: NEW_PEM(),
      },
      confirmedFingerprint: NEW_SHA(), confirmation: 'typed', allowedNetworks: [`${STUB_B.host}/32`], stepUpToken: token.token,
    });
    expect(answer.status).toBe(201);
    serviceId = String(answer.json.registration.service.id);
    CREDENTIALS[`knowledge-source/${slug}`] = { bearer: STUB_B.bearer };
    process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS = JSON.stringify(CREDENTIALS);
    for (const stub of [STUB_A, STUB_B]) {
      stub.sources.set(slug, { slug, sourceId: serviceId, compartmentId: crypto.randomUUID(), categories: ['relaybrain:note'], archiveCategories: [], archiveReaders: new Set<string>() });
    }
    expect((await call(ADMIN, 'POST', '/grants', { granteeType: 'principal', granteeId: readerAccount, resourceType: 'service', resourceId: serviceId, verb: 'read' })).status).toBe(201);
    // Re-pin it to STUB_A's certificate (the same name, another certificate): the
    // state a gateway is in after its pair was staged but before the act.
    await pool.query(`UPDATE services SET knowledge_endpoint_trust = 'pinned', knowledge_endpoint_certificate_pem = $2,
        knowledge_endpoint_certificate_sha256 = $3 WHERE id = $1`,
      [serviceId, STUB_A.certificate.cert, sha256Of(STUB_A.certificate.cert)]);
    revision = (await pinOf(serviceId)).revision;
    await STUB_C.start(STUB_B.host);
  });
  afterAll(async () => { await STUB_C.stop(); });

  it('a different certificate with the same name is refused at the dial, nothing sent', async () => {
    const sent = STUB_B.requests.length;
    const answer = await search(serviceId);
    expect(answer.coverage.unavailable).toEqual([{ id: serviceId, reason: 'transport' }]);
    expect(STUB_B.requests.length).toBe(sent);
  });

  it('(G) every bearer and every non-administrator session is refused, audited, nothing written; no MCP tool names it', async () => {
    const before = await pinOf(serviceId);
    for (const [who, code] of [
      [ROOT_BEARER, 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION'],
      [ACCOUNT_BEARER, 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION'],
      [EDITOR, 'KNOWLEDGE_SOURCE_REGISTER_REQUIRES_ADMINISTRATOR'],
    ] as Array<[Caller, string]>) {
      const deniedBefore = await replaceDenials(serviceId, code);
      const answer = await replace(who, { certificatePem: NEW_PEM(), confirmedFingerprint: NEW_SHA(), confirmation: 'checked' });
      expect({ who: who.label, status: answer.status, code: answer.json?.code }).toEqual({ who: who.label, status: 403, code });
      expect(await replaceDenials(serviceId, code)).toBe(deniedBefore + 1);
    }
    expect(await pinOf(serviceId)).toEqual(before);
    for (const tool of MCP_TOOLS) expect(JSON.stringify({ name: tool.name, description: tool.description })).not.toMatch(/endpoint-certificate|certificate_replace/);
  });

  it('(R) refusals by name before any step-up is spent', async () => {
    const before = await pinOf(serviceId);
    const chain = `${NEW_PEM()}${STUB_A.certificate.cert}`;
    const cases: Array<[string, Record<string, unknown>, number, string, string?]> = [
      ['an unconfirmed fingerprint', { certificatePem: NEW_PEM(), confirmedFingerprint: sha256Of(STUB_A.certificate.cert), confirmation: 'checked' }, 422, 'REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH'],
      ['no confirmation method', { certificatePem: NEW_PEM(), confirmedFingerprint: NEW_SHA() }, 422, 'REGISTRATION_CONFIRMATION_INVALID'],
      ['a chain', { certificatePem: chain, confirmedFingerprint: NEW_SHA(), confirmation: 'checked' }, 422, 'REGISTRATION_CERTIFICATE_NOT_ONE'],
      ['a stale expected current certificate', { certificatePem: NEW_PEM(), confirmedFingerprint: NEW_SHA(), confirmation: 'checked', expectedCurrentSha256: NEW_SHA() }, 409, 'REGISTRATION_CERTIFICATE_STALE'],
      ['the certificate already pinned', { certificatePem: STUB_A.certificate.cert, confirmedFingerprint: sha256Of(STUB_A.certificate.cert), confirmation: 'checked' }, 409, 'REGISTRATION_CERTIFICATE_UNCHANGED'],
      ['an unknown field', { certificatePem: NEW_PEM(), confirmedFingerprint: NEW_SHA(), confirmation: 'checked', bearer: 'x' }, 400, 'UNKNOWN_FIELD'],
    ];
    for (const [label, body, status, code] of cases) {
      const target = String(body.confirmedFingerprint ?? NEW_SHA());
      const token = await stepUp(ADMIN.principalId, target, REPLACE);
      const deniedBefore = await replaceDenials(serviceId, code);
      const answer = await replace(ADMIN, { ...body, stepUpToken: token.token });
      expect({ label, status: answer.status, code: answer.json?.code }).toEqual({ label, status, code });
      expect({ label, consumed: await tokenConsumed(token.tokenId) }).toEqual({ label, consumed: false });
      expect({ label, audited: await replaceDenials(serviceId, code) }).toEqual({ label, audited: deniedBefore + 1 });
    }
    expect(await pinOf(serviceId)).toEqual(before);
  });

  it('(R) a source that is not pinned, and an unknown Service, are refused by name', async () => {
    const slug = `ept-unpinned-${tag()}`;
    const unpinned = await register({ stub: STUB_B, schema: 1, slug });
    const token = await stepUp(ADMIN.principalId, NEW_SHA(), REPLACE);
    const answer = await replace(ADMIN, { certificatePem: NEW_PEM(), confirmedFingerprint: NEW_SHA(), confirmation: 'checked', stepUpToken: token.token }, unpinned);
    expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 409, code: 'REGISTRATION_NOT_PINNED' });
    expect(await tokenConsumed(token.tokenId)).toBe(false);
    expect(await pinOf(unpinned)).toMatchObject({ trust: 'default', sha: null });
    const unknown = await replace(ADMIN, { certificatePem: NEW_PEM(), confirmedFingerprint: NEW_SHA(), confirmation: 'checked', stepUpToken: token.token }, crypto.randomUUID());
    expect({ status: unknown.status, code: unknown.json?.code }).toEqual({ status: 404, code: 'REGISTRATION_NOT_FOUND' });
  });

  it('(A) the act re-pins the row in one transaction, keeps the revision, writes ONE audit row, and the next search trusts the new certificate', async () => {
    const token = await stepUp(ADMIN.principalId, NEW_SHA(), REPLACE);
    const answer = await replace(ADMIN, {
      certificatePem: NEW_PEM(), confirmedFingerprint: display(NEW_SHA()), confirmation: 'typed',
      expectedCurrentSha256: sha256Of(STUB_A.certificate.cert), stepUpToken: token.token,
    });
    expect(answer.status).toBe(200);
    expect(answer.json.registration.trust).toMatchObject({ mode: 'pinned', certificate: { sha256: NEW_SHA() } });
    expect(await pinOf(serviceId)).toEqual({ trust: 'pinned', sha: NEW_SHA(), revision });
    expect(await tokenConsumed(token.tokenId)).toBe(true);
    const audits = await pool.query(
      `SELECT actor_principal_id, auth_method, metadata FROM audit_events
        WHERE action = $1 AND outcome = 'success' AND resource_type = 'service' AND resource_id = $2`, [REPLACE, serviceId]);
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]).toMatchObject({
      actor_principal_id: ADMIN.principalId, auth_method: 'session',
      metadata: { previousCertificateSha256: sha256Of(STUB_A.certificate.cert), certificateSha256: NEW_SHA(), fingerprintConfirmation: 'typed', stepUpTokenId: token.tokenId },
    });
    // The return bundle names the certificate the core trusts now.
    const returned = await call(ADMIN, 'GET', `${BASE}/${serviceId}/return-bundle`);
    expect(returned.json.certificateSha256).toBe(NEW_SHA());
    const sent = STUB_B.requests.length;
    const searched = await search(serviceId);
    expect(searched.coverage.answered).toEqual([serviceId]);
    expect(STUB_B.requests.length).toBe(sent + 1);
    // Back to a certificate another pinned Service presents: refused by name, nothing spent.
    const back = await stepUp(ADMIN.principalId, sha256Of(STUB_A.certificate.cert), REPLACE);
    const taken = await replace(ADMIN, { certificatePem: STUB_A.certificate.cert, confirmedFingerprint: sha256Of(STUB_A.certificate.cert), confirmation: 'checked', stepUpToken: back.token });
    expect({ status: taken.status, code: taken.json?.code }).toEqual({ status: 409, code: 'REGISTRATION_FINGERPRINT_TAKEN' });
    expect(await tokenConsumed(back.tokenId)).toBe(false);
    expect(await pinOf(serviceId)).toEqual({ trust: 'pinned', sha: NEW_SHA(), revision });
  });
  it('(S) after the act, the step-up is bound to the action and the NEW fingerprint: none, another action\'s, another fingerprint\'s and another Account\'s are refused', async () => {
    const before = await pinOf(serviceId);
    const none = await replace(ADMIN, { certificatePem: STUB_C.certificate.cert, confirmedFingerprint: sha256Of(STUB_C.certificate.cert), confirmation: 'checked' });
    expect(none.status).toBe(403);
    expect(none.json).toMatchObject({ code: 'STEP_UP_REQUIRED', stepUp: { action: REPLACE, targetId: sha256Of(STUB_C.certificate.cert) } });
    for (const minted of [
      await stepUp(ADMIN.principalId, sha256Of(STUB_C.certificate.cert), REGISTER),
      await stepUp(ADMIN.principalId, NEW_SHA(), REPLACE),
      await stepUp(ADMIN_TWO.principalId, sha256Of(STUB_C.certificate.cert), REPLACE),
    ]) {
      const answer = await replace(ADMIN, { certificatePem: STUB_C.certificate.cert, confirmedFingerprint: sha256Of(STUB_C.certificate.cert), confirmation: 'checked', stepUpToken: minted.token });
      expect({ status: answer.status, code: answer.json?.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
      expect(await tokenConsumed(minted.tokenId)).toBe(false);
    }
    expect(await pinOf(serviceId)).toEqual(before);
    expect(await replaceDenials(serviceId, 'STEP_UP_REQUIRED')).toBeGreaterThanOrEqual(4);
  });

});

// ═══════════ the core function (the E597 amendment §4.4/§6 shape) ═══════════

describe('the core function runs in the transaction of its caller, burns no step-up and records the evidence it is given', () => {
  const TWIN = new KnowledgeSearchStubSource('ept-search-stub');
  const NEXT = new KnowledgeSearchStubSource('ept-search-stub');
  beforeAll(async () => { await TWIN.start(STUB_A.host); await NEXT.start(STUB_A.host); TWIN.bearer = STUB_A.bearer; });
  afterAll(async () => { await TWIN.stop(); await NEXT.stop(); });

  it('refuses a stale expected certificate, applies with the current one, names the evidence, and rolls back with its caller', async () => {
    const { applyEndpointCertificateReplacement } = require('../services/KnowledgeSourceRegistration');
    const { parseEndpointCertificate } = require('../services/KnowledgeEndpointTrust');
    const id = await register({ stub: TWIN, schema: 2, slug: `ept-core-${tag()}` });
    const current = (await pinOf(id)).sha as string;
    const next = parseEndpointCertificate(NEXT.certificate.cert);
    const approvalId = crypto.randomUUID();
    const tokenId = crypto.randomUUID();
    const base = {
      serviceId: id, certificate: next, confirmation: { mode: 'checked', value: next.sha256 }, principalId: ADMIN.principalId,
      actor: { principalId: ADMIN.principalId, handle: 'core-drill', authMethod: 'session' },
      evidence: { tokenId, method: 'password', approvalId },
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stale = await applyEndpointCertificateReplacement(client, { ...base, expectedCurrentSha256: next.sha256 })
        .then(() => 'applied', (e: any) => String(e?.code));
      expect(stale).toBe('REGISTRATION_CERTIFICATE_STALE');
      // The confirmed VALUE is re-compared in the transaction (E597 section 4.4.2).
      const unconfirmed = await applyEndpointCertificateReplacement(client, {
        ...base, confirmation: { mode: 'typed', value: current }, expectedCurrentSha256: current,
      }).then(() => 'applied', (e: any) => String(e?.code));
      expect(unconfirmed).toBe('REGISTRATION_FINGERPRINT_NOT_CONFIRMED');
      const applied = await applyEndpointCertificateReplacement(client, { ...base, expectedCurrentSha256: current });
      expect(applied.knowledge_endpoint_certificate_sha256).toBe(next.sha256);
      const audit = await client.query(
        `SELECT metadata FROM audit_events WHERE action = $1 AND resource_id = $2 AND outcome = 'success'`, [REPLACE, id]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].metadata).toMatchObject({ previousCertificateSha256: current, certificateSha256: next.sha256, stepUpTokenId: tokenId, approvalId });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect((await pinOf(id)).sha).toBe(current);
    expect((await pool.query(`SELECT 1 FROM audit_events WHERE action = $1 AND resource_id = $2 AND outcome = 'success'`, [REPLACE, id])).rows).toEqual([]);
  });
});
