/**
 * CLI step-up design §9.1 / §8, slice CS-0: the step-up routes are throttled
 * like the login doors (per source AND per Account, before any bcrypt compare
 * or proof collection), a step-up success never resets another door's
 * backoff, and the password arm writes the `auth.step_up.mint` audit row the
 * collect arm writes, carrying ids only.
 *
 * The HTTP contract of the production `/auth` router, with its collaborators
 * doubled (as `stepUpSsoRoutes.test.ts`). The throttle itself is the real
 * module singleton the router uses, driven on a controlled clock.
 */
import express from 'express';
import http from 'http';
import bcrypt from 'bcrypt';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '44444444-4444-4444-8444-444444444444';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const BREAK_GLASS = 'break-glass-password';
const RIGHT = 'the-right-password';
const TOKEN = 'rhsu_value_that_must_never_reach_the_ledger';

const poolQuery = jest.fn(async (text: string) => {
  if (/FROM auth_sessions/.test(text)) return { rows: [{ identity_provider_id: null }] };
  return { rows: [] };
});
jest.mock('../db/connection', () => ({
  pool: { query: (text: string) => poolQuery(text), connect: jest.fn() },
}));
const getPrincipalById = jest.fn();
jest.mock('../services/PrincipalService', () => ({
  principalService: {
    getPrincipalByHandle: jest.fn(),
    getPrincipalById: (...args: unknown[]) => getPrincipalById(...args),
    getPrincipalByIdStrict: (...args: unknown[]) => getPrincipalById(...args),
  },
}));
const auditRecord = jest.fn();
jest.mock('../services/AuditService', () => ({
  auditService: { record: (...args: unknown[]) => auditRecord(...args) },
}));
const passwordVerify = jest.fn();
jest.mock('../services/AccountPasswordService', () => ({
  accountPasswordService: {
    verify: (...args: unknown[]) => passwordVerify(...args),
    has: jest.fn().mockResolvedValue(true),
  },
}));
const sessionResolve = jest.fn();
jest.mock('../services/LoginSessionService', () => ({
  SESSION_COOKIE_NAME: 'relayhall_session',
  sessionAbsoluteMs: () => 3_600_000,
  loginSessionService: { resolve: (...args: unknown[]) => sessionResolve(...args) },
}));
const stepUpMint = jest.fn();
jest.mock('../services/StepUpService', () => ({
  stepUpService: { mint: (...args: unknown[]) => stepUpMint(...args) },
}));
const startStepUp = jest.fn();
jest.mock('../services/identity/SsoAuthenticationService', () => {
  const actual = jest.requireActual('../services/identity/SsoAuthenticationService');
  return {
    ...actual,
    ssoAuthenticationService: {
      startStepUp: (...args: unknown[]) => startStepUp(...args),
      stepUpProviderFor: jest.fn().mockResolvedValue(null),
    },
  };
});
const collectStepUp = jest.fn();
jest.mock('../services/identity/SsoAuthenticationRequestService', () => {
  const actual = jest.requireActual('../services/identity/SsoAuthenticationRequestService');
  return {
    ...actual,
    ssoAuthenticationRequestService: { collectStepUp: (...args: unknown[]) => collectStepUp(...args) },
  };
});

import { loginThrottle, accountThrottleKey } from '../middleware/loginRateLimit';

interface Reply { status: number; body: any; headers: http.IncomingHttpHeaders }

const SOURCE_1 = '198.51.100.11';
const SOURCE_2 = '198.51.100.22';
const PEERS = ['::ffff:127.0.0.1', '127.0.0.1', '::1'];

function account(id: string, handle: string) {
  return { id, kind: 'human', handle, displayName: handle, status: 'active', role: 'orchestrator', legacyIdentity: false, metadata: {} };
}

let server: http.Server | undefined;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let routerRef: any;
let origin = '';
let now = 1_900_000_000_000;

