/**
 * F2 · MAIN S5 — Live OAuth Main Transition Drill
 * (Spec §3.3, §6, §7 row S5, §11 drills d10–d11 and mutants m15–m18; E199, E200, E714, E721).
 */

/* eslint-disable @typescript-eslint/no-var-requires */

import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is required: the S5 OAuth Main transition live drill runs against a disposable PostgreSQL database.',
  );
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
  throw new Error('S5 OAuth Main transition live drill refuses a non-disposable database target');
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
const { delegationService } = require('../services/DelegationService');
const { stepUpService } = require('../services/StepUpService');
const { oauthAuthorizationService } = require('../services/OAuthAuthorizationService');
const { oauthClientMetadataService } = require('../services/OAuthClientMetadataService');
const { scopesForRole, delegableScopes } = require('../utils/identityScopes');
// The Main scope sets, derived from the scope map's own definitions (never a
// hand count, so a new mintable scope needs no edit here): an administrator
// Account's Main derives every mintable scope but root and the enrolment-only
// holds:write; an ordinary Account's Main has no *:admin scope.
const { MINTABLE_SCOPES, ROOT_SCOPE } = require('../utils/scopeMap');
const ADMIN_MAIN_DERIVED: string[] = (MINTABLE_SCOPES as string[])
  .filter((s: string) => s !== ROOT_SCOPE && s !== 'holds:write')
  .sort();
const ORDINARY_MAIN_DERIVED: string[] = ADMIN_MAIN_DERIVED.filter((s: string) => !s.endsWith(':admin'));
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

interface Caller {
  label: string;
  principalId: string;
  headers: Record<string, string>;
}
interface Bearer extends Caller {
  credentialId: string;
  secretOnce: string;
  scopes: string[];
}
interface Answer {
  status: number;
  json: any;
}

