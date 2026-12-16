/**
 * cs5NegativeControlsLive.test.ts — CS-5 (E560 §14): end-to-end live
 * PostgreSQL 16 + Express /auth + /grants rehearsal covering password Account,
 * SSO Account (oidc required), local administrator, all §14 negative controls,
 * and nginx framing-header verification, with database and API state read-back.
 *
 * DESTRUCTIVE on a disposable database only (name must contain test, contract,
 * or fixture, or CI relayhall_ci). Fails closed otherwise.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error('RELAYHALL_TEST_DB_URL is required for cs5NegativeControlsLive');
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('cs5NegativeControlsLive refuses a non-disposable database target');
}

const DEPLOYMENT_PASSWORD = ['cs5', 'deployment', crypto.randomBytes(10).toString('hex')].join('-');
const LOCAL_ADMIN_HANDLE = `cs5-localadmin-${crypto.randomBytes(4).toString('hex')}`;
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_LOCAL_ADMIN_HANDLE: LOCAL_ADMIN_HANDLE,
  // eslint-disable-next-line global-require
  DASHBOARD_PASSWORD_HASH: require('bcrypt').hashSync(DEPLOYMENT_PASSWORD, 4),
});
delete process.env.CORS_ORIGIN;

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
const { accountPasswordService } = require('../services/AccountPasswordService');
const { loginThrottle } = require('../middleware/loginRateLimit');
const stepUpMethodsModule = require('../services/stepUpMethods');
const authRoutes = require('../routes/auth').default;
const { resetCliHandoffThrottles } = require('../routes/cliHandoffs');
const { ingressTransportMiddleware } = require('../utils/auditTransportContext');

jest.setTimeout(180_000);

let server: http.Server;
let origin: string;

interface Caller {
  label: string;
  principalId: string;
  handle: string;
  headers: Record<string, string>;
  sessionId?: string;
  credentialId?: string;
}

interface Answer {
  status: number;
  json: any;
  text: string;
  cookies: string[];
}

function extractCookies(headers: Headers): string[] {
  const fn = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof fn === 'function') return fn.call(headers);
  const raw = headers.get('set-cookie');
  return raw ? [raw] : [];
}

function cookiePair(cookies: string[], name: string): string {
  for (const raw of cookies) {
    const first = raw.split(';')[0].trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  throw new Error(`Cookie ${name} missing from response`);
}

async function call(headers: Record<string, string>, method: string, urlPath: string, body?: unknown): Promise<Answer> {
  const response = await fetch(origin + urlPath, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, cookies: extractCookies(response.headers) };
}

const tag = (): string => crypto.randomBytes(4).toString('hex');
const ACCOUNT_PASSWORD = ['cs5', 'account', crypto.randomBytes(12).toString('hex')].join('-');

async function createAccount(role: string, label: string, handle?: string): Promise<Caller> {
  const h = handle ?? `cs5-${label}-${tag()}`;
  const id = String((await pool.query(
    "INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id",
    [h, role],
  )).rows[0].id);
  await accountPasswordService.set(id, ACCOUNT_PASSWORD, { handle: 'system', authMethod: 'system' });
  const login = await call({}, 'POST', '/auth/session', { account: h, password: ACCOUNT_PASSWORD });
  expect(login.status).toBe(200);
  const sessionCookie = cookiePair(login.cookies, SESSION_COOKIE_NAME);
  const rawToken = sessionCookie.slice(`${SESSION_COOKIE_NAME}=`.length);
  const resolved = await loginSessionService.resolve(rawToken);
  expect(resolved?.principalId).toBe(id);
  return {
    label,
    principalId: id,
    handle: h,
    headers: { Cookie: sessionCookie },
    sessionId: resolved!.sessionId,
  };
}

async function createConnector(owner: Caller, opts: { flag?: boolean; transport?: 'any' | 'mcp' | 'api' } = {}): Promise<Caller> {
  const handle = `cs5-conn-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'CS-5 negative-control drill connector', $3::jsonb) RETURNING id`,
    [handle, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  )).rows[0].id);
  const issued = await principalService.issueCredential({
    principalId: id,
    scopes: ['tasks:read'],
    label: `cs5-${tag()}`,
    transport: opts.transport ?? 'any',
  });
  if (opts.flag !== false) {
    await pool.query('UPDATE principal_credentials SET cli_handoff_requester_at = NOW() WHERE id = $1', [issued.credentialId]);
  }
  return {
    label: 'connector',
    principalId: id,
    handle,
    headers: { Authorization: `Bearer ${issued.fullKey}` },
    credentialId: issued.credentialId,
  };
}

async function grantRow(granteeId: string): Promise<string> {
  return String((await pool.query(
    "INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb) VALUES ('principal', $1, 'task', $2, 'read') RETURNING id",
    [granteeId, crypto.randomUUID()],
  )).rows[0].id);
}

const grantExists = async (id: string): Promise<boolean> =>
  (await pool.query('SELECT 1 FROM grants WHERE id = $1', [id])).rows.length === 1;
const handoffRow = async (id: string): Promise<any> =>
  (await pool.query('SELECT * FROM cli_handoffs WHERE id = $1', [id])).rows[0];
const handoffCount = async (): Promise<number> =>
  Number((await pool.query('SELECT COUNT(*)::int AS n FROM cli_handoffs')).rows[0].n);

function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

async function startHandoff(requester: Caller, request: Record<string, unknown>) {
  const { verifier, challenge } = pkce();
  const answer = await call(requester.headers, 'POST', '/auth/cli-handoffs', {
    ...request,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    clientVersion: 'cs5-drill',
  });
  return { id: String(answer.json?.id ?? ''), verifier, answer };
}

const revokeRequest = (grantId: string): Record<string, unknown> => ({
  act: 'grant.revoke',
  method: 'DELETE',
  route: `/grants/${grantId}`,
  body: {},
});

const browser = (who: Caller): Record<string, string> => ({ ...who.headers, Origin: origin });
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

let ROOT: Caller;
let USER: Caller;
let OTHER: Caller;
let LOCAL_ADMIN: Caller;
let REQ_ROOT: Caller;
let REQ_USER: Caller;
let REQ_OTHER: Caller;
let REQ_LOCAL_ADMIN: Caller;

beforeAll(async () => {
  await pool.query("INSERT INTO principals(kind,handle,display_name,role) VALUES('human','dashboard_user','Owner','orchestrator') ON CONFLICT(handle) DO NOTHING");
  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.use(ingressTransportMiddleware('api'));
  app.use('/auth', authRoutes);
  registerProtectedRoutes((mount: string, ...handlers: any[]) =>
    app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.RELAYHALL_PUBLIC_APP_URL = origin;

  ROOT = await createAccount('admin', 'root');
  USER = await createAccount('user', 'user');
  OTHER = await createAccount('admin', 'other');
  LOCAL_ADMIN = await createAccount('admin', 'localadmin', LOCAL_ADMIN_HANDLE);
  REQ_ROOT = await createConnector(ROOT);
  REQ_USER = await createConnector(USER);
  REQ_OTHER = await createConnector(OTHER);
  REQ_LOCAL_ADMIN = await createConnector(LOCAL_ADMIN);
});

const clearThrottles = (): void => {
  resetCliHandoffThrottles();
  (loginThrottle as any).attempts?.clear?.();
};

beforeEach(async () => {
  clearThrottles();
  process.env.RELAYHALL_PUBLIC_APP_URL = origin;
  await pool.query("UPDATE cli_handoffs SET state = 'closed', closed_at = NOW() WHERE state = 'pending'");
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('CS-5 (E560 §14) auth & step-up baselines + negative controls live', () => {
  test('1. Password Account baseline (real /auth/session login, approve, exchange, act, and state read-back)', async () => {
    const grant = await grantRow(USER.principalId);
    const started = await startHandoff(REQ_ROOT, revokeRequest(grant));
    expect(started.answer.status).toBe(201);

    const page = await call(ROOT.headers, 'GET', `/auth/cli-handoffs/${started.id}`);
    expect([page.status, page.json.handoff.state, page.json.target.status]).toEqual([200, 'pending', 'found']);

    const approved = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect(approved.status).toBe(200);

    const ex = await call(REQ_ROOT.headers, 'POST', `/auth/cli-handoffs/${started.id}/exchange`, {
      code: approved.json.code,
      codeVerifier: started.verifier,
    });
    expect(ex.status).toBe(200);

    const acted = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(acted.status).toBe(200);

    expect(await grantExists(grant)).toBe(false);
    const row = await handoffRow(started.id);
    expect([row.state, row.outcome_status]).toEqual(['used', 200]);
    const st = await call({ ...REQ_ROOT.headers, 'X-RelayHall-Code-Verifier': started.verifier }, 'GET', `/auth/cli-handoffs/${started.id}/status`);
    expect(st.json).toEqual({ success: true, state: 'used', outcomeStatus: 200 });
    const audit = (await pool.query('SELECT * FROM audit_events WHERE id = $1', [row.outcome_audit_id])).rows[0];
    expect([audit.action, audit.auth_method, audit.transport, audit.handoff_id, audit.requested_by_principal_id, audit.actor_principal_id])
      .toEqual(['grant.revoke', 'cli_session', 'cli', started.id, REQ_ROOT.principalId, ROOT.principalId]);
  });

  test('2. SSO Account (oidc required) baseline + negative control (password & password token refused)', async () => {
    const original = stepUpMethodsModule.stepUpMethodsFor;
    jest.spyOn(stepUpMethodsModule, 'stepUpMethodsFor').mockImplementation(async (input: any) => (
      input.principalId === ROOT.principalId
        ? { methods: ['password', 'sso'], hasPassword: true, sso: true }
        : original(input)
    ));

    const grant = await grantRow(USER.principalId);
    const started = await startHandoff(REQ_ROOT, revokeRequest(grant));
    expect(started.answer.status).toBe(201);
    const row = await handoffRow(started.id);

    const pwAttempt = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect([pwAttempt.status, pwAttempt.json.code]).toEqual([403, 'HANDOFF_STEP_UP_ARM']);

    const pwToken = (await stepUpService.mint(ROOT.principalId, row.action, row.target_id, 'password')).token;
    const pwTokenAttempt = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { stepUpToken: pwToken });
    expect([pwTokenAttempt.status, pwTokenAttempt.json.code]).toEqual([403, 'HANDOFF_STEP_UP_ARM']);
    expect((await handoffRow(started.id)).state).toBe('pending');
    expect((await pool.query('SELECT consumed_at FROM step_up_tokens WHERE handoff_id IS NULL AND principal_id = $1 AND method = $2 ORDER BY created_at DESC LIMIT 1',
      [ROOT.principalId, 'password'])).rows[0].consumed_at).toBeNull();

    const oidcToken = (await stepUpService.mint(ROOT.principalId, row.action, row.target_id, 'oidc')).token;
    const approved = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { stepUpToken: oidcToken });
    expect(approved.status).toBe(200);
    const ex = await call(REQ_ROOT.headers, 'POST', `/auth/cli-handoffs/${started.id}/exchange`, {
      code: approved.json.code,
      codeVerifier: started.verifier,
    });
    expect(ex.status).toBe(200);
    expect((await pool.query('SELECT method FROM step_up_tokens WHERE handoff_id = $1 AND consumed_at IS NULL', [started.id])).rows.map((r: any) => r.method))
      .toEqual(['oidc']);
    const acted = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(acted.status).toBe(200);

    expect(await grantExists(grant)).toBe(false);
    expect((await handoffRow(started.id)).state).toBe('used');
    const stepUpMethods = (await pool.query('SELECT DISTINCT method FROM step_up_tokens WHERE handoff_id = $1', [started.id])).rows.map((r: any) => r.method);
    expect(stepUpMethods).toEqual(['oidc']);
  });

  test('3. Local administrator baseline + negative control (deployment-hash step-up refused)', async () => {
    const grant = await grantRow(USER.principalId);
    const started = await startHandoff(REQ_LOCAL_ADMIN, revokeRequest(grant));
    expect(started.answer.status).toBe(201);

    const deploymentAttempt = await call(browser(LOCAL_ADMIN), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: DEPLOYMENT_PASSWORD });
    expect([deploymentAttempt.status, deploymentAttempt.json.code]).toEqual([403, 'HANDOFF_PASSWORD_INVALID']);
    expect((await handoffRow(started.id)).state).toBe('pending');
    expect(await grantExists(grant)).toBe(true);

    clearThrottles();
    const approved = await call(browser(LOCAL_ADMIN), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect(approved.status).toBe(200);
    const ex = await call(REQ_LOCAL_ADMIN.headers, 'POST', `/auth/cli-handoffs/${started.id}/exchange`, {
      code: approved.json.code,
      codeVerifier: started.verifier,
    });
    expect(ex.status).toBe(200);
    const acted = await call(bearer(ex.json.actToken), 'DELETE', `/grants/${grant}`, { stepUpToken: ex.json.stepUpToken });
    expect(acted.status).toBe(200);
    expect(await grantExists(grant)).toBe(false);
    expect((await handoffRow(started.id)).state).toBe('used');
  });

  test('4. Negative controls: no requester, Agent, unflagged Connector, and another Account Connector', async () => {
    const beforeCount = await handoffCount();

    const noReq = await call({}, 'POST', '/auth/cli-handoffs', revokeRequest(crypto.randomUUID()));
    expect([noReq.status, noReq.json.code]).toEqual([401, 'HANDOFF_REQUESTER_REQUIRED']);

    const taskId = String((await pool.query("INSERT INTO tasks (title, status) VALUES ('cs5 agent task', 'in-progress') RETURNING id")).rows[0].id);
    const agentHandle = `cs5-agent-${tag()}`;
    const agentId = String((await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, bound_task_id, own_expression, source_tag)
       VALUES ('agent', $1, $1, 'active', $2, $3, $4::jsonb, $1) RETURNING id`,
      [agentHandle, REQ_ROOT.principalId, taskId, JSON.stringify({ scopes: ['tasks:read'], objects: [] })],
    )).rows[0].id);
    const agentCred = await principalService.issueCredential({ principalId: agentId, scopes: ['tasks:read'], expiresAt: new Date(Date.now() + 3600_000), transport: 'any' });
    await pool.query('UPDATE principal_credentials SET cli_handoff_requester_at = NOW() WHERE id = $1', [agentCred.credentialId]);
    const agentCaller: Caller = { label: 'agent', principalId: agentId, handle: agentHandle, headers: bearer(agentCred.fullKey) };
    const agentStart = await startHandoff(agentCaller, revokeRequest(crypto.randomUUID()));
    expect([agentStart.answer.status, agentStart.answer.json.code]).toEqual([403, 'HANDOFF_REQUESTER_AGENT']);
    const agentAudit = await pool.query("SELECT metadata FROM audit_events WHERE action = 'auth.cli_handoff.refused' AND actor_principal_id = $1", [agentId]);
    expect(agentAudit.rows.map((r: any) => r.metadata.refusal)).toContain('HANDOFF_REQUESTER_AGENT');

    const unflagged = await createConnector(ROOT, { flag: false });
    const unflaggedStart = await startHandoff(unflagged, revokeRequest(crypto.randomUUID()));
    expect([unflaggedStart.answer.status, unflaggedStart.answer.json.code]).toEqual([403, 'HANDOFF_REQUESTER_NOT_ENABLED']);
    expect(await handoffCount()).toBe(beforeCount);

    const grant = await grantRow(USER.principalId);
    const started = await startHandoff(REQ_ROOT, revokeRequest(grant));
    expect(started.answer.status).toBe(201);

    const otherView = await call(OTHER.headers, 'GET', `/auth/cli-handoffs/${started.id}`);
    const absentView = await call(OTHER.headers, 'GET', `/auth/cli-handoffs/${crypto.randomUUID()}`);
    expect(otherView.status).toBe(404);
    expect(otherView.text).toBe(absentView.text);
    clearThrottles();
    const otherApprove = await call(browser(OTHER), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect(otherApprove.status).toBe(404);

    clearThrottles();
    const approved = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect(approved.status).toBe(200);

    const foreignOracleStatus = await call({ ...REQ_OTHER.headers, 'X-RelayHall-Code-Verifier': pkce().verifier }, 'GET', `/auth/cli-handoffs/${started.id}/status`);
    const absentStatus = await call({ ...REQ_OTHER.headers, 'X-RelayHall-Code-Verifier': pkce().verifier }, 'GET', `/auth/cli-handoffs/${crypto.randomUUID()}/status`);
    expect([foreignOracleStatus.status, foreignOracleStatus.json.code]).toEqual([400, 'HANDOFF_STATUS_REFUSED']);
    expect(foreignOracleStatus.text).toBe(absentStatus.text);

    const foreignStatus = await call({ ...REQ_OTHER.headers, 'X-RelayHall-Code-Verifier': started.verifier }, 'GET', `/auth/cli-handoffs/${started.id}/status`);
    expect([foreignStatus.status, foreignStatus.json.code]).toEqual([403, 'HANDOFF_REQUESTER_MISMATCH']);

    const foreignEx = await call(REQ_OTHER.headers, 'POST', `/auth/cli-handoffs/${started.id}/exchange`, {
      code: approved.json.code,
      codeVerifier: started.verifier,
    });
    expect([foreignEx.status, foreignEx.json.code]).toEqual([403, 'HANDOFF_REQUESTER_MISMATCH']);
    expect((await handoffRow(started.id)).state).toBe('approved');
    expect(await grantExists(grant)).toBe(true);
  });

  test('5. Negative control: break-glass JWT approver (real POST /auth/login cookie and JWT both refused)', async () => {
    const grant = await grantRow(USER.principalId);
    const started = await startHandoff(REQ_LOCAL_ADMIN, revokeRequest(grant));
    expect(started.answer.status).toBe(201);

    const bgLogin = await call({}, 'POST', '/auth/login', { password: DEPLOYMENT_PASSWORD });
    expect([bgLogin.status, bgLogin.json.success, bgLogin.json.breakGlass]).toEqual([200, true, true]);
    expect(typeof bgLogin.json.token).toBe('string');
    expect(bgLogin.cookies.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(false);
    const bgCookie = bgLogin.cookies.map((c) => c.split(';')[0]).join('; ');

    const pageJwt = await call(bearer(bgLogin.json.token), 'GET', `/auth/cli-handoffs/${started.id}`);
    expect([pageJwt.status, pageJwt.json.code]).toEqual([403, 'HANDOFF_STORED_SESSION_REQUIRED']);
    const appJwt = await call({ ...bearer(bgLogin.json.token), Origin: origin }, 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect([appJwt.status, appJwt.json.code]).toEqual([403, 'HANDOFF_STORED_SESSION_REQUIRED']);
    if (bgCookie) {
      const pageCookie = await call({ Cookie: bgCookie }, 'GET', `/auth/cli-handoffs/${started.id}`);
      expect(pageCookie.status).toBe(401);
      const appCookie = await call({ Cookie: bgCookie, Origin: origin }, 'POST', `/auth/cli-handoffs/${started.id}/approve`, { password: ACCOUNT_PASSWORD });
      expect(appCookie.status).toBe(401);
    }

    expect((await handoffRow(started.id)).state).toBe('pending');
    expect((await pool.query('SELECT 1 FROM step_up_tokens WHERE handoff_id = $1', [started.id])).rows.length).toBe(0);
    expect(await grantExists(grant)).toBe(true);
  });

  test('6. Negative controls: forged cross-origin approve, body edited after approval, replayed act session, and revoked session', async () => {
    const originGrant = await grantRow(USER.principalId);
    const sOrigin = await startHandoff(REQ_ROOT, revokeRequest(originGrant));
    const forgedOrigin = await call({ ...ROOT.headers, Origin: 'https://evil.example' }, 'POST', `/auth/cli-handoffs/${sOrigin.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect([forgedOrigin.status, forgedOrigin.json.code]).toEqual([403, 'HANDOFF_ORIGIN_MISMATCH']);
    const missingOrigin = await call(ROOT.headers, 'POST', `/auth/cli-handoffs/${sOrigin.id}/deny`, {});
    expect([missingOrigin.status, missingOrigin.json.code]).toEqual([403, 'HANDOFF_ORIGIN_MISMATCH']);
    expect((await handoffRow(sOrigin.id)).state).toBe('pending');

    const ids = [await grantRow(USER.principalId), await grantRow(USER.principalId)];
    const sBulk = await startHandoff(REQ_ROOT, {
      act: 'grant.bulk_revoke',
      method: 'POST',
      route: '/grants/bulk-revoke',
      body: { ids, dryRun: false },
    });
    const appBulk = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${sBulk.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect(appBulk.status).toBe(200);
    const exBulk = await call(REQ_ROOT.headers, 'POST', `/auth/cli-handoffs/${sBulk.id}/exchange`, {
      code: appBulk.json.code,
      codeVerifier: sBulk.verifier,
    });
    expect(exBulk.status).toBe(200);
    const altered = await call(bearer(exBulk.json.actToken), 'POST', '/grants/bulk-revoke', {
      ids: [ids[0]],
      dryRun: false,
      stepUpToken: exBulk.json.stepUpToken,
    });
    expect([altered.status, altered.json.code]).toEqual([403, 'HANDOFF_BODY_MISMATCH']);
    expect((await handoffRow(sBulk.id)).state).toBe('exchanged');
    expect([await grantExists(ids[0]), await grantExists(ids[1])]).toEqual([true, true]);

    const replayGrant = await grantRow(USER.principalId);
    const sReplay = await startHandoff(REQ_ROOT, revokeRequest(replayGrant));
    const appReplay = await call(browser(ROOT), 'POST', `/auth/cli-handoffs/${sReplay.id}/approve`, { password: ACCOUNT_PASSWORD });
    const exReplay = await call(REQ_ROOT.headers, 'POST', `/auth/cli-handoffs/${sReplay.id}/exchange`, {
      code: appReplay.json.code,
      codeVerifier: sReplay.verifier,
    });
    expect((await call(bearer(exReplay.json.actToken), 'DELETE', `/grants/${replayGrant}`, { stepUpToken: exReplay.json.stepUpToken })).status).toBe(200);
    const replayed = await call(bearer(exReplay.json.actToken), 'DELETE', `/grants/${replayGrant}`, { stepUpToken: exReplay.json.stepUpToken });
    const unauth = await call({}, 'DELETE', `/grants/${replayGrant}`, { stepUpToken: exReplay.json.stepUpToken });
    expect(replayed.status).toBe(401);
    expect(replayed.text).toBe(unauth.text);
    expect((await handoffRow(sReplay.id)).state).toBe('used');

    const tempAdmin = await createAccount('admin', 'revoke-session');
    const tempConn = await createConnector(tempAdmin);
    const revokedGrant = await grantRow(USER.principalId);
    const sRevoked = await startHandoff(tempConn, revokeRequest(revokedGrant));
    const appRevoked = await call(browser(tempAdmin), 'POST', `/auth/cli-handoffs/${sRevoked.id}/approve`, { password: ACCOUNT_PASSWORD });
    const exRevoked = await call(tempConn.headers, 'POST', `/auth/cli-handoffs/${sRevoked.id}/exchange`, {
      code: appRevoked.json.code,
      codeVerifier: sRevoked.verifier,
    });
    await loginSessionService.revoke(tempAdmin.sessionId!, 'logout');
    const afterRevoke = await call(bearer(exRevoked.json.actToken), 'DELETE', `/grants/${revokedGrant}`, { stepUpToken: exRevoked.json.stepUpToken });
    expect(afterRevoke.status).toBe(401);
    expect(await grantExists(revokedGrant)).toBe(true);
    expect((await handoffRow(sRevoked.id)).state).toBe('exchanged');
  });

  test('7. Negative control: low-privilege Account on a root-only grant (concealed read + approve refusal + state read-back)', async () => {
    const rootOnlyGrant = await grantRow(ROOT.principalId);
    const onRootGrant = await startHandoff(REQ_USER, revokeRequest(rootOnlyGrant));
    const onAbsent = await startHandoff(REQ_USER, revokeRequest(crypto.randomUUID()));
    expect([onRootGrant.answer.status, onAbsent.answer.status]).toEqual([201, 201]);

    const pageRoot = await call(USER.headers, 'GET', `/auth/cli-handoffs/${onRootGrant.id}`);
    const pageAbsent = await call(USER.headers, 'GET', `/auth/cli-handoffs/${onAbsent.id}`);
    expect([pageRoot.status, pageAbsent.status]).toEqual([200, 200]);
    expect(pageRoot.json.target).toEqual({ status: 'not_found' });
    expect(pageRoot.json.target).toEqual(pageAbsent.json.target);

    const appRoot = await call(browser(USER), 'POST', `/auth/cli-handoffs/${onRootGrant.id}/approve`, { password: ACCOUNT_PASSWORD });
    const appAbsent = await call(browser(USER), 'POST', `/auth/cli-handoffs/${onAbsent.id}/approve`, { password: ACCOUNT_PASSWORD });
    expect([appRoot.status, appRoot.json.code]).toEqual([404, 'HANDOFF_TARGET_NOT_FOUND']);
    expect(appRoot.text).toBe(appAbsent.text);

    const st = await call({ ...REQ_USER.headers, 'X-RelayHall-Code-Verifier': onRootGrant.verifier }, 'GET', `/auth/cli-handoffs/${onRootGrant.id}/status`);
    expect(st.json).toEqual({ success: true, state: 'closed' });
    expect((await pool.query('SELECT 1 FROM step_up_tokens WHERE handoff_id = $1', [onRootGrant.id])).rows.length).toBe(0);
    expect(await grantExists(rootOnlyGrant)).toBe(true);

    const directRootCall = await call(USER.headers, 'DELETE', `/grants/${rootOnlyGrant}`);
    expect(directRootCall.status).toBe(403);
    expect(await grantExists(rootOnlyGrant)).toBe(true);
  });

  test('8. Framing headers contract verification (frontend/nginx.conf isolates /dashboard/cli-handoff/)', () => {
    const conf = fs.readFileSync(path.resolve(__dirname, '../../../frontend/nginx.conf'), 'utf8');
    const cspMatch = /set\s+\$relayhall_csp\s+"([^"]+)";/.exec(conf);
    const handoffCspMatch = /set\s+\$relayhall_csp_handoff\s+"([^"]+)";/.exec(conf);
    expect(cspMatch).not.toBeNull();
    expect(handoffCspMatch).not.toBeNull();
    expect(cspMatch![1]).toContain("frame-ancestors 'self'");
    expect(handoffCspMatch![1]).toBe(cspMatch![1].replace("frame-ancestors 'self'", "frame-ancestors 'none'"));

    const blockStart = conf.indexOf('location ^~ /dashboard/cli-handoff/');
    expect(blockStart).toBeGreaterThan(-1);
    const blockEnd = conf.indexOf('}', blockStart);
    const handoffBlock = conf.slice(blockStart, blockEnd);
    expect(handoffBlock).toContain('add_header Content-Security-Policy $relayhall_csp_handoff always;');
    expect(handoffBlock).toContain('add_header X-Frame-Options "DENY" always;');
    expect(handoffBlock).toContain('add_header Cache-Control "no-store" always;');
  });
});