beforeAll(async () => {
  process.env.JWT_SECRET = 'step-up-throttle-secret';
  process.env.RELAYHALL_SESSIONS = 'on';
  process.env.DASHBOARD_PASSWORD_HASH = await bcrypt.hash(BREAK_GLASS, 4);
  const authRouter = (await import('../routes/auth')).default;
  routerRef = authRouter;
  const app = express();
  // The loopback peer is a trusted proxy (`isTrustedPeer`), so the throttle
  // keys on X-Forwarded-For: that is how one suite speaks from two sources.
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/auth', authRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  const address = server!.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
});

function clearThrottle(): void {
  for (const key of [...PEERS, SOURCE_1, SOURCE_2, accountThrottleKey(ACCOUNT_A), accountThrottleKey(ACCOUNT_B)]) {
    loginThrottle.recordSuccess(key);
  }
}

let nowSpy: jest.SpyInstance;
beforeEach(() => {
  now = 1_900_000_000_000;
  nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  clearThrottle();
  // Two Accounts, told apart by their session cookie.
  sessionResolve.mockImplementation(async (token: string) => (
    token === 'session-b'
      ? { sessionId: 'sess-b', principalId: ACCOUNT_B, roleSnapshot: null }
      : { sessionId: 'sess-a', principalId: ACCOUNT_A, roleSnapshot: null }
  ));
  getPrincipalById.mockImplementation(async (id: string) => (
    id === ACCOUNT_B ? account(ACCOUNT_B, 'bea') : account(ACCOUNT_A, 'ada')
  ));
  passwordVerify.mockImplementation(async (handle: string, password: string) => (
    password === RIGHT ? { principal: account(handle === 'bea' ? ACCOUNT_B : ACCOUNT_A, handle), credentialId: 'cred-1' } : undefined
  ));
  stepUpMint.mockResolvedValue({ token: TOKEN, tokenId: 'token-row-7', expiresAt: '2026-10-28T20:05:00.000Z' });
  auditRecord.mockResolvedValue({});
});

afterEach(() => {
  nowSpy.mockRestore();
  jest.clearAllMocks();
  clearThrottle();
});

function call(path: string, body: unknown, headers: Record<string, string> = {}, base: string = origin): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        let parsed: unknown;
        try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
        resolve({ status: response.statusCode ?? 0, body: parsed, headers: response.headers });
      });
    });
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

const as = (sessionToken: string, source: string) => ({
  cookie: `relayhall_session=${sessionToken}`,
  'X-Forwarded-For': source,
});

const stepUp = (password: string, who: Record<string, string>) =>
  call('/auth/step-up', { password, action: 'approval.decide', targetId: 'f655be10' }, who);

