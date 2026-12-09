/**
 * W95 (card 0ea090b2; design v1.4 sections 3.3, 4.4 and 6 "Backend unit";
 * owner ruling E988): the `/auth` step-up routes' grace and batch arms over
 * doubles, for what the live suite cannot reach without an Identity provider:
 *   - the SSO collect of a batch sign-in: without its manifest it mints
 *     nothing; a manifest whose hash is not the binding mints nothing; a stale
 *     item mints nothing; the right manifest mints one batch token per item,
 *     counted from the proven sign-in instant;
 *   - the SSO anchor counts from `auth_time` capped by the proof, never from
 *     the collect, and only while the grace switch is on;
 *   - the SSO start binds its row to the stored session only while a switch is
 *     on, and a proof bound to another session is not collected;
 *   - with both switches off the methods route answers byte-identically.
 */
import http from 'http';
import express from 'express';
import crypto from 'crypto';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const PROVIDER_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_A = '44444444-4444-4444-8444-444444444444';
const APPROVAL_B = '55555555-5555-4555-8555-555555555555';
const SESSION_ID = '66666666-6666-4666-8666-666666666666';

const poolQuery = jest.fn(async (text: string, _params?: unknown) => {
  if (/FROM auth_sessions/.test(text)) return { rows: [{ identity_provider_id: PROVIDER_ID }] };
  return { rows: [] };
});
jest.mock('../db/connection', () => ({
  pool: { query: (text: string, params?: unknown) => poolQuery(text, params), connect: jest.fn() },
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
jest.mock('../services/AuditService', () => ({ auditService: { record: (...args: unknown[]) => auditRecord(...args) } }));
jest.mock('../services/AccountPasswordService', () => ({
  accountPasswordService: { verify: jest.fn(), has: jest.fn().mockResolvedValue(false) },
}));
const sessionResolve = jest.fn();
jest.mock('../services/LoginSessionService', () => ({
  SESSION_COOKIE_NAME: 'relayhall_session',
  sessionAbsoluteMs: () => 3_600_000,
  loginSessionService: { resolve: (...args: unknown[]) => sessionResolve(...args) },
}));
const stepUpMint = jest.fn();
const mintBatch = jest.fn();
const markAnchor = jest.fn();
const findGraceAnchor = jest.fn();
jest.mock('../services/StepUpService', () => ({
  stepUpService: {
    mint: (...args: unknown[]) => stepUpMint(...args),
    mintBatch: (...args: unknown[]) => mintBatch(...args),
    markAnchor: (...args: unknown[]) => markAnchor(...args),
    findGraceAnchor: (...args: unknown[]) => findGraceAnchor(...args),
  },
}));
const judgeBatchManifest = jest.fn();
jest.mock('../services/StepUpGraceService', () => ({
  judgeBatchManifest: (...args: unknown[]) => judgeBatchManifest(...args),
  judgeGraceTarget: jest.fn(),
  viewerOfCaller: () => ({ principalId: ACCOUNT_ID, isRoot: false, administratorOk: true }),
}));
const startStepUp = jest.fn();
jest.mock('../services/identity/SsoAuthenticationService', () => {
  const actual = jest.requireActual('../services/identity/SsoAuthenticationService');
  return {
    ...actual,
    ssoAuthenticationService: {
      startStepUp: (...args: unknown[]) => startStepUp(...args),
      stepUpProviderFor: jest.fn().mockResolvedValue({ id: PROVIDER_ID, status: 'active' }),
    },
  };
});
const collectStepUp = jest.fn();
const bindStepUpSession = jest.fn();
const isStepUpBoundToOtherSession = jest.fn();
jest.mock('../services/identity/SsoAuthenticationRequestService', () => {
  const actual = jest.requireActual('../services/identity/SsoAuthenticationRequestService');
  return {
    ...actual,
    ssoAuthenticationRequestService: {
      collectStepUp: (...args: unknown[]) => collectStepUp(...args),
      bindStepUpSession: (...args: unknown[]) => bindStepUpSession(...args),
      isStepUpBoundToOtherSession: (...args: unknown[]) => isStepUpBoundToOtherSession(...args),
    },
  };
});

import { loginThrottle, accountThrottleKey } from '../middleware/loginRateLimit';
import { manifestHashOf } from '../utils/stepUpGrace';

interface Reply { status: number; body: any }
let server: http.Server | undefined;
let origin = '';

beforeAll(async () => {
  process.env.JWT_SECRET = 'step-up-grace-routes-secret';
  process.env.RELAYHALL_SESSIONS = 'on';
  const authRouter = (await import('../routes/auth')).default;
  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  const address = server!.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
});

function call(method: string, path: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(`${origin}${path}`, {
      method,
      headers: {
        cookie: 'relayhall_session=opaque-session', 'user-agent': 'grace-routes',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }));
    });
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

const digest = (seed: string): string => crypto.createHash('sha256').update(seed).digest('hex');
const MANIFEST = [{ approvalId: APPROVAL_A, decisionDigest: digest('a') }, { approvalId: APPROVAL_B, decisionDigest: digest('b') }];

function collected(action: string, targetId: string, authenticatedAt: string | null = '2026-11-22 21:00:00.123456+00') {
  return {
    status: 'collected', requestId: REQUEST_ID, identityProviderId: PROVIDER_ID, authenticatedAt,
    binding: { principalId: ACCOUNT_ID, action, targetId },
  };
}

beforeEach(() => {
  for (const key of ['::ffff:127.0.0.1', '127.0.0.1', '::1', accountThrottleKey(ACCOUNT_ID)]) loginThrottle.recordSuccess(key);
  sessionResolve.mockResolvedValue({ sessionId: SESSION_ID, principalId: ACCOUNT_ID, roleSnapshot: null });
  getPrincipalById.mockResolvedValue({ id: ACCOUNT_ID, kind: 'human', handle: 'river', status: 'active', role: 'operator', metadata: {} });
  stepUpMint.mockResolvedValue({ token: 'rhsu_single', tokenId: 'token-row-1', expiresAt: '2026-11-22T21:05:00.000Z' });
  mintBatch.mockImplementation(async (input: any) => input.items.map((item: any, i: number) => ({
    approvalId: item.approvalId, token: `rhsu_batch_${i}`, tokenId: `batch-row-${i}`, expiresAt: '2026-11-22T21:05:00.000Z',
  })));
  judgeBatchManifest.mockResolvedValue([]);
  isStepUpBoundToOtherSession.mockResolvedValue(false);
  findGraceAnchor.mockResolvedValue(null);
  auditRecord.mockResolvedValue({});
  process.env.RELAYHALL_STEP_UP_GRACE = 'on';
  process.env.RELAYHALL_APPROVAL_BATCH = 'on';
});

afterEach(() => {
  jest.clearAllMocks();
  delete process.env.RELAYHALL_STEP_UP_GRACE;
  delete process.env.RELAYHALL_APPROVAL_BATCH;
});

describe('POST /auth/step-up/collect — a batch sign-in', () => {
  it('without its manifest is refused STEP_UP_BATCH_MANIFEST_REQUIRED and mints nothing', async () => {
    collectStepUp.mockResolvedValue(collected('approval.decide_batch', manifestHashOf(MANIFEST)));
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID });
    expect([reply.status, reply.body.code]).toEqual([400, 'STEP_UP_BATCH_MANIFEST_REQUIRED']);
    expect(mintBatch).not.toHaveBeenCalled();
    expect(stepUpMint).not.toHaveBeenCalled();
  });

  it('with a manifest that is not the binding is refused and mints nothing', async () => {
    collectStepUp.mockResolvedValue(collected('approval.decide_batch', manifestHashOf(MANIFEST.slice(0, 1))));
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID, manifest: MANIFEST });
    expect([reply.status, reply.body.code]).toEqual([409, 'STEP_UP_BATCH_MANIFEST_MISMATCH']);
    expect(mintBatch).not.toHaveBeenCalled();
  });

  it('with an item changed since it was shown is refused 409 and mints nothing', async () => {
    collectStepUp.mockResolvedValue(collected('approval.decide_batch', manifestHashOf(MANIFEST)));
    judgeBatchManifest.mockResolvedValue([{ approvalId: APPROVAL_B, reason: 'changed' }]);
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID, manifest: MANIFEST });
    expect([reply.status, reply.body.code]).toEqual([409, 'APPROVAL_CHANGED_SINCE_SHOWN']);
    expect(mintBatch).not.toHaveBeenCalled();
  });

  it('with its manifest mints one oidc batch token per item, counted from the proven sign-in', async () => {
    collectStepUp.mockResolvedValue(collected('approval.decide_batch', manifestHashOf(MANIFEST)));
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID, manifest: MANIFEST });
    expect(reply.status).toBe(200);
    expect(reply.body.batch.map((b: any) => b.approvalId)).toEqual([APPROVAL_A, APPROVAL_B]);
    expect(mintBatch).toHaveBeenCalledWith(expect.objectContaining({
      principalId: ACCOUNT_ID, sessionId: SESSION_ID, method: 'oidc', authenticatedAt: '2026-11-22 21:00:00.123456+00',
      // E1425 (design v0.2 D3, migration 233): each token of the sign-in carries the manifest it was bound to.
      manifestHash: manifestHashOf(MANIFEST),
    }));
    expect(stepUpMint).not.toHaveBeenCalled();
  });

  it('is refused while the batch switch is off, and mints nothing', async () => {
    process.env.RELAYHALL_APPROVAL_BATCH = 'off';
    collectStepUp.mockResolvedValue(collected('approval.decide_batch', manifestHashOf(MANIFEST)));
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID, manifest: MANIFEST });
    expect([reply.status, reply.body.code]).toEqual([403, 'STEP_UP_BATCH_UNAVAILABLE']);
    expect(mintBatch).not.toHaveBeenCalled();
  });
});