async function call(
  who: Caller,
  method: string,
  routePath: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...who.headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function mcpCall(who: Bearer, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const response = await fetch(`${origin}${MCP_ROUTE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: who.headers.Authorization,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const tag = (): string => crypto.randomBytes(5).toString('hex');
const idem = (label: string): string => `s5-${label}-${crypto.randomUUID()}`;
const sorted = (arr: string[]): string[] => [...new Set(arr)].sort();

async function makeAccount(role: string, label = 'acct'): Promise<{ id: string; handle: string }> {
  const handle = `s5-${label}-${tag()}`;
  const result = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role)
     VALUES ('human', $1, $1, 'active', $2) RETURNING id, handle`,
    [handle, role],
  );
  return { id: String(result.rows[0].id), handle: String(result.rows[0].handle) };
}

async function sessionFor(label: string, principalId: string): Promise<Caller> {
  const minted = await loginSessionService.mint({ principalId });
  return { label, principalId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` } };
}

async function mintStepUp(principalId: string, action: string, targetId: string): Promise<string> {
  const minted = await stepUpService.mint(principalId, action, targetId.toLowerCase(), 'password');
  return minted.token;
}

async function stepUpConsumed(token: string): Promise<boolean> {
  const hash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  const res = await pool.query('SELECT consumed_at FROM step_up_tokens WHERE token_hash = $1', [hash]);
  return Boolean(res.rows[0]?.consumed_at);
}

/**
 * Full OAuth 2.1 authorization-code + PKCE exchange over POST /oauth/token.
 */
async function authorizeAndExchangeOAuth(
  account: { id: string; handle: string; role: string },
  clientId: string,
  grantedScopes: string[],
): Promise<{
  connectorPrincipalId: string;
  credentialId: string;
  accessToken: string;
  tokenResponse: Answer;
  bearer: Bearer;
}> {
  const redirectUri = 'http://127.0.0.1:43111/oauth/callback';
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');

  await pool.query(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, document, document_sha256)
     VALUES ($1, $2, $3::jsonb, '{}'::jsonb, $4)
     ON CONFLICT (client_id) DO NOTHING`,
    [clientId, `OAuth App ${clientId}`, JSON.stringify([redirectUri]), '0'.repeat(64)],
  );

  const resolveSpy = jest.spyOn(oauthClientMetadataService, 'resolve').mockResolvedValue({
    clientId,
    clientName: `OAuth App ${clientId}`,
    clientUri: clientId,
    redirectUris: [redirectUri],
    grantTypes: ['authorization_code'],
    responseTypes: ['code'],
    tokenEndpointAuthMethod: 'none',
  });

  try {
    const pending = await oauthAuthorizationService.beginAuthorization({
      clientId,
      redirectUri,
      responseType: 'code',
      codeChallenge,
      codeChallengeMethod: 'S256',
      scope: grantedScopes.join(' '),
      state: 'state-s5',
      resource: null,
      boardEndpoint: `${origin}/api`,
    });

    const decided = await oauthAuthorizationService.decide(
      {
        requestId: pending.id,
        accountPrincipalId: account.id,
        accountRole: account.role,
        approve: true,
        grantedScopes,
      },
      { principalId: account.id, handle: account.handle, authMethod: 'session' },
    );
    expect(decided.approved).toBe(true);
    const code = new URL(decided.redirectTo).searchParams.get('code');
    expect(code).toBeTruthy();

    const tokenRes = await fetch(`${origin}${OAUTH_ROUTE_PATH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const tokenJson: any = await tokenRes.json();
    const tokenResponse: Answer = { status: tokenRes.status, json: tokenJson };
    expect(tokenResponse.status).toBe(200);

    const reqRow = (
      await pool.query(
        'SELECT connector_principal_id, credential_id FROM oauth_authorization_requests WHERE id = $1',
        [pending.id],
      )
    ).rows[0];
    const connectorPrincipalId = String(reqRow.connector_principal_id);
    const credentialId = String(reqRow.credential_id);
    const accessToken = String(tokenJson.access_token);

    const bearer: Bearer = {
      label: `oauth:${clientId}`,
      principalId: connectorPrincipalId,
      credentialId,
      secretOnce: accessToken,
      scopes: grantedScopes,
      headers: { Authorization: `Bearer ${accessToken}` },
    };

    return {
      connectorPrincipalId,
      credentialId,
      accessToken,
      tokenResponse,
      bearer,
    };
  } finally {
    resolveSpy.mockRestore();
  }
}

beforeAll(async () => {
  const app = buildApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  origin = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  delete process.env.RELAYHALL_MAIN_DERIVATION;
  delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool.end();
});

describe('F2 · MAIN S5 — OAuth Main Transition Live Drills (d10–d11, m15–m18)', () => {
  it('d10 & m15–m18: refuses plain owner-control on OAuth Connector without spending step-up, enforces stale review check, transitions with receipt, bypasses own() only while appointed + live receipt + switch on, preserves narrowing across OAuth refresh with effective_authority, and withdraws cleanly', async () => {
    const userAcct = await makeAccount('user', 'd10-user');
    const userSess = await sessionFor('d10-user', userAcct.id);
    const otherAcct = await makeAccount('user', 'd10-other');
    const otherSess = await sessionFor('d10-other', otherAcct.id);
    const clientId = `https://oauth.example.com/clients/d10-${tag()}.json`;
    const baseUserScopes = sorted(delegableScopes(scopesForRole('user')));
    expect(baseUserScopes).toEqual(ORDINARY_MAIN_DERIVED);

    // 1. Authorize an OAuth Connector with consent ['tasks:read']
    const firstOAuth = await authorizeAndExchangeOAuth(
      { ...userAcct, role: 'user' },
      clientId,
      ['tasks:read'],
    );
    expect(firstOAuth.tokenResponse.json.scope).toBe('tasks:read');
    expect(firstOAuth.tokenResponse.json.effective_authority).toBeUndefined();
    expect((await mcpCall(firstOAuth.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();

    const connId = firstOAuth.connectorPrincipalId;
    const cred1Id = firstOAuth.credentialId;

    // 2. Plain POST /principals/:id/owner-control (enabled: true) refuses 409 OAUTH_MAIN_TRANSITION_REQUIRED
    // and does NOT consume the principal.owner_control step-up token (m16)
    const plainStepUp = await mintStepUp(userAcct.id, 'principal.owner_control', connId);
    const plainAttempt = await call(userSess, 'POST', `/principals/${connId}/owner-control`, {
      enabled: true,
      reason: 'Attempting plain Main appointment on OAuth connector',
      stepUpToken: plainStepUp,
    });
    expect(plainAttempt.status).toBe(409);
    expect(plainAttempt.json.code).toBe('OAUTH_MAIN_TRANSITION_REQUIRED');
    expect(await stepUpConsumed(plainStepUp)).toBe(false);

    const afterPlainRow = (
      await pool.query('SELECT owner_control_account_id FROM principals WHERE id = $1', [connId])
    ).rows[0];
    expect(afterPlainRow.owner_control_account_id).toBeNull();

    // 3. Before transition, editing the OAuth credential refuses 409 OAUTH_CREDENTIAL_RECONSENT
    const preEdit = await call(userSess, 'PATCH', `/credentials/${cred1Id}`, {
      scopes: ['tasks:read', 'tasks:write'],
    });
    expect(preEdit.status).toBe(409);
    expect(preEdit.json.code).toBe('OAUTH_CREDENTIAL_RECONSENT');

    // 4. Standing refusals on GET/POST /principals/:id/owner-control/oauth-transition
    // (a) OAuth MCP-pinned bearer is refused on REST by TRANSPORT_MISMATCH;
    // (b) a REST-capable bearer is refused by OWNER_SESSION_REQUIRED;
    // (c) another Account's session is refused by OWN_CONNECTOR_REQUIRED.
    const mcpBearerAttempt = await call(
      firstOAuth.bearer,
      'GET',
      `/principals/${connId}/owner-control/oauth-transition`,
    );
    expect(mcpBearerAttempt.status).toBe(403);
    expect(mcpBearerAttempt.json.code).toBe('TRANSPORT_MISMATCH');

    const otherAcctAttempt = await call(
      otherSess,
      'GET',
      `/principals/${connId}/owner-control/oauth-transition`,
    );
    expect(otherAcctAttempt.status).toBe(403);
    expect(otherAcctAttempt.json.code).toBe('OWN_CONNECTOR_REQUIRED');

    // 5. GET /principals/:id/owner-control/oauth-transition returns reviewToken and comparison facts
    const review1 = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(review1.status).toBe(200);
    expect(review1.json.connectorId).toBe(connId);
    expect(review1.json.clientId).toBe(clientId);
    expect(review1.json.consentScopes).toEqual(['tasks:read']);
    expect(sorted(review1.json.resultingScopes)).toEqual(baseUserScopes);
    expect(review1.json.credentialIdsAtApproval).toEqual([cred1Id]);
    expect(review1.json.narrowedScopes).toEqual([]);
    expect(review1.json.roleReach).toBe('agent');
    expect(review1.json.objectReach).toBe('parent');
    expect(review1.json.transport).toBe('mcp');
    expect(typeof review1.json.reviewToken).toBe('string');
    expect(review1.json.reviewToken).toMatch(/^rhot_[0-9a-f]{64}$/);

    // 6. Mutant m18 check (a): minting a new credential after GET invalidates reviewToken -> 409 OAUTH_MAIN_TRANSITION_STALE
    // without spending the step-up token
    const extraCred = await principalService.issueCredential({
      principalId: connId,
      scopes: ['tasks:read'],
      transport: 'any',
      label: 'extra-temp-cred',
    });
    // Also verify that a REST-capable bearer credential gets 403 OWNER_SESSION_REQUIRED on GET/POST oauth-transition
    const restBearerCaller: Caller = {
      label: 'rest-bearer',
      principalId: connId,
      headers: { Authorization: `Bearer ${extraCred.fullKey}` },
    };
    const restBearerAttempt = await call(
      restBearerCaller,
      'GET',
      `/principals/${connId}/owner-control/oauth-transition`,
    );
    expect(restBearerAttempt.status).toBe(403);
    expect(restBearerAttempt.json.code).toBe('OWNER_SESSION_REQUIRED');

    const staleToken1 = await mintStepUp(userAcct.id, 'principal.oauth_main_transition', connId);
    const staleAttempt1 = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: review1.json.reviewToken,
      reason: 'Submitting stale review after credential mint',
      stepUpToken: staleToken1,
    });
    expect(staleAttempt1.status).toBe(409);
    expect(staleAttempt1.json.code).toBe('OAUTH_MAIN_TRANSITION_STALE');
    expect(await stepUpConsumed(staleToken1)).toBe(false);
    await principalService.revokeCredentialById(extraCred.credentialId, 'cleanup extra cred');

    // 7. Mutant m18 check (b): changing the Account role after GET invalidates reviewToken -> 409 OAUTH_MAIN_TRANSITION_STALE
    await pool.query(`UPDATE principals SET role = 'operator' WHERE id = $1`, [userAcct.id]);
    principalService.clearCacheForTests();
    const staleAttempt2 = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: review1.json.reviewToken,
      reason: 'Submitting stale review after Account role change',
      stepUpToken: staleToken1,
    });
    expect(staleAttempt2.status).toBe(409);
    expect(staleAttempt2.json.code).toBe('OAUTH_MAIN_TRANSITION_STALE');
    expect(await stepUpConsumed(staleToken1)).toBe(false);
    await pool.query(`UPDATE principals SET role = 'user' WHERE id = $1`, [userAcct.id]);
    principalService.clearCacheForTests();

    // 8. Fresh GET + POST /principals/:id/owner-control/oauth-transition with step-up succeeds
    const review2 = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(review2.status).toBe(200);
    const approveRes = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: review2.json.reviewToken,
      reason: 'Reviewed and approved OAuth Main transition for d10',
      stepUpToken: staleToken1,
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.json.ownerControlAccountId).toBe(userAcct.id);
    expect(approveRes.json.transition.connectorPrincipalId).toBe(connId);
    expect(approveRes.json.transition.accountPrincipalId).toBe(userAcct.id);
    expect(approveRes.json.transition.clientId).toBe(clientId);
    expect(approveRes.json.transition.consentSnapshot).toEqual(['tasks:read']);
    expect(approveRes.json.transition.credentialIdsAtApproval).toEqual([cred1Id]);
    expect(approveRes.json.transition.narrowedScopes).toEqual([]);
    expect(await stepUpConsumed(staleToken1)).toBe(true);

    // 9. With switch OFF (m15), the transitioned OAuth Connector still evaluates at its stored consent cap ['tasks:read']
    // and its own() expression is NOT bypassed to 'parent'
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    const chainWhileOff = await delegationService.resolveChain(connId);
    expect(chainWhileOff.links[0].ownExpression).toEqual({ scopes: ['tasks:read'], objects: [] });
    const writeWhileOff = await mcpCall(firstOAuth.bearer, 'relayhall_project_create', {
      name: `d10-off-${tag()}`,
      description: 'Should be refused by stored consent cap while switch is off',
      idempotencyKey: idem('d10-off'),
    });
    expect(writeWhileOff.json?.result?.isError).toBe(true);
    expect(String(writeWhileOff.json?.result?.content?.[0]?.text ?? '')).toMatch(/projects:write/);

    // 10. With switch ON (m15), the existing OAuth token derives Account scopes AND bypasses own_expression.objects: []
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const chainWhileOn = await delegationService.resolveChain(connId);
    expect(chainWhileOn.links[0].ownExpression).toEqual({ scopes: 'parent', objects: 'parent' });

    // Create a project owned by userAcct that the Connector has NO explicit object grant or own_expression rule for;
    // because own() is bypassed to 'parent' while appointed + live receipt + switch on, the OAuth Main can act on it!
    const projRes = await call(
      userSess,
      'POST',
      '/projects',
      {
        name: `d10-proj-${tag()}`,
        description: 'Project owned by userAcct to prove object-reach parent bypass on OAuth Main',
      },
      { 'Idempotency-Key': idem('d10-proj') },
    );
    expect(projRes.status).toBe(201);
    const projectId = String(projRes.json.project?.id ?? projRes.json.id);

    const taskCreateOn = await mcpCall(firstOAuth.bearer, 'relayhall_task_create', {
      title: 'Task created by transitioned OAuth Main',
      description: 'Proves tasks:write and object reach parent on transitioned OAuth Main',
      project: projectId,
      idempotencyKey: idem('d10-task-on'),
    });
    expect(taskCreateOn.json?.result?.isError).toBeFalsy();

    // 11. Narrowing 'tasks:write' on the transitioned OAuth Main via PATCH /credentials/:credId
    // is accepted under the OAUTH_CREDENTIAL_RECONSENT exception, updates BOTH principal_credentials.narrowed_scopes
    // AND oauth_main_transitions.narrowed_scopes, and keeps principal_credentials.scopes = ['tasks:read']
    const narrowWithoutWrite = baseUserScopes.filter((s) => s !== 'tasks:write');
    const narrowRes = await call(userSess, 'PATCH', `/credentials/${cred1Id}`, {
      scopes: narrowWithoutWrite,
    });
    expect(narrowRes.status).toBe(200);

    const credAfterNarrow = (
      await pool.query('SELECT scopes, narrowed_scopes, transport FROM principal_credentials WHERE id = $1', [cred1Id])
    ).rows[0];
    expect(credAfterNarrow.scopes).toEqual(['tasks:read']);
    expect(credAfterNarrow.narrowed_scopes).toEqual(['tasks:write']);
    expect(credAfterNarrow.transport).toBe('mcp');

    const receiptAfterNarrow = (
      await pool.query(
        'SELECT narrowed_scopes FROM oauth_main_transitions WHERE connector_principal_id = $1 AND withdrawn_at IS NULL',
        [connId],
      )
    ).rows[0];
    expect(receiptAfterNarrow.narrowed_scopes).toEqual(['tasks:write']);

    // Now tasks:write is refused on the narrowed OAuth token
    const writeAfterNarrow = await mcpCall(firstOAuth.bearer, 'relayhall_task_create', {
      title: 'Refused after narrowing tasks:write',
      description: 'Should fail INSUFFICIENT_SCOPE',
      project: projectId,
      idempotencyKey: idem('d10-after-narrow'),
    });
    expect(writeAfterNarrow.json?.result?.isError).toBe(true);
    expect(String(writeAfterNarrow.json?.result?.content?.[0]?.text ?? '')).toMatch(/tasks:write/);

    // Direct widening of principal_credentials.scopes via ChangeRequestService or changing transport away from mcp
    // still refuses 409 OAUTH_CREDENTIAL_RECONSENT
    const filedScopesChangeRefused = await call(userSess, 'POST', '/approvals/requests', {
      targetType: 'credential.scopes',
      targetId: cred1Id,
      change: { scopes: ['tasks:read', 'tasks:write'] },
      reason: 'Attempting filed credential.scopes widening on OAuth credential',
    });
    expect(filedScopesChangeRefused.status).toBe(409);
    expect(filedScopesChangeRefused.json.code).toBe('OAUTH_CREDENTIAL_RECONSENT');

    const transportEditRefused = await call(userSess, 'PATCH', `/credentials/${cred1Id}`, {
      transport: 'any',
    });
    expect(transportEditRefused.status).toBe(409);
    expect(transportEditRefused.json.code).toBe('OAUTH_CREDENTIAL_RECONSENT');

    // 12. OAuth token refresh / re-authorization on the same (client, Account) pair (m17):
    // Even when re-consenting to ['tasks:read', 'tasks:write'], exchangeCode copies oauth_main_transitions.narrowed_scopes
    // onto the newly minted token (re-consent does not lift narrowing) AND returns effective_authority: 'account-derived'
    const refreshedOAuth = await authorizeAndExchangeOAuth(
      { ...userAcct, role: 'user' },
      clientId,
      ['tasks:read', 'tasks:write'],
    );
    expect(refreshedOAuth.connectorPrincipalId).toBe(connId);
    expect(refreshedOAuth.tokenResponse.json.scope).toBe('tasks:read tasks:write');
    expect(refreshedOAuth.tokenResponse.json.effective_authority).toBe('account-derived');
    expect((await mcpCall(refreshedOAuth.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();

    const cred2Id = refreshedOAuth.credentialId;
    const cred2Row = (
      await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [cred2Id])
    ).rows[0];
    expect(cred2Row.scopes).toEqual(['tasks:read', 'tasks:write']);
    expect(cred2Row.narrowed_scopes).toEqual(['tasks:write']);

    // The newly minted OAuth token also has tasks:write narrowed out (m17), while other derived scopes (e.g. projects:write) work
    const writeWithRefreshed = await mcpCall(refreshedOAuth.bearer, 'relayhall_task_create', {
      title: 'Refused on refreshed OAuth token because tasks:write narrowing copied from receipt',
      description: 'Proves m17 and that re-consent does not lift narrowing',
      project: projectId,
      idempotencyKey: idem('d10-refreshed-refused'),
    });
    expect(writeWithRefreshed.json?.result?.isError).toBe(true);
    expect(String(writeWithRefreshed.json?.result?.content?.[0]?.text ?? '')).toMatch(/tasks:write/);

    const projectWriteWithRefreshed = await mcpCall(refreshedOAuth.bearer, 'relayhall_project_create', {
      name: `d10-refreshed-proj-${tag()}`,
      description: 'Other derived scopes work on refreshed OAuth token',
      idempotencyKey: idem('d10-refreshed-proj'),
    });
    expect(projectWriteWithRefreshed.json?.result?.isError).toBeFalsy();

    // 13. Two tokens narrowed apart + lifting 'tasks:write' across the live credentials:
    // Lift tasks:write on cred1 while cred2 stays narrowed -> cred1 can exercise tasks:write, cred2 cannot,
    // and the live receipt retains the union ['tasks:write']
    const liftToken1 = await mintStepUp(userAcct.id, 'credential.edit', cred1Id);
    const lift1 = await call(userSess, 'PATCH', `/credentials/${cred1Id}`, {
      scopes: baseUserScopes,
      lifetime: { choice: 'keep' },
      reason: 'Lifting tasks:write narrowing on first OAuth credential',
      stepUpToken: liftToken1,
    });
    expect(lift1.status).toBe(200);

    const cred1CanWriteAgain = await mcpCall(firstOAuth.bearer, 'relayhall_task_create', {
      title: 'cred1 can write after lift while cred2 stays narrowed',
      description: 'Proves two tokens narrowed apart on transitioned OAuth Main',
      project: projectId,
      idempotencyKey: idem('d10-apart-cred1'),
    });
    expect(cred1CanWriteAgain.json?.result?.isError).toBeFalsy();

    const cred2StillNarrowed = await mcpCall(refreshedOAuth.bearer, 'relayhall_task_create', {
      title: 'cred2 still narrowed while cred1 lifted',
      description: 'Proves two tokens narrowed apart on transitioned OAuth Main',
      project: projectId,
      idempotencyKey: idem('d10-apart-cred2'),
    });
    expect(cred2StillNarrowed.json?.result?.isError).toBe(true);
    expect(String(cred2StillNarrowed.json?.result?.content?.[0]?.text ?? '')).toMatch(/tasks:write/);

    // While cred2 still narrows tasks:write, the receipt still holds tasks:write
    const receiptMidLift = (
      await pool.query(
        'SELECT narrowed_scopes FROM oauth_main_transitions WHERE connector_principal_id = $1 AND withdrawn_at IS NULL',
        [connId],
      )
    ).rows[0];
    expect(receiptMidLift.narrowed_scopes).toEqual(['tasks:write']);

    const liftToken2 = await mintStepUp(userAcct.id, 'credential.edit', cred2Id);
    const lift2 = await call(userSess, 'PATCH', `/credentials/${cred2Id}`, {
      scopes: baseUserScopes,
      lifetime: { choice: 'keep' },
      reason: 'Lifting tasks:write narrowing on second OAuth credential',
      stepUpToken: liftToken2,
    });
    expect(lift2.status).toBe(200);

    const receiptAfterFullLift = (
      await pool.query(
        'SELECT narrowed_scopes FROM oauth_main_transitions WHERE connector_principal_id = $1 AND withdrawn_at IS NULL',
        [connId],
      )
    ).rows[0];
    expect(receiptAfterFullLift.narrowed_scopes).toEqual([]);

    // 14. Withdraw Main via POST /principals/:id/owner-control (enabled: false):
    // clears owner_control_account_id and stamps withdrawn_at + withdrawn_reason on the live receipt in one transaction,
    // and immediately reverts the Connector to its stored consent cap AND own_expression.objects: [] (m15, m16)
    const withdrawRes = await call(userSess, 'POST', `/principals/${connId}/owner-control`, {
      enabled: false,
      reason: 'Withdrawing OAuth Main appointment in d10',
    });
    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.json.ownerControlAccountId).toBeNull();

    const withdrawnRows = (
      await pool.query(
        'SELECT withdrawn_at, withdrawn_reason FROM oauth_main_transitions WHERE connector_principal_id = $1',
        [connId],
      )
    ).rows;
    expect(withdrawnRows).toHaveLength(1);
    expect(withdrawnRows[0].withdrawn_at).not.toBeNull();
    expect(withdrawnRows[0].withdrawn_reason).toBe('Withdrawing OAuth Main appointment in d10');

    // Even with RELAYHALL_MAIN_DERIVATION=on, the Connector is back at its stored consent cap (m15)
    // and its object reach is back to own_expression.objects: []
    const chainAfterWithdraw = await delegationService.resolveChain(connId);
    expect(chainAfterWithdraw.links[0].ownExpression?.objects).toEqual([]);
    const writeAfterWithdraw = await mcpCall(refreshedOAuth.bearer, 'relayhall_project_create', {
      name: `d10-after-withdraw-${tag()}`,
      description: 'Connector reverted to stored consent cap after withdrawal',
      idempotencyKey: idem('d10-after-withdraw'),
    });
    expect(writeAfterWithdraw.json?.result?.isError).toBe(true);
    expect(String(writeAfterWithdraw.json?.result?.content?.[0]?.text ?? '')).toMatch(/projects:write/);

    // m16: Even if owner_control_account_id were present while only a withdrawn receipt exists, the withdrawn receipt is NOT honoured
    await pool.query('UPDATE principals SET owner_control_account_id = $1 WHERE id = $2', [userAcct.id, connId]);
    principalService.clearCacheForTests();
    const writeWithWithdrawnReceipt = await mcpCall(refreshedOAuth.bearer, 'relayhall_project_create', {
      name: `d10-withdrawn-receipt-${tag()}`,
      description: 'Withdrawn receipt must not be honoured (m16)',
      idempotencyKey: idem('d10-withdrawn-receipt'),
    });
    expect(writeWithWithdrawnReceipt.json?.result?.isError).toBe(true);
    expect(String(writeWithWithdrawnReceipt.json?.result?.content?.[0]?.text ?? '')).toMatch(/projects:write/);
    await pool.query('UPDATE principals SET owner_control_account_id = NULL WHERE id = $1', [connId]);
    principalService.clearCacheForTests();

    const editAfterWithdraw = await call(userSess, 'PATCH', `/credentials/${cred2Id}`, {
      scopes: narrowWithoutWrite,
    });
    expect(editAfterWithdraw.status).toBe(409);
    expect(editAfterWithdraw.json.code).toBe('OAUTH_CREDENTIAL_RECONSENT');

    // 15. Re-appoint needs a new OAuth Main transition receipt: plain click is still refused,
    // and a new GET + POST /owner-control/oauth-transition writes a second receipt row
    const plainReappoint = await call(userSess, 'POST', `/principals/${connId}/owner-control`, {
      enabled: true,
      reason: 'Plain click re-appointment must still be refused',
    });
    expect(plainReappoint.status).toBe(409);
    expect(plainReappoint.json.code).toBe('OAUTH_MAIN_TRANSITION_REQUIRED');

    const reReview = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(reReview.status).toBe(200);
    const reStepUp = await mintStepUp(userAcct.id, 'principal.oauth_main_transition', connId);
    const reApprove = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: reReview.json.reviewToken,
      reason: 'Re-appointing OAuth Main with a fresh transition receipt',
      stepUpToken: reStepUp,
    });
    expect(reApprove.status).toBe(200);

    const allReceipts = (
      await pool.query(
        'SELECT id, withdrawn_at FROM oauth_main_transitions WHERE connector_principal_id = $1 ORDER BY approved_at ASC',
        [connId],
      )
    ).rows;
    expect(allReceipts).toHaveLength(2);
    expect(allReceipts[0].withdrawn_at).not.toBeNull();
    expect(allReceipts[1].withdrawn_at).toBeNull();
  });

  it('d11: refuses bearer, other Account, and disabled Connector (which stays disabled), while an earlier plain-click OAuth Main stays at its consent cap until transitioned via GET + POST /owner-control/oauth-transition', async () => {
    const userAcct = await makeAccount('user', 'd11-user');
    const userSess = await sessionFor('d11-user', userAcct.id);
    const otherAcct = await makeAccount('user', 'd11-other');
    const otherSess = await sessionFor('d11-other', otherAcct.id);
    const clientId = `https://oauth.example.com/clients/d11-${tag()}.json`;

    const oauthConn = await authorizeAndExchangeOAuth(
      { ...userAcct, role: 'user' },
      clientId,
      ['tasks:read'],
    );
    const connId = oauthConn.connectorPrincipalId;
    expect((await mcpCall(oauthConn.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();

    // 1. Bearer is refused on both GET and POST /owner-control/oauth-transition (E714)
    const bearerGet = await call(oauthConn.bearer, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(bearerGet.status).toBe(403);
    const bearerPost = await call(oauthConn.bearer, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: 'dummy',
      reason: 'Bearer must not transition OAuth Main',
    });
    expect(bearerPost.status).toBe(403);

    // 2. Another Account's session is refused on both GET and POST /owner-control/oauth-transition
    const otherGet = await call(otherSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(otherGet.status).toBe(403);
    expect(otherGet.json.code).toBe('OWN_CONNECTOR_REQUIRED');
    const otherPost = await call(otherSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: 'dummy',
      reason: 'Other Account must not transition OAuth Main',
    });
    expect(otherPost.status).toBe(403);
    expect(otherPost.json.code).toBe('OWN_CONNECTOR_REQUIRED');

    // 3. Disabled Connector is refused on both GET and POST /owner-control/oauth-transition and stays disabled
    const reviewBeforeDisable = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(reviewBeforeDisable.status).toBe(200);
    await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = $1`, [connId]);
    principalService.clearCacheForTests();

    const disabledGet = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(disabledGet.status).toBe(403);
    expect(disabledGet.json.code).toBe('OWN_CONNECTOR_REQUIRED');

    const disabledStepUp = await mintStepUp(userAcct.id, 'principal.oauth_main_transition', connId);
    const disabledPost = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: reviewBeforeDisable.json.reviewToken,
      reason: 'Disabled Connector must not transition',
      stepUpToken: disabledStepUp,
    });
    expect(disabledPost.status).toBe(403);
    expect(disabledPost.json.code).toBe('OWN_CONNECTOR_REQUIRED');
    expect(await stepUpConsumed(disabledStepUp)).toBe(false);

    const disabledRow = (
      await pool.query('SELECT status, owner_control_account_id FROM principals WHERE id = $1', [connId])
    ).rows[0];
    expect(disabledRow.status).toBe('disabled');
    expect(disabledRow.owner_control_account_id).toBeNull();

    // Restore active status for the earlier plain-click Main check
    await pool.query(`UPDATE principals SET status = 'active' WHERE id = $1`, [connId]);
    principalService.clearCacheForTests();

    // Simulate an OAuth Connector that already had owner_control_account_id set before S5 (no oauth_main_transitions row)
    await pool.query('UPDATE principals SET owner_control_account_id = $1 WHERE id = $2', [userAcct.id, connId]);
    principalService.clearCacheForTests();

    process.env.RELAYHALL_MAIN_DERIVATION = 'on';

    // Without a live oauth_main_transitions receipt, it MUST stay at its stored consent cap ['tasks:read']
    const chainBefore = await delegationService.resolveChain(connId);
    const credRowBefore = (
      await pool.query('SELECT scopes, narrowed_scopes, metadata FROM principal_credentials WHERE id = $1', [
        oauthConn.credentialId,
      ])
    ).rows[0];
    const resolvedBefore = delegationService.scopesInForce(chainBefore, credRowBefore, 'user');
    expect(resolvedBefore.source).toBe('credential');
    expect(resolvedBefore.scopes).toEqual(['tasks:read']);

    const writeBeforeTransition = await mcpCall(oauthConn.bearer, 'relayhall_project_create', {
      name: `d11-before-${tag()}`,
      description: 'Proves d11 untransitioned appointed OAuth Connector stays at consent cap',
      idempotencyKey: idem('d11-before'),
    });
    expect(writeBeforeTransition.json?.result?.isError).toBe(true);
    expect(String(writeBeforeTransition.json?.result?.content?.[0]?.text ?? '')).toMatch(/projects:write/);

    // Even if the initial OAuth credential expires and another credential exists on the Connector,
    // has_oauth_credential remains true because the Connector has OAuth origin / past OAuth credential
    await pool.query(
      `UPDATE principal_credentials SET expires_at = clock_timestamp() - interval '1 hour' WHERE id = $1`,
      [oauthConn.credentialId],
    );
    const freshOAuth = await authorizeAndExchangeOAuth(
      { ...userAcct, role: 'user' },
      clientId,
      ['tasks:read'],
    );
    expect(freshOAuth.connectorPrincipalId).toBe(connId);
    expect(freshOAuth.tokenResponse.json.effective_authority).toBeUndefined();
    expect((await mcpCall(freshOAuth.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();

    // GET and POST /principals/:id/owner-control/oauth-transition accept the already-appointed Connector directly
    const review = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(review.status).toBe(200);
    expect(review.json.alreadyAppointed).toBe(true);
    expect(review.json.credentialIdsAtApproval).toEqual([freshOAuth.credentialId]);

    const stepUp = await mintStepUp(userAcct.id, 'principal.oauth_main_transition', connId);
    const transitionRes = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: review.json.reviewToken,
      reason: 'Transitioning pre-appointed OAuth Connector in d11',
      stepUpToken: stepUp,
    });
    expect(transitionRes.status).toBe(200);

    // Immediately after transition, the Connector derives from the Account role
    const writeAfterTransition = await mcpCall(freshOAuth.bearer, 'relayhall_project_create', {
      name: `d11-after-${tag()}`,
      description: 'Proves d11 transition activates derivation on already-appointed OAuth Connector',
      idempotencyKey: idem('d11-after'),
    });
    expect(writeAfterTransition.json?.result?.isError).toBeFalsy();
  });
});

/**
 * Owner ruling E755 on an OAuth Main (section 3.3): a role promotion never widens
 * what a live OAuth Main transition receipt hands a NEW token. The receipt is
 * copied onto every token the Connector is issued next (a fresh code exchange,
 * or a re-authorization: the authorization server has no refresh-token grant,
 * so a re-authorization is how a token is renewed), so a promotion narrows it
 * in step with the keys, in the role write's transaction.
 */
describe('E755 · a promotion keeps the live OAuth Main transition receipt in step', () => {
  /** The ten scopes an operator holds over a user: the *:admin scopes, written out. */
  const ADMIN_SCOPES = [
    'blueprints:admin', 'knowledge-repositories:admin', 'personalities:admin', 'phases:admin', 'principals:admin',
    'projects:admin', 'reports:admin', 'services:admin', 'skills:admin', 'tasks:admin',
  ];

  async function whoamiScopes(who: Bearer): Promise<string[]> {
    principalService.clearCacheForTests();
    const answer = await mcpCall(who, 'relayhall_principal_whoami', { response_format: 'detailed' });
    expect(answer.json?.result?.isError ? 'failed' : 'ok').toBe('ok');
    const text = String(answer.json?.result?.content?.[0]?.text ?? '');
    return sorted(JSON.parse(text.slice(text.indexOf('{'))).scopes ?? []);
  }

  async function receiptOf(connId: string): Promise<string[]> {
    const row = (await pool.query(
      'SELECT narrowed_scopes FROM oauth_main_transitions WHERE connector_principal_id = $1 AND withdrawn_at IS NULL',
      [connId])).rows[0];
    return sorted(row.narrowed_scopes ?? []);
  }

  /** A user Account's transitioned OAuth Main whose token was narrowed by projects:write (switch on). */
  async function narrowedOAuthMain(label: string) {
    const userAcct = await makeAccount('user', label);
    const userSess = await sessionFor(label, userAcct.id);
    const clientId = `https://oauth.example.com/clients/${label}-${tag()}.json`;
    const first = await authorizeAndExchangeOAuth({ ...userAcct, role: 'user' }, clientId, ['tasks:read']);
    expect((await mcpCall(first.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    const connId = first.connectorPrincipalId;
    const review = await call(userSess, 'GET', `/principals/${connId}/owner-control/oauth-transition`);
    expect(review.status).toBe(200);
    const approved = await call(userSess, 'POST', `/principals/${connId}/owner-control/oauth-transition`, {
      reviewToken: review.json.reviewToken,
      reason: 'Transitioning the OAuth Main for the E755 receipt drill',
      stepUpToken: await mintStepUp(userAcct.id, 'principal.oauth_main_transition', connId),
    });
    expect(approved.status).toBe(200);
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const base = sorted(delegableScopes(scopesForRole('user')));
    const narrow = await call(userSess, 'PATCH', `/credentials/${first.credentialId}`, {
      scopes: base.filter((s) => s !== 'projects:write'),
    });
    expect(narrow.status).toBe(200);
    expect((await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [first.credentialId]))
      .rows[0].narrowed_scopes).toEqual(['projects:write']);
    expect(await receiptOf(connId)).toEqual(['projects:write']);
    return { userAcct, clientId, first, connId, base };
  }

  async function promote(accountId: string): Promise<Answer> {
    const admin = await makeAccount('admin', 'e755-root');
    const rootSess = await sessionFor('e755-root', admin.id);
    const promoted = await call(rootSess, 'POST', `/principals/${accountId}/role`, { role: 'operator' });
    principalService.clearCacheForTests();
    return promoted;
  }

  it('switch on: after user to operator, a fresh code exchange and a re-authorization derive no added scope and no *:admin; the existing token is unchanged', async () => {
    const { userAcct, clientId, first, connId, base } = await narrowedOAuthMain('e755-on');
    const heldBefore = await whoamiScopes(first.bearer);
    expect(heldBefore).toEqual(base.filter((s) => s !== 'projects:write'));
    const storedBefore = (await pool.query('SELECT scopes FROM principal_credentials WHERE id = $1', [first.credentialId])).rows[0].scopes;

    const promoted = await promote(userAcct.id);
    expect([promoted.status, promoted.json?.code]).toEqual([200, undefined]);

    // The receipt and the key carry the same narrowing: projects:write and the ten admin scopes, written out.
    const want = sorted(['projects:write', ...ADMIN_SCOPES]);
    expect(await receiptOf(connId)).toEqual(want);
    const keyRow = (await pool.query('SELECT scopes, narrowed_scopes FROM principal_credentials WHERE id = $1', [first.credentialId])).rows[0];
    expect(sorted(keyRow.narrowed_scopes)).toEqual(want);
    expect(keyRow.scopes).toEqual(storedBefore);
    const audit = (await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'principal.role.changed' AND resource_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
      [userAcct.id])).rows[0];
    const meta = typeof audit.metadata === 'string' ? JSON.parse(audit.metadata) : audit.metadata;
    expect(meta.narrowedReceiptsOnPromotion).toEqual([expect.objectContaining({ connectorId: connId, addedNarrowing: ADMIN_SCOPES })]);

    // The existing token is unchanged.
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    expect(await whoamiScopes(first.bearer)).toEqual(heldBefore);

    // A fresh code exchange: the new token copies the receipt, so it holds exactly what the old one does.
    const fresh = await authorizeAndExchangeOAuth({ ...userAcct, role: 'operator' }, clientId, ['tasks:read']);
    expect(fresh.connectorPrincipalId).toBe(connId);
    expect(fresh.tokenResponse.json.effective_authority).toBe('account-derived');
    expect(sorted((await pool.query('SELECT narrowed_scopes FROM principal_credentials WHERE id = $1', [fresh.credentialId]))
      .rows[0].narrowed_scopes)).toEqual(want);
    expect((await mcpCall(fresh.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    const freshHeld = await whoamiScopes(fresh.bearer);
    expect(freshHeld).toEqual(heldBefore);
    expect(freshHeld.filter((s) => s.endsWith(':admin'))).toEqual([]);
    const refusedWrite = await mcpCall(fresh.bearer, 'relayhall_project_create', {
      name: `e755-fresh-${tag()}`, description: 'projects:write stays narrowed on a fresh token', idempotencyKey: idem('e755-fresh'),
    });
    expect(refusedWrite.json?.result?.isError).toBe(true);
    expect(String(refusedWrite.json?.result?.content?.[0]?.text ?? '')).toMatch(/projects:write/);

    // A re-authorization with a wider consent (how a token is renewed): no added scope either.
    const renewed = await authorizeAndExchangeOAuth({ ...userAcct, role: 'operator' }, clientId, ['tasks:read', 'tasks:write']);
    expect(renewed.connectorPrincipalId).toBe(connId);
    expect((await mcpCall(renewed.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    const renewedHeld = await whoamiScopes(renewed.bearer);
    expect(renewedHeld).toEqual(heldBefore);
    expect(renewedHeld.filter((s) => s.endsWith(':admin'))).toEqual([]);
    expect(await whoamiScopes(first.bearer)).toEqual(heldBefore);
  });

  it('switch off: the promotion changes no token (each stays at its consent), and the receipt is kept in step for when the switch is on', async () => {
    const { userAcct, clientId, first, connId } = await narrowedOAuthMain('e755-off');
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    expect(await whoamiScopes(first.bearer)).toEqual(['tasks:read']);

    const promoted = await promote(userAcct.id);
    expect([promoted.status, promoted.json?.code]).toEqual([200, undefined]);
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    expect(await whoamiScopes(first.bearer)).toEqual(['tasks:read']);
    expect(await receiptOf(connId)).toEqual(sorted(['projects:write', ...ADMIN_SCOPES]));

    const fresh = await authorizeAndExchangeOAuth({ ...userAcct, role: 'operator' }, clientId, ['tasks:read']);
    expect(fresh.tokenResponse.json.scope).toBe('tasks:read');
    expect(fresh.tokenResponse.json.effective_authority).toBeUndefined();
    expect((await mcpCall(fresh.bearer, 'relayhall_brief_compile', { session: true })).json?.result?.isError).toBeFalsy();
    expect(await whoamiScopes(fresh.bearer)).toEqual(['tasks:read']);

    // Turning the switch on later grows neither token: no *:admin, and projects:write stays narrowed.
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    for (const bearer of [first.bearer, fresh.bearer]) {
      const held = await whoamiScopes(bearer);
      expect(held.filter((s) => s.endsWith(':admin'))).toEqual([]);
      expect(held).not.toContain('projects:write');
    }
  });
});