describe('POST /auth/step-up (password arm) is throttled before the compare', () => {
  it('refuses 429 STEP_UP_THROTTLED with Retry-After once failures build up, without comparing', async () => {
    expect((await stepUp('wrong-1', as('session-a', SOURCE_1))).status).toBe(401);
    expect((await stepUp('wrong-2', as('session-a', SOURCE_1))).status).toBe(401);
    passwordVerify.mockClear();
    const throttled = await stepUp(RIGHT, as('session-a', SOURCE_1));
    expect(throttled.status).toBe(429);
    expect(throttled.body.code).toBe('STEP_UP_THROTTLED');
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // Throttled BEFORE bcrypt: the right password is never even compared.
    expect(passwordVerify).not.toHaveBeenCalled();
    expect(stepUpMint).not.toHaveBeenCalled();
  });

  it('throttles per ACCOUNT: the same session moved to another source stays in backoff', async () => {
    await stepUp('wrong-1', as('session-a', SOURCE_1));
    await stepUp('wrong-2', as('session-a', SOURCE_1));
    const moved = await stepUp(RIGHT, as('session-a', SOURCE_2));
    expect(moved.status).toBe(429);
    expect(moved.body.code).toBe('STEP_UP_THROTTLED');
    // A different Account from that other source is unaffected.
    expect((await stepUp(RIGHT, as('session-b', SOURCE_2))).status).toBe(200);
  });

  it('throttles per SOURCE: another Account from the same source stays in backoff', async () => {
    await stepUp('wrong-1', as('session-a', SOURCE_1));
    await stepUp('wrong-2', as('session-a', SOURCE_1));
    const sameSource = await stepUp(RIGHT, as('session-b', SOURCE_1));
    expect(sameSource.status).toBe(429);
    expect(sameSource.body.code).toBe('STEP_UP_THROTTLED');
  });

  it('shares the source budget with the login doors: break-glass failures throttle step-up', async () => {
    await call('/auth/login', { password: 'wrong-1' }, { 'X-Forwarded-For': SOURCE_1 });
    await call('/auth/login', { password: 'wrong-2' }, { 'X-Forwarded-For': SOURCE_1 });
    const reply = await stepUp(RIGHT, as('session-a', SOURCE_1));
    expect(reply.status).toBe(429);
  });

  it('a step-up SUCCESS never resets the backoff the login doors built on that source', async () => {
    for (const guess of ['wrong-1', 'wrong-2', 'wrong-3']) {
      await call('/auth/login', { password: guess }, { 'X-Forwarded-For': SOURCE_1 });
    }
    now += 5 * 60_000; // the backoff has elapsed; the failure count has not
    expect((await stepUp(RIGHT, as('session-a', SOURCE_1))).status).toBe(200);
    // One more break-glass guess. Had the step-up cleared the source, this
    // would be failure 1 (free); it is failure 4, so the door is closed again.
    expect((await call('/auth/login', { password: 'wrong-4' }, { 'X-Forwarded-For': SOURCE_1 })).status).toBe(401);
    const next = await call('/auth/login', { password: BREAK_GLASS }, { 'X-Forwarded-For': SOURCE_1 });
    expect(next.status).toBe(429);
  });

  it('a success clears the Account bucket, so the person is not punished afterwards', async () => {
    await stepUp('wrong-1', as('session-a', SOURCE_1));
    now += 5 * 60_000;
    expect((await stepUp(RIGHT, as('session-a', SOURCE_1))).status).toBe(200);
    // From a fresh source the Account is open again: its own bucket was cleared.
    expect((await stepUp(RIGHT, as('session-a', SOURCE_2))).status).toBe(200);
  });
});

describe('POST /auth/step-up { method: "sso" } honours the same backoff', () => {
  it('an Account in backoff cannot switch to the SSO arm to get around it', async () => {
    await stepUp('wrong-1', as('session-a', SOURCE_1));
    await stepUp('wrong-2', as('session-a', SOURCE_1));
    const reply = await call('/auth/step-up', { method: 'sso', action: 'approval.decide', targetId: 'x' }, as('session-a', SOURCE_2));
    expect(reply.status).toBe(429);
    expect(reply.body.code).toBe('STEP_UP_THROTTLED');
    expect(startStepUp).not.toHaveBeenCalled();
  });
});

describe('POST /auth/step-up/collect is throttled before the collection', () => {
  const collect = (who: Record<string, string>) => call('/auth/step-up/collect', { requestId: REQUEST_ID }, who);

  it('counts collections of a request id that is not this Account\'s, and refuses 429 before collecting again', async () => {
    collectStepUp.mockResolvedValue({ status: 'unknown' });
    expect((await collect(as('session-a', SOURCE_1))).status).toBe(404);
    expect((await collect(as('session-a', SOURCE_1))).status).toBe(404);
    collectStepUp.mockClear();
    const reply = await collect(as('session-a', SOURCE_2));
    expect(reply.status).toBe(429);
    expect(reply.body.code).toBe('STEP_UP_THROTTLED');
    expect(collectStepUp).not.toHaveBeenCalled();
  });

  it.each([
    ['pending', 409],
    ['already_collected', 409],
    ['refused', 400],
    ['expired', 400],
  ])('a %s answer is the outcome of her own request, and is never counted', async (status, code) => {
    collectStepUp.mockResolvedValue({ status });
    for (let i = 0; i < 6; i += 1) {
      expect((await collect(as('session-a', SOURCE_1))).status).toBe(code);
    }
  });

  it('a collected proof never resets the source backoff either', async () => {
    for (const guess of ['wrong-1', 'wrong-2', 'wrong-3']) {
      await call('/auth/login', { password: guess }, { 'X-Forwarded-For': SOURCE_1 });
    }
    now += 5 * 60_000;
    collectStepUp.mockResolvedValue({
      status: 'collected', requestId: REQUEST_ID, identityProviderId: 'idp-1',
      binding: { principalId: ACCOUNT_A, action: 'approval.decide', targetId: 'f655be10' },
    });
    expect((await collect(as('session-a', SOURCE_1))).status).toBe(200);
    await call('/auth/login', { password: 'wrong-4' }, { 'X-Forwarded-For': SOURCE_1 });
    expect((await call('/auth/login', { password: BREAK_GLASS }, { 'X-Forwarded-For': SOURCE_1 })).status).toBe(429);
  });
});

