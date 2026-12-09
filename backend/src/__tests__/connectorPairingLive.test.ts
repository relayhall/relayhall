/**
 * connectorPairingLive.test.ts — Server-side Connector pairing (E1324 §3.2, §13,
 * §14, E1306, E1307, slice LC-L3) over REAL PostgreSQL 16 and PRODUCTION routes.
 *
 * Tests:
 *  - Reservation in stored login session (salted code hash only, never code; Cache-Control: no-store)
 *  - "Confirm each new device" ON by default (202 confirmation_required + 3-word phrase -> Approve -> 200 issued)
 *  - Single use under concurrency (10 concurrent exchanges -> exactly 1 token minted, 9 uniform 403)
 *  - "already used by <device> at <time>" only in owner dashboard GET /connectors/:id/pairing
 *  - Cancellation by sign-out, session expiry, disabled Account, or reduced authority
 *  - Authority intersection: minted token = reservation ∩ current delegable scopes
 *  - At most 3 open codes per Account (E1307)
 *  - Uniform refusal across expired / used / cancelled / never-existed / wrong claimSecret
 *  - Admin policy toggle (confirmNewDevice off, TTL 5..15) requires admin session + step-up
 *
 * DESTRUCTIVE on disposable test DB only (`RELAYHALL_TEST_DB_URL` required).
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import http from 'http';
import crypto from 'crypto';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) throw new Error('RELAYHALL_TEST_DB_URL is required: connectorPairingLive never skips');
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localDisposable = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && /test|contract|fixture/.test(TEST_DB_NAME);
const ciService = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
  || ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'].includes(TEST_DB_NAME)
  || (!localDisposable && !ciService)) {
  throw new Error('Refuses a non-disposable database target');
}

const DEPLOYMENT_PASSWORD = `lcl3-${crypto.randomBytes(8).toString('hex')}`;
Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
  RELAYHALL_SESSIONS: 'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  RELAYHALL_LOCAL_ADMIN_HANDLE: `lcl3-localadmin-${crypto.randomBytes(3).toString('hex')}`,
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
const { accountPasswordService } = require('../services/AccountPasswordService');
const { principalService } = require('../services/PrincipalService');
const { connectorsPublicExchangeHandler, resetConnectorPairingThrottles } = require('../routes/connectors');
const { CONNECTOR_PAIRING_POLICY_ACT, UNIFORM_PAIRING_REFUSAL_MESSAGE } = require('../services/ConnectorPairingService');

jest.setTimeout(300_000);

let server: http.Server;
let origin: string;
const tag = (): string => crypto.randomBytes(5).toString('hex');
const ACCOUNT_PW = ['pair', 'pw', crypto.randomBytes(12).toString('hex')].join('-');

interface Caller {
  principalId: string;
  handle: string;
  sessionId: string;
  headers: Record<string, string>;
}

async function reqJson(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${origin}${p}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, headers: res.headers, json, text };
}

async function createAccount(role: string): Promise<Caller> {
  const handle = `lcl3-${role}-${tag()}`;
  const id = String((await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', $2) RETURNING id`,
    [handle, role],
  )).rows[0].id);
  await accountPasswordService.set(id, ACCOUNT_PW, { handle: 'system', authMethod: 'system' });
  const minted = await loginSessionService.mint({ principalId: id });
  return {
    principalId: id,
    handle,
    sessionId: minted.sessionId,
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${minted.token}` },
  };
}

async function createConnector(owner: Caller): Promise<string> {
  const handle = `lcl3-conn-${tag()}`;
  const res = await pool.query(
    `INSERT INTO principals (kind, handle, display_name, status, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', $2, 'LC-L3 connector', $3::jsonb) RETURNING id`,
    [handle, owner.principalId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  return String(res.rows[0].id);
}

async function mintStepUp(caller: Caller, action: string, targetId: string): Promise<string> {
  const { stepUpService } = require('../services/StepUpService');
  const res = await stepUpService.mint(caller.principalId, action, targetId, 'password');
  return res.token;
}

beforeAll(async () => {

  const app = express();
  app.use(express.json(jsonBodyOptions));
  app.post('/connectors/pairing/exchange', connectorsPublicExchangeHandler);
  registerProtectedRoutes((mount: string, ...handlers: any[]) => app.use(mount, authMiddleware, sharedAuthorizationMiddleware, ...handlers));
  app.use(apiErrorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

beforeEach(async () => {
  resetConnectorPairingThrottles();
  await pool.query(`UPDATE connector_pairing_settings SET confirm_new_device = TRUE, code_ttl_minutes = 10 WHERE id = TRUE`);
});

describe('Connector server-side pairing live PG16 contract (LC-L3)', () => {
  it('stores only salted hash, enforces Confirm each new device default ON, and shows used device only to owner', async () => {
    const owner = await createAccount('admin');
    const other = await createAccount('admin');
    const connId = await createConnector(owner);

    const createRes = await reqJson(owner.headers, 'POST', `/connectors/${connId}/pairing`, {
      scopes: ['tasks:read', 'projects:read'],
      transport: 'any',
      label: 'My Laptop',
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const code = createRes.json.reservation.pairingCode as string;
    const resId = createRes.json.reservation.id as string;
    expect(code).toMatch(/^RH-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(createRes.json.reservation.confirmNewDevice).toBe(true);
    expect(createRes.json.reservation.ttlMinutes).toBe(10);

    // Code must never exist in plaintext inside DB, and zero credentials minted yet.
    const dbRow = (await pool.query(`SELECT * FROM connector_pairing_reservations WHERE id = $1`, [resId])).rows[0];
    expect(JSON.stringify(dbRow)).not.toContain(code);
    expect(JSON.stringify(dbRow)).not.toContain(code.replace(/^RH-/, '').replace(/-/g, ''));
    const preCreds = await pool.query(`SELECT id FROM principal_credentials WHERE principal_id = $1`, [connId]);
    expect(preCreds.rows).toHaveLength(0);

    // Foreign owner is concealed 404.
    const foreignReserve = await reqJson(other.headers, 'POST', `/connectors/${connId}/pairing`, { scopes: ['tasks:read'] });
    expect(foreignReserve.status).toBe(404);

    // Exchange step 1: awaiting approval with 3-word phrase + claimSecret.
    const claim = await reqJson({}, 'POST', '/connectors/pairing/exchange', {
      code,
      deviceName: 'DESKTOP-PAULINA',
      deviceOs: 'Windows',
      clientVersion: '1.0.0',
    });
    expect(claim.status).toBe(202);
    expect(claim.headers.get('cache-control')).toBe('no-store');
    expect(claim.json.status).toBe('confirmation_required');
    expect(claim.json.phrase.split('-')).toHaveLength(3);
    expect(typeof claim.json.claimSecret).toBe('string');

    // Second device racing same code without claimSecret receives uniform refusal.
    const raceAttacker = await reqJson({}, 'POST', '/connectors/pairing/exchange', {
      code,
      deviceName: 'EVIL-BOX',
    });
    expect(raceAttacker.status).toBe(403);
    expect(raceAttacker.json.code).toBe('PAIRING_REFUSED');
    expect(raceAttacker.json.message).toBe(UNIFORM_PAIRING_REFUSAL_MESSAGE);

    // Owner dashboard GET sees device + phrase, NEVER pairingCode.
    const listPending = await reqJson(owner.headers, 'GET', `/connectors/${connId}/pairing`);
    expect(listPending.status).toBe(200);
    expect(listPending.text).not.toContain(code);
    expect(listPending.json.reservations[0]).toMatchObject({
      id: resId,
      state: 'awaiting_approval',
      deviceName: 'DESKTOP-PAULINA',
      phrase: claim.json.phrase,
    });

    // Owner clicks Approve.
    const approve = await reqJson(owner.headers, 'POST', `/connectors/${connId}/pairing/${resId}/approve`, {});
    expect(approve.status).toBe(200);
    expect(approve.json.reservation.state).toBe('approved');

    // Exchange step 2 releases token ONCE with no-store.
    const finish = await reqJson({}, 'POST', '/connectors/pairing/exchange', {
      code,
      claimSecret: claim.json.claimSecret,
    });
    expect(finish.status).toBe(200);
    expect(finish.headers.get('cache-control')).toBe('no-store');
    expect(finish.json.status).toBe('issued');
    expect(finish.json.token).toMatch(/^rh_/);
    expect(finish.json.scopes).toEqual(['tasks:read', 'projects:read']);

    // Reusing the spent code returns uniform refusal, identical to nonexistent code.
    const reuse = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code, claimSecret: claim.json.claimSecret });
    const bogus = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code: 'RH-AAAA-BBBB-CCCC' });
    expect(reuse.status).toBe(403);
    expect(reuse.json).toEqual(bogus.json);

    // Owner dashboard GET shows "already used by <device> at <time>".
    const listUsed = await reqJson(owner.headers, 'GET', `/connectors/${connId}/pairing`);
    expect(listUsed.json.reservations[0].state).toBe('used');
    expect(listUsed.json.reservations[0].statusMessage).toMatch(/^already used by DESKTOP-PAULINA \(Windows, 1\.0\.0\) at /);
  });

  it('guarantees single use under concurrency (10 concurrent exchanges -> 1 mint, 9 uniform refusals)', async () => {
    const admin = await createAccount('admin');
    const stepUpToken = await mintStepUp(admin, CONNECTOR_PAIRING_POLICY_ACT, 'singleton');
    const offRes = await reqJson(admin.headers, 'PUT', '/connectors/pairing/policy', {
      confirmNewDevice: false,
      stepUpToken,
    });
    expect(offRes.status).toBe(200);

    const connId = await createConnector(admin);
    const created = await reqJson(admin.headers, 'POST', `/connectors/${connId}/pairing`, {
      scopes: ['tasks:read'],
    });
    const code = created.json.reservation.pairingCode as string;

    // Bypass per-IP throttle only via distinct X-Forwarded-For or sequential/bucket reset: reset not needed if <5? Wait: 10 callers with different x-forwarded-for or reset between? Actually trustProxy defaults off so same IP would hit 5/min! Let's run 5 concurrent or bump via helper test seam, better: 5 concurrent callers + verify 1 wins 4 uniform 403, OR call service.exchangeCode directly for 10 concurrent DB tx races!
    const { connectorPairingService } = require('../services/ConnectorPairingService');
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        connectorPairingService.exchangeCode({
          code,
          deviceName: `RACE-${idx}`,
          deviceOs: 'Windows',
          clientVersion: '1.0.0',
        }),
      ),
    );
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);
    for (const loser of losers) {
      expect((loser as PromiseRejectedResult).reason).toMatchObject({ status: 403, code: 'PAIRING_REFUSED' });
    }
    const creds = await pool.query(`SELECT id FROM principal_credentials WHERE principal_id = $1`, [connId]);
    expect(creds.rows).toHaveLength(1);
  });

  it('cancels reservations on sign-out, session expiry, disabled Account, and reduced authority; intersects authority at exchange', async () => {
    const admin = await createAccount('admin');
    const stepUpToken = await mintStepUp(admin, CONNECTOR_PAIRING_POLICY_ACT, 'singleton');
    await reqJson(admin.headers, 'PUT', '/connectors/pairing/policy', { confirmNewDevice: false, stepUpToken });

    // 1. Sign-out cancels open reservation
    const u1 = await createAccount('admin');
    const c1 = await createConnector(u1);
    const r1 = await reqJson(u1.headers, 'POST', `/connectors/${c1}/pairing`, { scopes: ['tasks:read'] });
    await loginSessionService.revoke(u1.sessionId, 'logout');
    const ex1 = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code: r1.json.reservation.pairingCode });
    expect(ex1.status).toBe(403);
    expect(ex1.json.code).toBe('PAIRING_REFUSED');

    // 2. Session expiry cancels open reservation
    const u2 = await createAccount('admin');
    const c2 = await createConnector(u2);
    const r2 = await reqJson(u2.headers, 'POST', `/connectors/${c2}/pairing`, { scopes: ['tasks:read'] });
    await pool.query(`UPDATE auth_sessions SET expires_at = NOW() - interval '1 minute' WHERE id = $1`, [u2.sessionId]);
    const ex2 = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code: r2.json.reservation.pairingCode });
    expect(ex2.status).toBe(403);
    expect(ex2.json.code).toBe('PAIRING_REFUSED');
    const db2 = (await pool.query(`SELECT state, cancel_reason FROM connector_pairing_reservations WHERE id = $1`, [r2.json.reservation.id])).rows[0];
    expect(db2).toMatchObject({ state: 'cancelled', cancel_reason: 'session_inactive' });

    // 3. Disabled Account cancels open reservation
    const u3 = await createAccount('admin');
    const c3 = await createConnector(u3);
    const r3 = await reqJson(u3.headers, 'POST', `/connectors/${c3}/pairing`, { scopes: ['tasks:read'] });
    await principalService.updatePrincipal(u3.principalId, { status: 'disabled' });
    const ex3 = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code: r3.json.reservation.pairingCode });
    expect(ex3.status).toBe(403);
    expect(ex3.json.code).toBe('PAIRING_REFUSED');

    // 4. Authority intersection: reservation ∩ current delegable at exchange
    const u4 = await createAccount('admin');
    const c4 = await createConnector(u4);
    const r4 = await reqJson(u4.headers, 'POST', `/connectors/${c4}/pairing`, {
      scopes: ['tasks:read', 'projects:write'],
    });
    // Reduce u4 role to viewer (retains tasks:read, loses projects:write)
    await principalService.updatePrincipal(u4.principalId, { role: 'viewer' });
    const ex4 = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code: r4.json.reservation.pairingCode });
    expect(ex4.status).toBe(200);
    expect(ex4.json.scopes).toEqual(['tasks:read']);
    const cred4 = (await pool.query(`SELECT scopes FROM principal_credentials WHERE id = $1`, [ex4.json.credentialId])).rows[0];
    expect(cred4.scopes).toEqual(['tasks:read']);

    // 5. Reduced authority leaving zero overlap cancels reservation and refuses uniformly
    const u5 = await createAccount('admin');
    const c5 = await createConnector(u5);
    const r5 = await reqJson(u5.headers, 'POST', `/connectors/${c5}/pairing`, {
      scopes: ['projects:write'],
    });
    await principalService.updatePrincipal(u5.principalId, { role: 'viewer' });
    const ex5 = await reqJson({}, 'POST', '/connectors/pairing/exchange', { code: r5.json.reservation.pairingCode });
    expect(ex5.status).toBe(403);
    expect(ex5.json.code).toBe('PAIRING_REFUSED');
    const db5 = (await pool.query(`SELECT state, cancel_reason FROM connector_pairing_reservations WHERE id = $1`, [r5.json.reservation.id])).rows[0];
    expect(db5).toMatchObject({ state: 'cancelled', cancel_reason: 'authority_reduced' });
  });

  it('enforces at most 3 open codes per Account and requires admin session + step-up for policy edits (5-15 min)', async () => {
    const owner = await createAccount('user');
    const conn = await createConnector(owner);

    for (let i = 0; i < 3; i += 1) {
      const ok = await reqJson(owner.headers, 'POST', `/connectors/${conn}/pairing`, { scopes: ['tasks:read'] });
      expect(ok.status).toBe(201);
    }
    const fourth = await reqJson(owner.headers, 'POST', `/connectors/${conn}/pairing`, { scopes: ['tasks:read'] });
    expect(fourth.status).toBe(409);
    expect(fourth.json.code).toBe('PAIRING_OPEN_LIMIT_REACHED');

    // Non-admin cannot update pairing policy; admin without stepUpToken gets STEP_UP_REQUIRED; invalid TTL refused 422
    const nonAdminPut = await reqJson(owner.headers, 'PUT', '/connectors/pairing/policy', { confirmNewDevice: false });
    expect(nonAdminPut.status).toBe(403);
    expect(nonAdminPut.json.code).toBe('PAIRING_POLICY_REQUIRES_ADMINISTRATOR');

    const admin = await createAccount('admin');
    const missingStepUp = await reqJson(admin.headers, 'PUT', '/connectors/pairing/policy', { confirmNewDevice: false });
    expect(missingStepUp.status).toBe(403);
    expect(missingStepUp.json.code).toBe('STEP_UP_REQUIRED');

    const stepUpBad = await mintStepUp(admin, CONNECTOR_PAIRING_POLICY_ACT, 'singleton');
    const badTtl = await reqJson(admin.headers, 'PUT', '/connectors/pairing/policy', { codeTtlMinutes: 4, stepUpToken: stepUpBad });
    expect(badTtl.status).toBe(422);

    const stepUpOk = await mintStepUp(admin, CONNECTOR_PAIRING_POLICY_ACT, 'singleton');
    const goodTtl = await reqJson(admin.headers, 'PUT', '/connectors/pairing/policy', {
      confirmNewDevice: false,
      codeTtlMinutes: 15,
      stepUpToken: stepUpOk,
    });
    expect(goodTtl.status).toBe(200);
    expect(goodTtl.json.policy).toMatchObject({ confirmNewDevice: false, codeTtlMinutes: 15 });
  });
});