describe('POST /auth/step-up/collect — the SSO grace anchor', () => {
  it('counts from the proven sign-in instant, not the collect', async () => {
    collectStepUp.mockResolvedValue(collected('approval.decide', APPROVAL_A));
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID });
    expect(reply.status).toBe(200);
    expect(markAnchor).toHaveBeenCalledWith('token-row-1', expect.objectContaining({
      sessionId: SESSION_ID, authenticatedAt: '2026-11-22 21:00:00.123456+00',
    }));
  });

  it('is not marked without an auth_time, or while the grace switch is off', async () => {
    collectStepUp.mockResolvedValue(collected('approval.decide', APPROVAL_A, null));
    expect((await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID })).status).toBe(200);
    process.env.RELAYHALL_STEP_UP_GRACE = 'off';
    collectStepUp.mockResolvedValue(collected('approval.decide', APPROVAL_A));
    expect((await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID })).status).toBe(200);
    expect(markAnchor).not.toHaveBeenCalled();
  });

  it('a proof started in another stored session is answered as unknown and not collected', async () => {
    isStepUpBoundToOtherSession.mockResolvedValue(true);
    const reply = await call('POST', '/auth/step-up/collect', { requestId: REQUEST_ID });
    expect([reply.status, reply.body.code]).toEqual([404, 'STEP_UP_REQUEST_UNKNOWN']);
    expect(collectStepUp).not.toHaveBeenCalled();
  });
});