describe('the password arm writes auth.step_up.mint, ids only', () => {
  it('records method, action, target and the token row id, as the collect arm does', async () => {
    const reply = await stepUp(RIGHT, as('session-a', SOURCE_1));
    expect(reply.status).toBe(200);
    expect(reply.body.stepUpToken).toBe(TOKEN);
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith({
      action: 'auth.step_up.mint',
      actor: { principalId: ACCOUNT_A, handle: 'ada', authMethod: 'session' },
      resourceType: 'principal',
      resourceId: ACCOUNT_A,
      metadata: { method: 'password', action: 'approval.decide', target_id: 'f655be10', token_id: 'token-row-7' },
    });
  });

  it('never carries secret material: not the token, not the password, not an rhsu_ prefix', async () => {
    await stepUp(RIGHT, as('session-a', SOURCE_1));
    const written = JSON.stringify(auditRecord.mock.calls);
    expect(written).not.toContain(TOKEN);
    expect(written).not.toContain(RIGHT);
    expect(written).not.toContain('rhsu_');
  });

  it('a refused password mints nothing and writes no mint row', async () => {
    expect((await stepUp('wrong-1', as('session-a', SOURCE_1))).status).toBe(401);
    expect(stepUpMint).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('a mint that cannot be audited is not returned', async () => {
    auditRecord.mockRejectedValue(new Error('ledger unavailable'));
    const reply = await stepUp(RIGHT, as('session-a', SOURCE_1));
    expect(reply.status).toBe(500);
    expect(JSON.stringify(reply.body)).not.toContain(TOKEN);
  });
});

describe('a forwarded address can never reach an Account bucket', () => {
  // Review round 1 nice-to-have: the source key comes from X-Forwarded-For
  // behind the proxy, and the Account key is `account:<id>` in the same
  // throttle. A client that writes `account:<victim>` into the header must
  // not be able to push the victim's Account into backoff.
  const servers: http.Server[] = [];
  async function appWith(trust: number | boolean): Promise<string> {
    const app = express();
    app.set('trust proxy', trust);
    app.use(express.json());
    app.use('/auth', routerRef);
    const listening = await new Promise<http.Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    servers.push(listening);
    const address = listening.address();
    return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  }
  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  it.each([
    ['one trusted hop (the shipped setting): the proxy appends the real client last', 1, `account:${ACCOUNT_A}, ${SOURCE_2}`],
    ['a mis-set trust-everything proxy: a non-IP forwarded value is never a source key', true, `account:${ACCOUNT_A}`],
  ])('%s', async (_label, trust, forwarded) => {
    const base = await appWith(trust as number | boolean);
    // The attacker, holding only Account B's session, fails twice with the forged header.
    for (const guess of ['wrong-1', 'wrong-2']) {
      const reply = await call('/auth/step-up', { password: guess, action: 'approval.decide', targetId: 'f655be10' },
        { cookie: 'relayhall_session=session-b', 'X-Forwarded-For': forwarded }, base);
      expect(reply.status).toBe(401);
    }
    // Account A's own bucket is untouched: from a clean source she steps up at once.
    expect(loginThrottle.check(accountThrottleKey(ACCOUNT_A)).allowed).toBe(true);
    const victim = await call('/auth/step-up', { password: RIGHT, action: 'approval.decide', targetId: 'f655be10' },
      { cookie: 'relayhall_session=session-a', 'X-Forwarded-For': '203.0.113.99' });
    expect(victim.status).toBe(200);
  });
});
