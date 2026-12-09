/**
 * RF-4 slice B — the seed of an appointed Main's keys, live (owner rulings
 * E717, E697, E703; review items 4.1-4.3 and 4.5-4.10).
 *
 * Every appointment door seeds the Connector's existing non-mcp keys to their
 * stored list in its own transaction: the owner-control route, the
 * identity.main_appointment approval and the OAuth Main transition (4.1). The
 * seed covers keys in rotation grace, which are still accepted (4.2). A key
 * whose narrowing was decided carries a seeded stamp, and the E697 seed script
 * never touches it again, so a lift stays lifted (4.3). A narrowing that cannot
 * be computed refuses the act; nothing is stored or appointed un-narrowed
 * (4.5). My connections reads the resolver's own OAuth facts (4.6). Audit
 * `scopeSource` follows the key (4.7). The live receipt is the only source of an
 * OAuth Main transition (4.8). The switch is validated at boot (4.9). The
 * identity.main_appointment apply refuses a decider who is not the owning
 * Account (m27 for this target). A role promotion never widens a seeded
 * credential (E755): a stamped key with an empty narrowing, a key narrowed
 * before the stamp, an OAuth token and the live receipt all gain the new role's
 * scopes in their narrowing, through a demotion and a re-promotion too. E776
 * extends that to every live credential of an appointed Main, stamped or not,
 * and a promotion's narrowing does not count as a decided one for the E697 seed.
 * E773: an edit that takes a Main key off holds:write writes the narrowing that
 * keeps it at what it requested. E779 and E780 pin two owner-ruled intended
 * behaviours (an Agent under a Main follows the role; a re-appointment after a
 * promotion lets an mcp-pinned key derive the new role).
 *
 * Against a REAL disposable PostgreSQL through the production router.
 * scripts/main-key-seeding-mutations.py withdraws each guard in turn.
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { spawnSync } from 'child_process';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required: the Main key seeding live drill runs against a disposable PostgreSQL database.');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable =
  ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (
  !['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)
) {
  throw new Error('the Main key seeding live drill refuses a non-disposable database target');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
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
const { stepUpService } = require('../services/StepUpService');
const { oauthAuthorizationService } = require('../services/OAuthAuthorizationService');
const { oauthClientMetadataService } = require('../services/OAuthClientMetadataService');
const { applyIdentityMainAppointmentTarget } = require('../services/IdentityAndConnectorChangeTargets');
const { authorityEditExecutor, credentialState } = require('../services/AuthorityEditExecutor');
const { delegationService } = require('../services/DelegationService');
const { principalRoleService } = require('../services/PrincipalRoleService');
const { scopesForRole, delegableScopes } = require('../utils/identityScopes');
const { SEEDED_STAMP_KEY } = require('../utils/mainKeySeed');
const { runSeedMainNarrowing } = require('../../scripts/seed-main-narrowing');
const oauthRoutes = require('../routes/oauth').default;
const { OAUTH_ROUTE_PATH } = require('../utils/oauthMetadata');
const mcpRoutes = require('../mcp/httpRoute').default;
const { MCP_ROUTE_PATH } = require('../mcp/httpRoute');

jest.setTimeout(180_000);

let server: http.Server;
let origin: string;

function buildApp(): any {
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(express.urlencoded({ extended: true }));
  app.use(OAUTH_ROUTE_PATH, oauthRoutes);
  app.use(MCP_ROUTE_PATH, mcpRoutes);
  registerProtectedRoutes((mountPath: string, ...handlers: any[]) => {
    app.use(mountPath, authMiddleware, sharedAuthorizationMiddleware, ...handlers);
  });
  app.use(apiErrorHandler);
  return app;
}

interface Caller { label: string; principalId: string; headers: Record<string, string> }
interface Key { credentialId: string; token: string }
interface Answer { status: number; json: any }

const tag = (): string => crypto.randomBytes(5).toString('hex');
const sorted = (arr: readonly string[]): string[] => [...new Set(arr)].sort();
const SYSTEM = { handle: 'system', authMethod: 'system' as const };
const baseOf = (role: string): string[] => sorted(delegableScopes(scopesForRole(role)));
const ADMIN_ONLY = (scopes: string[]): string[] => scopes.filter((s) => s.endsWith(':admin'));

async function call(who: { headers: Record<string, string> }, method: string, route: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `rf4b-${crypto.randomUUID()}`, ...who.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

const bearer = (key: Key) => ({ headers: { Authorization: `Bearer ${key.token}` } });

/** The /principals/me envelope of a key: over REST, or over MCP whoami (detailed) for an mcp-pinned key. */
async function whoami(key: Key): Promise<{ status: number; json: any }> {
  principalService.clearCacheForTests();
  const transport = (await pool.query('SELECT transport FROM principal_credentials WHERE id = $1', [key.credentialId])).rows[0]?.transport;
  if (transport !== 'mcp') return call(bearer(key), 'GET', '/principals/me');
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relayhall_principal_whoami', arguments: { response_format: 'detailed' } } }),
  });
  const body: any = await response.json().catch(() => null);
  const text = String(body?.result?.content?.[0]?.text ?? '');
  const start = text.indexOf('{');
  return { status: body?.result && !body.result.isError && start >= 0 ? 200 : response.status === 200 ? 500 : response.status, json: start >= 0 ? JSON.parse(text.slice(start)) : null };
}

/** What a key holds on the request path, and from where. */
async function holds(key: Key): Promise<{ status: number; scopes: string[]; source: string | null }> {
  const me = await whoami(key);
  return { status: me.status, scopes: sorted(me.json?.scopes ?? []), source: me.json?.authority?.source ?? null };
}

async function makeAccount(role: string, label: string): Promise<Caller & { id: string; handle: string; role: string }> {
  const handle = `rf4b-${label}-${tag()}`;
  const row = (await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role])).rows[0];
  const id = String(row.id);
  const minted = await loginSessionService.mint({ principalId: id });
  return { label, id, handle, role, principalId: id, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function stepUp(principalId: string, action: string, targetId: string): Promise<string> {
  return (await stepUpService.mint(principalId, action, targetId.toLowerCase(), 'password')).token;
}

/** A direct Service Connector of `accountId` (own() parent), not appointed. */
async function connector(accountId: string, label: string, sourceTag: string | null = null): Promise<string> {
  const handle = `rf4b-conn-${label}-${tag()}`;
  const row = (await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, own_expression, source_tag)
     VALUES ('service', $1, $1, 'active', $2, $3::jsonb, $4) RETURNING id`,
    [handle, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' }), sourceTag])).rows[0];
  return String(row.id);
}

async function issue(principalId: string, scopes: string[], transport: 'any' | 'api' | 'mcp'): Promise<Key> {
  const issued = await principalService.issueCredential({ principalId, scopes, transport, label: `rf4b-${tag()}` }, SYSTEM);
  return { credentialId: issued.credentialId, token: issued.fullKey };
}

async function rotate(key: Key, graceHours = 48): Promise<Key> {
  const rotated = await principalService.rotateCredential(key.credentialId, graceHours, SYSTEM);
  return { credentialId: rotated!.credentialId, token: rotated!.fullKey };
}

async function row(credentialId: string): Promise<{ scopes: string[]; narrowed: string[]; stamped: boolean; graced: boolean }> {
  const r = (await pool.query(
    'SELECT scopes, narrowed_scopes, metadata, grace_until FROM principal_credentials WHERE id = $1', [credentialId])).rows[0];
  return { scopes: sorted(r.scopes), narrowed: sorted(r.narrowed_scopes), stamped: r.metadata?.[SEEDED_STAMP_KEY] !== undefined, graced: r.grace_until !== null };
}

async function appointByRoute(owner: Caller, connectorId: string): Promise<Answer> {
  return call(owner, 'POST', `/principals/${connectorId}/owner-control`, {
    enabled: true,
    reason: 'RF-4 seeding drill appointment',
    stepUpToken: await stepUp(owner.principalId, 'principal.owner_control', connectorId),
  });
}

async function ownerControl(connectorId: string): Promise<string | null> {
  const r = (await pool.query('SELECT owner_control_account_id::text AS a FROM principals WHERE id = $1', [connectorId])).rows[0];
  return r?.a ?? null;
}

/** OAuth 2.1 authorization-code + PKCE exchange: an OAuth-provisioned Connector and its token. */
async function oauthConnector(
  account: { id: string; handle: string; role: string }, grantedScopes: string[],
  clientId = `https://oauth.example.com/clients/rf4b-${tag()}.json`,
): Promise<{ connectorId: string; token: Key }> {
  const redirectUri = 'http://127.0.0.1:43111/oauth/callback';
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  await pool.query(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, document, document_sha256)
     VALUES ($1, $2, $3::jsonb, '{}'::jsonb, $4) ON CONFLICT (client_id) DO NOTHING`,
    [clientId, `OAuth App ${clientId}`, JSON.stringify([redirectUri]), '0'.repeat(64)]);
  const spy = jest.spyOn(oauthClientMetadataService, 'resolve').mockResolvedValue({
    clientId, clientName: `OAuth App ${clientId}`, clientUri: clientId, redirectUris: [redirectUri],
    grantTypes: ['authorization_code'], responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
  });
  try {
    const pending = await oauthAuthorizationService.beginAuthorization({
      clientId, redirectUri, responseType: 'code', codeChallenge, codeChallengeMethod: 'S256',
      scope: grantedScopes.join(' '), state: 'state-rf4b', resource: null, boardEndpoint: `${origin}/api`,
    });
    const decided = await oauthAuthorizationService.decide(
      { requestId: pending.id, accountPrincipalId: account.id, accountRole: account.role, approve: true, grantedScopes },
      { principalId: account.id, handle: account.handle, authMethod: 'session' });
    const code = new URL(decided.redirectTo).searchParams.get('code');
    const tokenRes = await fetch(`${origin}${OAUTH_ROUTE_PATH}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: codeVerifier }),
    });
    const tokenJson: any = await tokenRes.json();
    expect(tokenRes.status).toBe(200);
    const req = (await pool.query(
      'SELECT connector_principal_id, credential_id FROM oauth_authorization_requests WHERE id = $1', [pending.id])).rows[0];
    return { connectorId: String(req.connector_principal_id), token: { credentialId: String(req.credential_id), token: String(tokenJson.access_token) } };
  } finally {
    spy.mockRestore();
  }
}