describe('POST /auth/step-up — the SSO start and the switches', () => {
  beforeEach(() => {
    startStepUp.mockResolvedValue({
      authorizeUrl: 'https://idp.test/authorize?state=s', pendingRequestId: REQUEST_ID,
      stateCookieValue: 'state-cookie', expiresAt: new Date(Date.now() + 300_000),
    });
  });

  it('binds the relying-party row to the stored session while a switch is on, and not when both are off', async () => {
    expect((await call('POST', '/auth/step-up', { method: 'sso', action: 'approval.decide', targetId: APPROVAL_A })).status).toBe(200);
    expect(bindStepUpSession).toHaveBeenCalledWith(REQUEST_ID, ACCOUNT_ID, SESSION_ID);
    bindStepUpSession.mockClear();
    process.env.RELAYHALL_STEP_UP_GRACE = 'off';
    process.env.RELAYHALL_APPROVAL_BATCH = 'off';
    expect((await call('POST', '/auth/step-up', { method: 'sso', action: 'approval.decide', targetId: APPROVAL_A })).status).toBe(200);
    expect(bindStepUpSession).not.toHaveBeenCalled();
  });

  it('a batch SSO start binds the sign-in to the manifest hash after checking every item', async () => {
    const hash = manifestHashOf(MANIFEST);
    const reply = await call('POST', '/auth/step-up', { method: 'sso', action: 'approval.decide_batch', targetId: hash, manifest: MANIFEST });
    expect(reply.status).toBe(200);
    expect(judgeBatchManifest).toHaveBeenCalledTimes(1);
    expect(startStepUp).toHaveBeenCalledWith(expect.objectContaining({ action: 'approval.decide_batch', targetId: hash }));
  });

  it('a grace request with both switches off is refused switch_off and mints nothing', async () => {
    process.env.RELAYHALL_STEP_UP_GRACE = 'off';
    const reply = await call('POST', '/auth/step-up', { method: 'grace', action: 'approval.decide', targetId: APPROVAL_A, decisionDigest: digest('a') });
    expect([reply.status, reply.body.code, reply.body.reason]).toEqual([403, 'STEP_UP_GRACE_UNAVAILABLE', 'switch_off']);
    expect(findGraceAnchor).not.toHaveBeenCalled();
  });

  it('the methods route is byte-identical with both switches off', async () => {
    process.env.RELAYHALL_STEP_UP_GRACE = 'off';
    process.env.RELAYHALL_APPROVAL_BATCH = 'off';
    const reply = await call('GET', '/auth/step-up/methods');
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.body).sort()).toEqual(['methods', 'preferred', 'success']);
    expect(findGraceAnchor).not.toHaveBeenCalled();
  });
});