/**
 * A Connector registered through POST /services (so My connections lists it) whose origin is OAuth
 * (`source_tag oauth:`, one of the resolver's two OAuth facts), with one key of `transport`.
 */
async function oauthOriginConnector(owner: Caller, scopes: string[], transport: 'any' | 'api'): Promise<{ connectorId: string; key: Key }> {
  const slug = `rf4b-oauth-origin-${tag()}`;
  const registered = await call(owner, 'POST', '/services', {
    slug, name: slug, description: 'RF-4 seeding drill connector of OAuth origin.', kind: 'connector',
    issueCredential: { scopes, label: slug, transport },
  });
  expect(registered.status).toBe(201);
  const connectorId = String((await pool.query('SELECT principal_id FROM services WHERE slug = $1', [slug])).rows[0].principal_id);
  await pool.query(`UPDATE principals SET source_tag = $2 WHERE id = $1`, [connectorId, `oauth:${slug}`]);
  return {
    connectorId,
    key: { credentialId: String(registered.json.onboarding.credential.credentialId), token: String(registered.json.onboarding.credential.secretOnce) },
  };
}

async function transition(owner: Caller, connectorId: string): Promise<{ review: Answer; approved: Answer }> {
  const review = await call(owner, 'GET', `/principals/${connectorId}/owner-control/oauth-transition`);
  expect(review.status).toBe(200);
  const approved = await call(owner, 'POST', `/principals/${connectorId}/owner-control/oauth-transition`, {
    reviewToken: review.json.reviewToken,
    reason: 'RF-4 seeding drill OAuth Main transition',
    stepUpToken: await stepUp(owner.principalId, 'principal.oauth_main_transition', connectorId),
  });
  return { review, approved };
}

beforeAll(async () => {
  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(() => {
  delete process.env.RELAYHALL_MAIN_DERIVATION;
  delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('RF-4 slice B: every appointment door seeds the Main keys (E717), live', () => {
  it('4.1 approval + 4.2: an identity.main_appointment decided by the owning admin Account seeds the api key, its graced predecessor and an any key to their stored lists, leaves the mcp key unseeded, and with the switch on none of them holds a *:admin scope', async () => {
    const owner = await makeAccount('admin', 'appr-owner');
    const filer = await makeAccount('operator', 'appr-filer');
    const connId = await connector(owner.id, 'appr');
    const predecessor = await issue(connId, ['tasks:read'], 'api');
    const live = await rotate(predecessor);
    const anyKey = await issue(connId, ['tasks:read', 'reports:read'], 'any');
    const mcpKey = await issue(connId, ['tasks:read'], 'mcp');
    expect((await row(predecessor.credentialId)).graced).toBe(true);
    for (const k of [predecessor, live, anyKey, mcpKey]) expect((await row(k.credentialId)).narrowed).toEqual([]);

    const filerConn = await connector(filer.id, 'appr-filer');
    const filerKey = await issue(filerConn, ['principals:read', 'principals:admin', 'services:read', 'services:write'], 'any');
    const filed = await call(bearer(filerKey), 'POST', '/delegation/access-requests', {
      kind: 'change', reason: 'RF-4 seeding drill: appoint the owner Main by approval',
      targetType: 'identity.main_appointment', targetId: connId, change: { enabled: true },
    });
    expect(filed.status).toBe(202);
    const approvalId = String(filed.json.approval.id);
    const decided = await call(owner, 'POST', `/approvals/${approvalId}/approve`, {
      stepUpToken: await stepUp(owner.principalId, 'approval.decide', approvalId),
    });
    expect(decided.status).toBe(200);
    expect(await ownerControl(connId)).toBe(owner.id);

    const base = baseOf('admin');
    for (const [k, stored] of [[predecessor, ['tasks:read']], [live, ['tasks:read']], [anyKey, ['reports:read', 'tasks:read']]] as Array<[Key, string[]]>) {
      const r = await row(k.credentialId);
      expect({ id: k.credentialId, narrowed: r.narrowed, stamped: r.stamped })
        .toEqual({ id: k.credentialId, narrowed: base.filter((s) => !stored.includes(s)), stamped: true });
    }
    expect((await row(mcpKey.credentialId)).narrowed).toEqual([]);

    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    for (const [k, stored] of [[predecessor, ['tasks:read']], [live, ['tasks:read']], [anyKey, ['reports:read', 'tasks:read']]] as Array<[Key, string[]]>) {
      const h = await holds(k);
      expect({ status: h.status, scopes: h.scopes, admin: ADMIN_ONLY(h.scopes) }).toEqual({ status: 200, scopes: sorted(stored), admin: [] });
    }
    // The mcp key derives in full (E717).
    expect((await holds(mcpKey)).scopes).toEqual(base);
  });

  it('4.1 OAuth transition: the transition seeds the OAuth Connector\'s any key to its stored list (shown by the review first), keeps the seed out of the receipt, and with the switch on the any key holds only its stored list while the OAuth token derives', async () => {
    const owner = await makeAccount('admin', 'oauth-owner');
    const { connectorId, token } = await oauthConnector(owner, ['tasks:read']);
    const anyKey = await issue(connectorId, ['tasks:read', 'reports:read'], 'any');
    expect((await row(anyKey.credentialId)).narrowed).toEqual([]);
    const base = baseOf('admin');
    const storedList = ['reports:read', 'tasks:read'];

    const { review, approved } = await transition(owner, connectorId);
    const shown = review.json.liveCredentials.find((c: any) => c.id === anyKey.credentialId);
    expect(sorted(shown.resultingScopes)).toEqual(storedList);
    expect(approved.status).toBe(200);

    const r = await row(anyKey.credentialId);
    expect({ narrowed: r.narrowed, stamped: r.stamped }).toEqual({ narrowed: base.filter((s) => !storedList.includes(s)), stamped: true });
    expect((await row(token.credentialId)).narrowed).toEqual([]);
    const receipt = (await pool.query(
      'SELECT narrowed_scopes FROM oauth_main_transitions WHERE connector_principal_id = $1 AND withdrawn_at IS NULL', [connectorId])).rows[0];
    expect(receipt.narrowed_scopes).toEqual([]);

    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const h = await holds(anyKey);
    expect({ status: h.status, scopes: h.scopes, admin: ADMIN_ONLY(h.scopes) }).toEqual({ status: 200, scopes: storedList, admin: [] });
    const t = await holds(token);
    expect({ status: t.status, source: t.source, scopes: t.scopes }).toEqual({ status: 200, source: 'account-role', scopes: base });
  });

  it('m29 / 4.1 route: the owner-control route seeds a live api key to its stored list and stamps it', async () => {
    const owner = await makeAccount('user', 'route-owner');
    const connId = await connector(owner.id, 'route');
    const key = await issue(connId, ['tasks:read', 'reports:read'], 'api');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    expect(await row(key.credentialId)).toEqual({
      scopes: ['reports:read', 'tasks:read'], narrowed: baseOf('user').filter((s) => s !== 'tasks:read' && s !== 'reports:read'), stamped: true, graced: false,
    });
  });

  it('4.2 + E755 leftover: the owner-control route seeds a key in rotation grace; after a user to operator promotion with the switch on, the graced and the live key still hold only their stored list', async () => {
    const owner = await makeAccount('user', 'grace-owner');
    const connId = await connector(owner.id, 'grace');
    const predecessor = await issue(connId, ['tasks:read'], 'api');
    const live = await rotate(predecessor);
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    for (const k of [predecessor, live]) {
      const r = await row(k.credentialId);
      expect({ id: k.credentialId, narrowed: r.narrowed }).toEqual({ id: k.credentialId, narrowed: baseOf('user').filter((s) => s !== 'tasks:read') });
    }
    const root = await makeAccount('admin', 'grace-root');
    expect((await call(root, 'POST', `/principals/${owner.id}/role`, { role: 'operator' })).status).toBe(200);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    for (const k of [predecessor, live]) {
      const h = await holds(k);
      expect({ id: k.credentialId, status: h.status, scopes: h.scopes }).toEqual({ id: k.credentialId, status: 200, scopes: ['tasks:read'] });
    }
  });

  /** A legacy appointment (appointed before any seed ran): its key is unseeded and unstamped. */
  async function legacyMainKey(owner: Caller & { id: string }, label: string): Promise<{ connId: string; key: Key }> {
    const connId = await connector(owner.id, label);
    const key = await issue(connId, ['tasks:read'], 'api');
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connId, owner.id]);
    return { connId, key };
  }

  /** With the switch on, the owner narrows a Main key to tasks:read, then lifts it back to the whole role (empty narrowing). */
  async function narrowThenLiftAll(owner: Caller, key: Key, base: string[]): Promise<void> {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    for (const scopes of [['tasks:read'], base]) {
      const edited = await call(owner, 'PATCH', `/credentials/${key.credentialId}`, {
        scopes, lifetime: { choice: 'keep' },
        stepUpToken: await stepUp(owner.principalId, 'credential.edit', key.credentialId),
      });
      expect(edited.status).toBe(200);
    }
    delete process.env.RELAYHALL_MAIN_DERIVATION;
  }

  it('4.3 lift: a lift on a seeded key survives two E697 runs, an unstamped key with a narrowing is left alone, and an untouched unstamped key on an appointed Main is still seeded and stamped', async () => {
    const owner = await makeAccount('user', 'lift-owner');
    const connId = await connector(owner.id, 'lift');
    const seededKey = await issue(connId, ['tasks:read'], 'api');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    const base = baseOf('user');
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const lifted = await call(owner, 'PATCH', `/credentials/${seededKey.credentialId}`, {
      scopes: ['tasks:read', 'projects:read'], lifetime: { choice: 'keep' },
      stepUpToken: await stepUp(owner.principalId, 'credential.edit', seededKey.credentialId),
    });
    expect(lifted.status).toBe(200);
    delete process.env.RELAYHALL_MAIN_DERIVATION;
    const liftedNarrowing = base.filter((s) => s !== 'tasks:read' && s !== 'projects:read');
    const legacyNarrowed = await legacyMainKey(owner, 'lift-legacy-narrowed');
    await pool.query(`UPDATE principal_credentials SET narrowed_scopes = '["projects:write"]'::jsonb WHERE id = $1`, [legacyNarrowed.key.credentialId]);
    const untouched = await legacyMainKey(owner, 'lift-untouched');

    await runSeedMainNarrowing(['--apply']);
    await runSeedMainNarrowing(['--apply']);
    expect((await row(seededKey.credentialId)).narrowed).toEqual(liftedNarrowing);
    expect((await row(legacyNarrowed.key.credentialId)).narrowed).toEqual(['projects:write']);
    expect(await row(untouched.key.credentialId)).toEqual({ scopes: ['tasks:read'], narrowed: base.filter((s) => s !== 'tasks:read'), stamped: true, graced: false });
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect((await holds(seededKey)).scopes).toEqual(['projects:read', 'tasks:read']);
  });

  it('4.3 edit stamp: an edit of an appointed Main key stamps it seeded', async () => {
    const owner = await makeAccount('user', 'stamp-owner');
    const { key } = await legacyMainKey(owner, 'stamp');
    expect((await row(key.credentialId)).stamped).toBe(false);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const edited = await call(owner, 'PATCH', `/credentials/${key.credentialId}`, {
      scopes: ['tasks:read'], lifetime: { choice: 'keep' },
      stepUpToken: await stepUp(owner.principalId, 'credential.edit', key.credentialId),
    });
    expect(edited.status).toBe(200);
    expect((await row(key.credentialId)).stamped).toBe(true);
  });

  it('4.3 emptied: a key the owner narrowed and then lifted back to an empty narrowing is not re-narrowed by E697', async () => {
    const owner = await makeAccount('user', 'empty-owner');
    const base = baseOf('user');
    const { key } = await legacyMainKey(owner, 'empty');
    await narrowThenLiftAll(owner, key, base);
    expect((await row(key.credentialId)).narrowed).toEqual([]);
    await runSeedMainNarrowing(['--apply']);
    expect((await row(key.credentialId)).narrowed).toEqual([]);
  });

  it('4.3 rotation: the successor of a stamped key carries the stamp, so E697 leaves its empty narrowing alone', async () => {
    const owner = await makeAccount('user', 'rot-owner');
    const base = baseOf('user');
    const { key } = await legacyMainKey(owner, 'rot');
    await narrowThenLiftAll(owner, key, base);
    const successor = await rotate(key);
    expect(await row(successor.credentialId)).toMatchObject({ narrowed: [], stamped: true });
    await runSeedMainNarrowing(['--apply']);
    expect((await row(successor.credentialId)).narrowed).toEqual([]);
  });

  const BROKEN_OWN = `UPDATE principals SET own_expression = '{"scopes": 5, "objects": "parent"}'::jsonb WHERE id = ANY($1::uuid[])`;
  const HEALED_OWN = `UPDATE principals SET own_expression = '{"scopes": "parent", "objects": "parent"}'::jsonb WHERE id = ANY($1::uuid[])`;

  it('4.5 issue: a new key on an appointed Main whose narrowing cannot be computed is refused and nothing is stored', async () => {
    const owner = await makeAccount('user', 'fail-owner');
    const appointed = await connector(owner.id, 'fail-appointed');
    await issue(appointed, ['tasks:read'], 'api');
    expect((await appointByRoute(owner, appointed)).status).toBe(200);
    // A stored own() the evaluator cannot read makes the chain unresolvable.
    await pool.query(BROKEN_OWN, [[appointed]]);
    try {
      const count = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM principal_credentials WHERE principal_id = $1', [appointed])).rows[0].n);
      const before = await count();
      await expect(principalService.issueCredential({ principalId: appointed, scopes: ['tasks:read'], transport: 'api', label: 'rf4b-fail' }, SYSTEM))
        .rejects.toMatchObject({ code: 'MAIN_NARROWING_UNRESOLVED' });
      expect(await count()).toBe(before);
    } finally {
      // Leave no unresolvable chain behind for the next test or suite on this database.
      await pool.query(HEALED_OWN, [[appointed]]);
    }
  });

  it('4.5 seed: a seed whose chain cannot be resolved fails - the appointment is refused and nothing is appointed, and the E697 seed stops rather than skipping a Main', async () => {
    const owner = await makeAccount('user', 'seedfail-owner');
    const fresh = await connector(owner.id, 'seedfail-fresh');
    const freshKey = await issue(fresh, ['tasks:read'], 'api');
    const { connId: legacy } = await legacyMainKey(owner, 'seedfail-legacy');
    await pool.query(BROKEN_OWN, [[fresh, legacy]]);
    try {
      const refused = await appointByRoute(owner, fresh);
      expect(refused.status).toBe(500);
      expect(await ownerControl(fresh)).toBeNull();
      expect((await row(freshKey.credentialId)).narrowed).toEqual([]);
      await expect(authorityEditExecutor.seedMainConnectorCredentials(pool, legacy, { seed: 'E697', dryRun: true })).rejects.toThrow();
    } finally {
      await pool.query(HEALED_OWN, [[fresh, legacy]]);
    }
  });

  it('4.6: with the switch on, My connections reports the same source and scopes as the request path for the keys of a transitioned and of an untransitioned appointed Connector of OAuth origin', async () => {
    const owner = await makeAccount('user', 'mc-owner');
    const transitioned = await oauthOriginConnector(owner, ['tasks:read', 'reports:read'], 'any');
    expect((await transition(owner, transitioned.connectorId)).approved.status).toBe(200);
    const plainClick = await oauthOriginConnector(owner, ['tasks:read', 'reports:read'], 'any');
    // An earlier plain click (before E714): appointed, no transition receipt.
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [plainClick.connectorId, owner.id]);

    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    principalService.clearCacheForTests();
    const page = await call(owner, 'GET', '/principals/me/connectors');
    expect(page.status).toBe(200);
    const shown = new Map<string, any>();
    for (const c of page.json.connectors) for (const cred of c.credentials) shown.set(String(cred.id), cred);
    const seen: Record<string, unknown> = {};
    const truth: Record<string, unknown> = {};
    for (const [name, k] of [['transitioned', transitioned.key], ['plainClick', plainClick.key]] as Array<[string, Key]>) {
      const h = await holds(k);
      const s = shown.get(k.credentialId);
      seen[name] = { source: s?.scopeSource ?? null, scopes: sorted(s?.effectiveScopes ?? []) };
      truth[name] = { source: h.source, scopes: h.scopes };
    }
    expect(seen).toEqual(truth);
    expect(truth).toEqual({
      transitioned: { source: 'account-role', scopes: ['reports:read', 'tasks:read'] },
      plainClick: { source: 'credential', scopes: ['reports:read', 'tasks:read'] },
    });
  });

  it('4.7 disposition: with the switch on, the key of an untransitioned appointed Connector of OAuth origin records scopeSource credential on its Task disposition', async () => {
    const owner = await makeAccount('user', 'aud-owner');
    const plainClick = await oauthOriginConnector(owner, ['tasks:read', 'tasks:write', 'projects:read'], 'any');
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [plainClick.connectorId, owner.id]);
    const project = await call(owner, 'POST', '/projects', { name: `rf4b-aud-${tag()}`, description: 'RF-4 audit project' });
    expect(project.status).toBe(201);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    principalService.clearCacheForTests();
    // Owner ruling E1417 (Q3c option C): an appointed Main Connector no longer creates a completed Task or
    // Subtask, so its account disposition is exercised through the archive door, which still admits it.
    const refusedTitle = `rf4b-aud-refused-${tag()}`;
    const refused = await call(bearer(plainClick.key), 'POST', '/tasks', {
      title: refusedTitle, project: project.json.project.name, status: 'completed',
      subtasks: [{ text: 'done', status: 'completed' }],
    });
    expect({ status: refused.status, error: refused.json?.error }).toEqual({
      status: 403, error: 'Only an independent Verifier identity can create a completed subtask',
    });
    expect((await pool.query('SELECT id FROM tasks WHERE title = $1', [refusedTitle])).rowCount).toBe(0);
    const task = await call(bearer(plainClick.key), 'POST', '/tasks', {
      title: `rf4b-aud-${tag()}`, project: project.json.project.name,
      subtasks: [{ text: 'open' }],
    });
    expect(task.status).toBe(201);
    expect((await call(bearer(plainClick.key), 'PATCH', `/tasks/${task.json.task.id}`, { status: 'archived' })).status).toBe(200);
    const disposition = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'task.account_disposition' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
      [task.json.task.id])).rows[0]?.metadata;
    expect(disposition?.disposition).toBe('archive-or-restore');
    expect(disposition?.scopeSource).toBe('credential');
  });

  it('4.7 appointment: principal.owner_control records the source of the keys - credential with the switch off, account-role with it on, and credential with it on for a Connector holding no live key', async () => {
    const owner = await makeAccount('user', 'aud2-owner');
    const sourceOf = async (id: string) => (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'principal.owner_control' AND resource_id = $1 AND outcome = 'success' ORDER BY occurred_at DESC LIMIT 1`,
      [id])).rows[0]?.metadata?.scopeSource;
    const offConn = await connector(owner.id, 'aud-off');
    await issue(offConn, ['tasks:read'], 'api');
    expect((await appointByRoute(owner, offConn)).status).toBe(200);
    const onConn = await connector(owner.id, 'aud-on');
    await issue(onConn, ['tasks:read'], 'api');
    const keyless = await connector(owner.id, 'aud-keyless');
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect((await appointByRoute(owner, onConn)).status).toBe(200);
    expect((await appointByRoute(owner, keyless)).status).toBe(200);
    expect({ off: await sourceOf(offConn), on: await sourceOf(onConn), keyless: await sourceOf(keyless) })
      .toEqual({ off: 'credential', on: 'account-role', keyless: 'credential' });
  });

  /** An appointed OAuth Connector with no live receipt (an earlier plain click), its token flagged in metadata; switch on. */
  async function flaggedPlainClick(label: string) {
    const owner = await makeAccount('user', label);
    const plainClick = await oauthConnector(owner, ['tasks:read']);
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [plainClick.connectorId, owner.id]);
    await pool.query(
      `UPDATE principal_credentials SET metadata = metadata || '{"oauth_main_transitioned": true, "oauthMainTransitioned": true, "mainDerivation": "v1"}'::jsonb WHERE id = $1`,
      [plainClick.token.credentialId]);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    return { owner, ...plainClick };
  }

  it('4.8 resolver: with the switch on and no live receipt, a token flagged transitioned in its metadata stays at its consent on the request path', async () => {
    const { token } = await flaggedPlainClick('flag-a');
    const h = await holds(token);
    expect({ status: h.status, source: h.source, scopes: h.scopes }).toEqual({ status: 200, source: 'credential', scopes: ['tasks:read'] });
  });

  it('4.8 disclosure: the same token is not disclosed as transitioned', async () => {
    const { token } = await flaggedPlainClick('flag-b');
    expect((await whoami(token)).json?.authority?.oauthMainTransition).toBe(false);
  });

  it('4.8 edit view: the editor reads the same token as its stored list, not as an account-role key', async () => {
    const { connectorId, token } = await flaggedPlainClick('flag-c');
    const chain = await delegationService.resolveChain(connectorId);
    const credRow = (await pool.query('SELECT * FROM principal_credentials WHERE id = $1', [token.credentialId])).rows[0];
    const state = credentialState(credRow, chain, 'user');
    expect({ scopeSource: state.scopeSource ?? null, scopes: sorted(state.scopes) }).toEqual({ scopeSource: null, scopes: ['tasks:read'] });
  });

  it('m16: a withdrawn receipt is not honoured - after Remove Main and a plain re-appointment, with the switch on the token is back at its consent', async () => {
    const owner = await makeAccount('user', 'm16-owner');
    const { connectorId, token } = await oauthConnector(owner, ['tasks:read']);
    expect((await transition(owner, connectorId)).approved.status).toBe(200);
    const removed = await call(owner, 'POST', `/principals/${connectorId}/owner-control`, { enabled: false, reason: 'RF-4 m16 Remove Main' });
    expect(removed.status).toBe(200);
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connectorId, owner.id]);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const h = await holds(token);
    expect({ status: h.status, source: h.source, scopes: h.scopes }).toEqual({ status: 200, source: 'credential', scopes: ['tasks:read'] });
  });

  it('m18: a stale reviewToken is refused OAUTH_MAIN_TRANSITION_STALE and nothing is appointed, seeded or receipted', async () => {
    const owner = await makeAccount('user', 'm18-owner');
    const { connectorId } = await oauthConnector(owner, ['tasks:read']);
    const review = await call(owner, 'GET', `/principals/${connectorId}/owner-control/oauth-transition`);
    expect(review.status).toBe(200);
    const anyKey = await issue(connectorId, ['tasks:read'], 'any');
    const stale = await call(owner, 'POST', `/principals/${connectorId}/owner-control/oauth-transition`, {
      reviewToken: review.json.reviewToken, reason: 'RF-4 m18 stale review',
      stepUpToken: await stepUp(owner.principalId, 'principal.oauth_main_transition', connectorId),
    });
    expect([stale.status, stale.json?.code]).toEqual([409, 'OAUTH_MAIN_TRANSITION_STALE']);
    expect(await ownerControl(connectorId)).toBeNull();
    expect((await row(anyKey.credentialId)).narrowed).toEqual([]);
    expect(Number((await pool.query('SELECT COUNT(*) AS n FROM oauth_main_transitions WHERE connector_principal_id = $1', [connectorId])).rows[0].n)).toBe(0);
  });

  it('4.9: the server validates the switch at boot - conflicting env names stop the process before it binds; a consistent switch prints one line naming its mode', () => {
    const backend = path.join(__dirname, '..', '..');
    const tsx = path.join(backend, 'node_modules', '.bin', 'tsx');
    const boot = (extra: Record<string, string>) => spawnSync(tsx, ['src/server.ts'], {
      cwd: backend,
      env: { ...process.env, RELAYHALL_BOOT_CHECK: '1', PORT: '0', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ...extra },
      encoding: 'utf8',
      timeout: 120_000,
    });
    const conflicting = boot({ RELAYHALL_MAIN_DERIVATION: 'on', RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: 'off' });
    expect({ status: conflicting.status, bound: /BOOT CHECK OK/.test(conflicting.stdout) }).toEqual({ status: 1, bound: false });
    expect(`${conflicting.stdout}\n${conflicting.stderr}`).toMatch(/BOOT REFUSED: the Main derivation switch is inconsistent/);
    const consistent = boot({ RELAYHALL_MAIN_DERIVATION: 'off', RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: '' });
    expect({ status: consistent.status, bound: /BOOT CHECK OK/.test(consistent.stdout) }).toEqual({ status: 0, bound: true });
    expect(consistent.stdout.match(/\[Boot\] Main derivation switch: [a-z]+.*/g)).toEqual([
      '[Boot] Main derivation switch: off (read from RELAYHALL_MAIN_DERIVATION="off")',
    ]);
  });

  it('m27 (identity.main_appointment): the apply refuses a decider who is not the owning Account of the Connector, and nothing is appointed or seeded', async () => {
    const owner = await makeAccount('user', 'm27-owner');
    const foreign = await makeAccount('admin', 'm27-foreign');
    const connId = await connector(owner.id, 'm27');
    const key = await issue(connId, ['tasks:read'], 'api');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expect(applyIdentityMainAppointmentTarget(
        client,
        { id: crypto.randomUUID(), target_type: 'identity.main_appointment', target_id: connId },
        { enabled: true },
        { deciderPrincipalId: foreign.id, stepUp: { tokenId: crypto.randomUUID(), method: 'password' } },
        { principalId: foreign.id, handle: foreign.handle, authMethod: 'session' },
      )).rejects.toMatchObject({ code: 'OWN_CONNECTOR_REQUIRED' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await ownerControl(connId)).toBeNull();
    expect((await row(key.credentialId)).narrowed).toEqual([]);
  });
});

describe('E755 (RF-4 round 2): a role promotion never widens a seeded credential of an appointed Main, live', () => {
  const minus = (a: readonly string[], b: readonly string[]): string[] => a.filter((s) => !b.includes(s));
  /** What admin adds over user, from the role definitions. */
  const GAINED = (): string[] => minus(baseOf('admin'), baseOf('user'));
  type Owner = Caller & { id: string; handle: string; role: string };

  async function receiptOf(connectorId: string): Promise<string[]> {
    const r = (await pool.query(
      'SELECT narrowed_scopes FROM oauth_main_transitions WHERE connector_principal_id = $1 AND withdrawn_at IS NULL', [connectorId])).rows[0];
    return sorted(r.narrowed_scopes ?? []);
  }

  async function setRole(root: Caller, accountId: string, role: string): Promise<void> {
    const changed = await call(root, 'POST', `/principals/${accountId}/role`, { role });
    expect({ role, status: changed.status, code: changed.json?.code }).toEqual({ role, status: 200, code: undefined });
    principalService.clearCacheForTests();
  }

  /**
   * user to operator, to admin, back to user, and to admin again. After each step every credential holds
   * exactly what it held before the first promotion (so no added scope, and no *:admin): a scope a promotion
   * narrowed does not come back with a re-promotion.
   */
  async function promotionChain(owner: Owner, creds: Key[], mode: 'on' | 'off'): Promise<Map<string, string[]>> {
    process.env.RELAYHALL_MAIN_DERIVATION = mode;
    const before = new Map<string, string[]>();
    for (const k of creds) {
      const h = await holds(k);
      expect({ id: k.credentialId, status: h.status, admin: ADMIN_ONLY(h.scopes) }).toEqual({ id: k.credentialId, status: 200, admin: [] });
      before.set(k.credentialId, h.scopes);
    }
    const root = await makeAccount('admin', 'e755-root');
    for (const role of ['operator', 'admin', 'user', 'admin']) {
      await setRole(root, owner.id, role);
      process.env.RELAYHALL_MAIN_DERIVATION = mode;
      for (const k of creds) {
        const h = await holds(k);
        expect({ mode, role, id: k.credentialId, status: h.status, scopes: h.scopes, admin: ADMIN_ONLY(h.scopes) })
          .toEqual({ mode, role, id: k.credentialId, status: 200, scopes: before.get(k.credentialId), admin: [] });
      }
    }
    return before;
  }

  /** With the switch on and the owner now admin: a widening to tasks:admin is refused without the step-up and applies with it. */
  async function widenWithStepUp(owner: Owner, k: Key, held: string[]): Promise<void> {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const requested = sorted([...held, 'tasks:admin']);
    const bare = await call(owner, 'PATCH', `/credentials/${k.credentialId}`, { scopes: requested, lifetime: { choice: 'keep' } });
    expect(bare.status).toBeGreaterThanOrEqual(400);
    expect((await holds(k)).scopes).toEqual(held);
    const widened = await call(owner, 'PATCH', `/credentials/${k.credentialId}`, {
      scopes: requested, lifetime: { choice: 'keep' },
      stepUpToken: await stepUp(owner.principalId, 'credential.edit', k.credentialId),
    });
    expect([widened.status, widened.json?.code]).toEqual([200, undefined]);
    expect((await holds(k)).scopes).toEqual(requested);
  }

  /** P1: a key that stores the whole user role, seeded at appointment: empty narrowing, stamped. */
  async function p1(): Promise<{ owner: Owner; key: Key }> {
    const owner = await makeAccount('user', 'p1-owner');
    const connId = await connector(owner.id, 'p1');
    const key = await issue(connId, baseOf('user'), 'api');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: [], stamped: true });
    return { owner, key };
  }

  /** P2: a new key on an appointed Main that asked for the whole user role: empty narrowing, stamped by the E703 path. */
  async function p2(): Promise<{ owner: Owner; key: Key }> {
    const owner = await makeAccount('user', 'p2-owner');
    const connId = await connector(owner.id, 'p2');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    const key = await issue(connId, baseOf('user'), 'any');
    expect(await row(key.credentialId)).toMatchObject({ narrowed: [], stamped: true });
    return { owner, key };
  }

  /** P3: a seeded key the owner lifted to the whole user role: stored tasks:read, empty narrowing, stamped. */
  async function p3(): Promise<{ owner: Owner; key: Key }> {
    const owner = await makeAccount('user', 'p3-owner');
    const connId = await connector(owner.id, 'p3');
    const key = await issue(connId, ['tasks:read'], 'api');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const lifted = await call(owner, 'PATCH', `/credentials/${key.credentialId}`, {
      scopes: baseOf('user'), lifetime: { choice: 'keep' },
      stepUpToken: await stepUp(owner.principalId, 'credential.edit', key.credentialId),
    });
    expect(lifted.status).toBe(200);
    delete process.env.RELAYHALL_MAIN_DERIVATION;
    expect(await row(key.credentialId)).toMatchObject({ scopes: ['tasks:read'], narrowed: [], stamped: true });
    return { owner, key };
  }

  /** The token of a transitioned OAuth Main of a user Account: receipt and token narrowing both empty. */
  async function oauthMain(): Promise<{ owner: Owner; key: Key; connectorId: string }> {
    const owner = await makeAccount('user', 'po-owner');
    const { connectorId, token } = await oauthConnector(owner, ['tasks:read']);
    expect((await transition(owner, connectorId)).approved.status).toBe(200);
    expect((await row(token.credentialId)).narrowed).toEqual([]);
    expect(await receiptOf(connectorId)).toEqual([]);
    return { owner, key: token, connectorId };
  }

  it('E755 P1: a key seeded at appointment to the whole user role (empty narrowing, stamped), with the switch on, gains no scope through user to operator, to admin, a demotion and a re-promotion; an explicit widening with step-up still applies', async () => {
    const { owner, key } = await p1();
    expect((await promotionChain(owner, [key], 'on')).get(key.credentialId)).toEqual(baseOf('user'));
    expect((await row(key.credentialId)).narrowed).toEqual(GAINED());
    await widenWithStepUp(owner, key, baseOf('user'));
  });

  it('E755 P2: a new key on an appointed Main that asked for the whole user role (stamped by the new-key narrowing), with the switch on, gains no scope through the same promotions; an explicit widening with step-up still applies', async () => {
    const { owner, key } = await p2();
    expect((await promotionChain(owner, [key], 'on')).get(key.credentialId)).toEqual(baseOf('user'));
    expect((await row(key.credentialId)).narrowed).toEqual(GAINED());
    await widenWithStepUp(owner, key, baseOf('user'));
  });

  it('E755 P3: a key the owner lifted to the whole user role (stored tasks:read, empty narrowing, stamped), with the switch on, gains no scope through the same promotions; an explicit widening with step-up still applies', async () => {
    const { owner, key } = await p3();
    expect((await promotionChain(owner, [key], 'on')).get(key.credentialId)).toEqual(baseOf('user'));
    expect((await row(key.credentialId)).narrowed).toEqual(GAINED());
    await widenWithStepUp(owner, key, baseOf('user'));
  });

  it('E755 OAuth token: the live token of a transitioned OAuth Main (empty narrowing), with the switch on, gains no scope through the same promotions, and its receipt gains what the new role adds; an explicit widening with step-up still applies', async () => {
    const { owner, key, connectorId } = await oauthMain();
    expect((await promotionChain(owner, [key], 'on')).get(key.credentialId)).toEqual(baseOf('user'));
    expect((await row(key.credentialId)).narrowed).toEqual(GAINED());
    expect(await receiptOf(connectorId)).toEqual(GAINED());
    await widenWithStepUp(owner, key, baseOf('user'));
  });

  it('E755 receipt: a live receipt with no live token left gains what the new role adds, so a fresh code exchange after user to admin holds no added scope and no *:admin', async () => {
    const owner = await makeAccount('user', 'rcpt-owner');
    const clientId = `https://oauth.example.com/clients/rf4b-rcpt-${tag()}.json`;
    const first = await oauthConnector(owner, ['tasks:read'], clientId);
    expect((await transition(owner, first.connectorId)).approved.status).toBe(200);
    await pool.query('UPDATE principal_credentials SET revoked_at = clock_timestamp() WHERE id = $1', [first.token.credentialId]);
    await setRole(await makeAccount('admin', 'rcpt-root'), owner.id, 'admin');
    expect(await receiptOf(first.connectorId)).toEqual(GAINED());
    const fresh = await oauthConnector({ ...owner, role: 'admin' }, ['tasks:read'], clientId);
    expect(fresh.connectorId).toBe(first.connectorId);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const h = await holds(fresh.token);
    expect({ status: h.status, scopes: h.scopes, admin: ADMIN_ONLY(h.scopes) }).toEqual({ status: 200, scopes: baseOf('user'), admin: [] });
  });

  it('E755 legacy: a key narrowed before the stamp existed (unstamped, non-empty narrowing) gains what the new role adds', async () => {
    const owner = await makeAccount('user', 'legacy-p-owner');
    const connId = await connector(owner.id, 'legacy-p');
    const key = await issue(connId, ['tasks:read'], 'api');
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connId, owner.id]);
    await pool.query(`UPDATE principal_credentials SET narrowed_scopes = '["projects:write"]'::jsonb WHERE id = $1`, [key.credentialId]);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: ['projects:write'], stamped: false });
    await setRole(await makeAccount('admin', 'legacy-p-root'), owner.id, 'admin');
    expect((await row(key.credentialId)).narrowed).toEqual(sorted(['projects:write', ...GAINED()]));
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const h = await holds(key);
    expect({ status: h.status, scopes: h.scopes }).toEqual({ status: 200, scopes: minus(baseOf('user'), ['projects:write']) });
  });

  it('E755 switch off: through the same promotions the P1, P2 and P3 keys and the OAuth token each hold exactly what they held before', async () => {
    for (const setup of [p1, p2, p3, oauthMain]) {
      const { owner, key } = await setup();
      await promotionChain(owner, [key], 'off');
    }
  });

  // ---- E776: a promotion narrows what the new role adds on EVERY live credential of an appointed Main.
  async function newTask(owner: Owner): Promise<string> {
    const project = await call(owner, 'POST', '/projects', { name: `rf4c-proj-${tag()}`, description: 'promotion drill project' });
    expect(project.status).toBe(201);
    const task = await call(owner, 'POST', '/tasks', { title: `rf4c-task-${tag()}`, project: project.json.project.name });
    expect(task.status).toBe(201);
    return String(task.json.task.id);
  }

  /** A Task of another Account, in progress and unassigned: moving it backwards is the act behind tasks:admin. */
  async function foreignTask(): Promise<string> {
    const id = await newTask(await makeAccount('user', 'e776-foreign'));
    await pool.query(`UPDATE tasks SET status = 'in-progress', owner_principal_id = NULL WHERE id = $1`, [id]);
    return id;
  }
  const taskStatus = async (id: string): Promise<string> =>
    String((await pool.query('SELECT status FROM tasks WHERE id = $1', [id])).rows[0]?.status);

  async function restAdminAct(key: Key): Promise<{ status: number; moved: boolean }> {
    const id = await foreignTask();
    const res = await call(bearer(key), 'PATCH', `/tasks/${id}`, { status: 'ideas', notes: 'promotion drill' });
    return { status: res.status, moved: (await taskStatus(id)) !== 'in-progress' };
  }

  async function mcpTool(token: string, name: string, args: Record<string, unknown>): Promise<boolean> {
    const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body: any = await response.json().catch(() => null);
    return Boolean(body?.result?.isError || body?.error);
  }

  /** The same act over MCP, for a key pinned to it. */
  async function mcpAdminAct(key: Key): Promise<{ isError: boolean; moved: boolean }> {
    const id = await foreignTask();
    await mcpTool(key.token, 'relayhall_brief_compile', { session: true });
    const isError = await mcpTool(key.token, 'relayhall_task_move', { task: id, status: 'ideas' });
    return { isError, moved: (await taskStatus(id)) !== 'in-progress' };
  }

  /** U1: an mcp-pinned key issued before the appointment: the E717 seed skips it, so unstamped with an empty narrowing. */
  async function u1(): Promise<{ owner: Owner; key: Key }> {
    const owner = await makeAccount('user', 'u1-owner');
    const connId = await connector(owner.id, 'u1');
    const key = await issue(connId, ['tasks:read'], 'mcp');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: [], stamped: false });
    return { owner, key };
  }

  /** U2: an old api key on a Main appointed before any seed ran: unstamped with an empty narrowing. */
  async function u2(stored: string[] = ['tasks:read']): Promise<{ owner: Owner; key: Key; connId: string }> {
    const owner = await makeAccount('user', 'u2-owner');
    const connId = await connector(owner.id, 'u2');
    const key = await issue(connId, ['tasks:read'], 'api');
    await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [key.credentialId, JSON.stringify(stored)]);
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connId, owner.id]);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: [], stamped: false });
    return { owner, key, connId };
  }

  async function promoteToAdmin(owner: Owner): Promise<void> {
    await setRole(await makeAccount('admin', 'e776-root'), owner.id, 'admin');
  }

  async function explicitEdit(owner: Owner, k: Key, scopes: string[]): Promise<void> {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const edited = await call(owner, 'PATCH', `/credentials/${k.credentialId}`, {
      scopes: sorted(scopes), lifetime: { choice: 'keep' },
      stepUpToken: await stepUp(owner.principalId, 'credential.edit', k.credentialId),
    });
    expect([edited.status, edited.json?.code]).toEqual([200, undefined]);
    delete process.env.RELAYHALL_MAIN_DERIVATION;
  }

  it('E776 U1: an mcp-pinned key issued before the appointment, with the switch on, stays at the user role through user to operator, to admin, a demotion and a re-promotion, the act behind tasks:admin is refused, and an explicit widening with step-up still applies', async () => {
    const { owner, key } = await u1();
    expect((await promotionChain(owner, [key], 'on')).get(key.credentialId)).toEqual(baseOf('user'));
    expect(await row(key.credentialId)).toMatchObject({ narrowed: GAINED(), stamped: false });
    expect(await mcpAdminAct(key)).toEqual({ isError: true, moved: false });
    await widenWithStepUp(owner, key, baseOf('user'));
    expect(await mcpAdminAct(key)).toEqual({ isError: false, moved: true });
  });

  it('E776 U2: an old api key with no stamp and an empty narrowing, with the switch on, stays at the user role through the same promotions, the act behind tasks:admin is refused, and an explicit widening with step-up still applies', async () => {
    const { owner, key } = await u2();
    expect((await promotionChain(owner, [key], 'on')).get(key.credentialId)).toEqual(baseOf('user'));
    expect(await row(key.credentialId)).toMatchObject({ narrowed: GAINED(), stamped: false });
    expect(await restAdminAct(key)).toEqual({ status: 403, moved: false });
    await widenWithStepUp(owner, key, baseOf('user'));
    expect(await restAdminAct(key)).toEqual({ status: 200, moved: true });
  });

  it('E776 decision door: an approved identity.role change narrows U1 and U2 in its own transaction, as the direct route does', async () => {
    for (const setup of [u1, u2]) {
      const { owner, key } = await setup();
      const root = await makeAccount('admin', 'e776-door');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await principalRoleService.change(client, {
          targetId: owner.id, role: 'admin', issuer: { principalId: root.principalId, issuerRole: 'admin' },
          actor: { handle: root.handle, authMethod: 'session', principalId: root.principalId }, seam: 'promotion drill',
        });
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      principalService.clearCacheForTests();
      expect((await row(key.credentialId)).narrowed).toEqual(GAINED());
      process.env.RELAYHALL_MAIN_DERIVATION = 'on';
      const h = await holds(key);
      expect({ status: h.status, scopes: h.scopes }).toEqual({ status: 200, scopes: baseOf('user') });
      delete process.env.RELAYHALL_MAIN_DERIVATION;
    }
  });

  it('E776 switch off: through the same promotions U1, U2 and an unseeded key that stores a scope only the new role allows each hold exactly what they held before', async () => {
    for (const setup of [u1, u2, () => u2(['tasks:read', 'tasks:admin'])]) {
      const { owner, key } = await setup();
      await promotionChain(owner, [key], 'off');
    }
  });

  it('E776 + E697: U2 promoted and then seeded by E697 ends at its stored list and stamped, and a later E697 run leaves a lift alone', async () => {
    const { owner, key } = await u2();
    await promoteToAdmin(owner);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: GAINED(), stamped: false });
    await runSeedMainNarrowing(['--apply']);
    expect(await row(key.credentialId)).toEqual({ scopes: ['tasks:read'], narrowed: minus(baseOf('admin'), ['tasks:read']), stamped: true, graced: false });
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect((await holds(key)).scopes).toEqual(['tasks:read']);
    await explicitEdit(owner, key, ['tasks:read', 'projects:read']);
    await runSeedMainNarrowing(['--apply']);
    await runSeedMainNarrowing(['--apply']);
    expect((await row(key.credentialId)).narrowed).toEqual(minus(baseOf('admin'), ['projects:read', 'tasks:read']));
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect((await holds(key)).scopes).toEqual(['projects:read', 'tasks:read']);
  });

  it('E776 + E697: the successor of a promoted unseeded key is still seeded by E697', async () => {
    const { owner, key } = await u2();
    await promoteToAdmin(owner);
    const successor = await rotate(key);
    expect(await row(successor.credentialId)).toMatchObject({ narrowed: GAINED(), stamped: false });
    await runSeedMainNarrowing(['--apply']);
    for (const k of [key, successor]) {
      expect(await row(k.credentialId)).toMatchObject({ narrowed: minus(baseOf('admin'), ['tasks:read']), stamped: true });
    }
  });

  it('E776 + E697: a key narrowed before the stamp existed stays decided after a promotion, and a key edited between the promotion and the seed stays as edited', async () => {
    const { owner, key, connId } = await u2();
    await pool.query(`UPDATE principal_credentials SET narrowed_scopes = '["projects:write"]'::jsonb WHERE id = $1`, [key.credentialId]);
    const edited = await issue(connId, ['tasks:read'], 'api');
    await pool.query(`UPDATE principal_credentials SET metadata = metadata - '${SEEDED_STAMP_KEY}', narrowed_scopes = '[]'::jsonb WHERE id = $1`, [edited.credentialId]);
    await promoteToAdmin(owner);
    await explicitEdit(owner, edited, ['tasks:read', 'tasks:admin']);
    const editedNarrowing = (await row(edited.credentialId)).narrowed;
    expect(editedNarrowing).toEqual(minus(baseOf('admin'), ['tasks:admin', 'tasks:read']));
    await runSeedMainNarrowing(['--apply']);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: sorted(['projects:write', ...GAINED()]), stamped: false });
    expect((await row(edited.credentialId)).narrowed).toEqual(editedNarrowing);
  });

  it('E776 + E717: after a promotion a re-appointment seeds U2 to its stored list and leaves the mcp-pinned key at what the promotion left', async () => {
    const { owner, key, connId } = await u2();
    const mcpKey = await issue(connId, ['tasks:read'], 'mcp');
    await pool.query(`UPDATE principal_credentials SET metadata = metadata - '${SEEDED_STAMP_KEY}', narrowed_scopes = '[]'::jsonb WHERE id = $1`, [mcpKey.credentialId]);
    await promoteToAdmin(owner);
    const removed = await call(owner, 'POST', `/principals/${connId}/owner-control`, { enabled: false, reason: 'RF-4 slice C Remove Main' });
    expect(removed.status).toBe(200);
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: minus(baseOf('admin'), ['tasks:read']), stamped: true });
    expect(await row(mcpKey.credentialId)).toMatchObject({ narrowed: GAINED(), stamped: false });
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect((await holds(key)).scopes).toEqual(['tasks:read']);
    expect((await holds(mcpKey)).scopes).toEqual(baseOf('user'));
  });

  it('E776 reach: a promotion narrows a key in rotation grace and leaves a revoked key, an expired key and a key whose grace has lapsed untouched', async () => {
    const { owner, key: graced, connId } = await u2();
    const live = await rotate(graced);
    const dead = async (column: 'revoked_at' | 'expires_at' | 'grace_until', value: string): Promise<Key> => {
      const k = await issue(connId, ['tasks:read'], 'api');
      await pool.query(`UPDATE principal_credentials SET ${column} = ${value}, metadata = metadata - '${SEEDED_STAMP_KEY}', narrowed_scopes = '[]'::jsonb WHERE id = $1`, [k.credentialId]);
      return k;
    };
    const untouched = [
      await dead('revoked_at', 'clock_timestamp()'),
      await dead('expires_at', "clock_timestamp() - interval '1 hour'"),
      await dead('grace_until', "clock_timestamp() - interval '1 hour'"),
    ];
    await promoteToAdmin(owner);
    expect((await row(graced.credentialId)).narrowed).toEqual(GAINED());
    expect((await row(live.credentialId)).narrowed).toEqual(GAINED());
    for (const k of untouched) {
      const raw = (await pool.query('SELECT narrowed_scopes, metadata FROM principal_credentials WHERE id = $1', [k.credentialId])).rows[0];
      expect(raw.narrowed_scopes).toEqual([]);
      expect(Object.keys(raw.metadata ?? {}).filter((name) => /narrowed/.test(name))).toEqual([]);
    }
  });

  it('E776 holds:write: a key that holds only holds:write never derives, so a promotion writes it no narrowing and it keeps what it holds', async () => {
    for (const mode of ['on', 'off'] as const) {
      const owner = await makeAccount('user', 'holds-owner');
      const connId = await connector(owner.id, 'holds');
      const key = await issue(connId, ['holds:write'], 'api');
      await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connId, owner.id]);
      await promotionChain(owner, [key], mode);
      expect(await row(key.credentialId)).toMatchObject({ scopes: ['holds:write'], narrowed: [], stamped: false });
    }
  });

  // ---- RF-4 slice C round 2.
  const intersect = (a: readonly string[], b: readonly string[]): string[] => sorted(a.filter((s) => b.includes(s)));
  const metadataOf = async (credentialId: string): Promise<Record<string, unknown>> =>
    (await pool.query('SELECT metadata FROM principal_credentials WHERE id = $1', [credentialId])).rows[0].metadata ?? {};

  it('E773 holds:write exit: a key issued holds:write on an appointed admin Main, after admin to user to admin or no role change, edited with step-up to tasks:read holds exactly tasks:read with the switch on and off, narrowed to the rest of the role and stamped', async () => {
    for (const editMode of ['on', 'off'] as const) {
      for (const roles of [['user', 'admin'], []]) {
        const owner = await makeAccount('admin', 'hx-owner');
        const connId = await connector(owner.id, 'hx');
        expect((await appointByRoute(owner, connId)).status).toBe(200);
        const issued = await call(owner, 'POST', `/principals/${connId}/credentials`, {
          scopes: ['holds:write'], transport: 'api', label: `rf4c-hx-${tag()}`,
          stepUpToken: await stepUp(owner.principalId, 'credential.issue', connId),
        });
        expect(issued.status).toBe(201);
        const key: Key = { credentialId: String(issued.json.id), token: String(issued.json.secretOnce) };
        expect(await row(key.credentialId)).toMatchObject({ scopes: ['holds:write'], narrowed: [] });
        const root = await makeAccount('admin', 'hx-root');
        for (const role of roles) await setRole(root, owner.id, role);
        process.env.RELAYHALL_MAIN_DERIVATION = editMode;
        const edited = await call(owner, 'PATCH', `/credentials/${key.credentialId}`, {
          scopes: ['tasks:read'], lifetime: { choice: 'keep' },
          stepUpToken: await stepUp(owner.principalId, 'credential.edit', key.credentialId),
        });
        expect({ editMode, roles, status: edited.status, code: edited.json?.code }).toEqual({ editMode, roles, status: 200, code: undefined });
        expect({ editMode, roles, row: await row(key.credentialId) }).toEqual({
          editMode, roles, row: { scopes: ['tasks:read'], narrowed: minus(baseOf('admin'), ['tasks:read']), stamped: true, graced: false },
        });
        for (const mode of ['on', 'off'] as const) {
          process.env.RELAYHALL_MAIN_DERIVATION = mode;
          const h = await holds(key);
          expect({ editMode, roles, mode, status: h.status, scopes: h.scopes }).toEqual({ editMode, roles, mode, status: 200, scopes: ['tasks:read'] });
        }
        delete process.env.RELAYHALL_MAIN_DERIVATION;
      }
    }
  });

  it('E776 record: an unstamped key promoted viewer to user to admin records what both promotions added, so E697 still seeds it and stamps it', async () => {
    const owner = await makeAccount('viewer', 'rec-owner');
    const connId = await connector(owner.id, 'rec');
    const key = await issue(connId, ['tasks:read'], 'api');
    await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connId, owner.id]);
    await pool.query(`UPDATE principal_credentials SET metadata = metadata - '${SEEDED_STAMP_KEY}', narrowed_scopes = '[]'::jsonb WHERE id = $1`, [key.credentialId]);
    const root = await makeAccount('admin', 'rec-root');
    await setRole(root, owner.id, 'user');
    await setRole(root, owner.id, 'admin');
    const added = sorted([...minus(baseOf('user'), baseOf('viewer')), ...minus(baseOf('admin'), baseOf('user'))]);
    expect(minus(baseOf('user'), baseOf('viewer')).length).toBeGreaterThan(0);
    expect(sorted((await metadataOf(key.credentialId)).promotion_narrowed_scopes as string[])).toEqual(added);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: added, stamped: false });
    await runSeedMainNarrowing(['--apply']);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: sorted([...added, ...minus(baseOf('admin'), ['tasks:read'])]), stamped: true });
  });

  it("E776 record: a promotion's record on an OAuth-issued token keeps every other metadata field", async () => {
    const { owner, key } = await oauthMain();
    const before = await metadataOf(key.credentialId);
    expect(before.issued_by).toBe('oauth');
    await promoteToAdmin(owner);
    const after = await metadataOf(key.credentialId);
    expect({ ...after, promotion_narrowed_scopes: sorted(after.promotion_narrowed_scopes as string[]) })
      .toEqual({ ...before, promotion_narrowed_scopes: GAINED() });
  });

  it('E776 holds:write mixed: a key that stores holds:write beside other scopes gets the promoted scopes it stores in its narrowing and holds what it held, switch on and off', async () => {
    for (const mode of ['on', 'off'] as const) {
      const owner = await makeAccount('user', 'mixed-owner');
      const connId = await connector(owner.id, 'mixed');
      const key = await issue(connId, ['holds:write'], 'api');
      const stored = sorted(['holds:write', 'tasks:read', 'tasks:admin']);
      await pool.query('UPDATE principal_credentials SET scopes = $2::jsonb WHERE id = $1', [key.credentialId, JSON.stringify(stored)]);
      await pool.query('UPDATE principals SET owner_control_account_id = $2 WHERE id = $1', [connId, owner.id]);
      expect(intersect(GAINED(), stored).length).toBeGreaterThan(0);
      await promotionChain(owner, [key], mode);
      expect(await row(key.credentialId)).toMatchObject({ scopes: stored, narrowed: intersect(GAINED(), stored) });
    }
  });

  it('E779 (intended): an Agent key minted under an appointed Main at user role regains tasks:write after a demotion to viewer and a re-promotion to user, and never holds a *:admin scope', async () => {
    expect(baseOf('viewer')).not.toContain('tasks:write');
    const owner = await makeAccount('user', 'e779-owner');
    const connId = await connector(owner.id, 'e779');
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    await issue(connId, ['tasks:read'], 'api'); // a delegated link of a live chain holds a live credential
    const taskId = await newTask(owner);
    const agentRow = (await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression, source_tag)
       VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb, $1) RETURNING id`,
      [`rf4c-e779-agent-${tag()}`, connId, taskId, JSON.stringify({ scopes: ['tasks:read', 'tasks:write'], objects: [] })])).rows[0];
    const minted = await principalService.issueCredential({
      principalId: String(agentRow.id), scopes: ['tasks:read', 'tasks:write'], expiresAt: new Date(Date.now() + 3600_000), transport: 'any',
    }, SYSTEM);
    const agent: Key = { credentialId: minted.credentialId, token: minted.fullKey };
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const root = await makeAccount('admin', 'e779-root');
    const seen: Array<{ role: string; status: number; write: boolean; admin: string[] }> = [];
    for (const role of ['user', 'viewer', 'user']) {
      if (role !== 'user' || seen.length > 0) await setRole(root, owner.id, role);
      process.env.RELAYHALL_MAIN_DERIVATION = 'on';
      const h = await holds(agent);
      seen.push({ role, status: h.status, write: h.scopes.includes('tasks:write'), admin: ADMIN_ONLY(h.scopes) });
    }
    expect(seen).toEqual([
      { role: 'user', status: 200, write: true, admin: [] },
      { role: 'viewer', status: 200, write: false, admin: [] },
      { role: 'user', status: 200, write: true, admin: [] },
    ]);
  });

  it('E780 (intended): after Remove Main, a promotion of the Account to admin and a re-appointment, an mcp-pinned key derives the new role at the appointment', async () => {
    const { owner, key } = await u1();
    const connId = String((await pool.query('SELECT principal_id FROM principal_credentials WHERE id = $1', [key.credentialId])).rows[0].principal_id);
    const removed = await call(owner, 'POST', `/principals/${connId}/owner-control`, { enabled: false, reason: 'RF-4 slice C Remove Main' });
    expect(removed.status).toBe(200);
    await promoteToAdmin(owner);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: [], stamped: false });
    expect((await appointByRoute(owner, connId)).status).toBe(200);
    expect(await row(key.credentialId)).toMatchObject({ narrowed: [], stamped: false });
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const h = await holds(key);
    expect({ status: h.status, scopes: h.scopes }).toEqual({ status: 200, scopes: baseOf('admin') });
    expect(ADMIN_ONLY(h.scopes).length).toBeGreaterThan(0);
  });
});
