import crypto from 'crypto';
import {
  INVOKER_ASSERTION_DEFAULT_TTL_SECONDS,
  INVOKER_ASSERTION_MAX_TTL_SECONDS,
  INVOKER_ASSERTION_SKEW_SECONDS,
  INVOKER_ASSERTION_TYP,
  assertInvokerPairwiseSecretConfigured,
  signInvokerAssertion,
  verifyInvokerAssertionSignature,
} from '../services/InvokerAssertionSigner';
import { resetKnowledgeAssertionKeysetCache } from '../services/KnowledgeAssertionSigner';
import { mapStreamRow } from '../services/UnifiedTaskTimeline';

const KEY_PAIR = crypto.generateKeyPairSync('ed25519');
const PRIVATE_PKCS8 = (KEY_PAIR.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const INVOKER_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const GROUP_A = '44444444-4444-4444-8444-444444444444';
const GROUP_B = '55555555-5555-4555-8555-555555555555';

function makeMockQueryable(collision = false) {
  const seen = new Set<string>();
  return {
    seen,
    async query(_sql: string, params?: unknown[]) {
      const jti = String(params?.[0] ?? '');
      if (collision || seen.has(jti)) {
        return { rows: [], rowCount: 0 };
      }
      seen.add(jti);
      return { rows: [{ jti }], rowCount: 1 };
    },
  };
}

describe('InvokerAssertionSigner (A-2, A-4, A-5, 000e2b11 fail-closed)', () => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    RELAYHALL_KNOWLEDGE_ASSERTION_KEYS: process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS,
    RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY: process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY,
    RELAYHALL_GATEWAY_ISOLATION_SECRET: process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET,
    RELAYHALL_CREDENTIAL_KEYS: process.env.RELAYHALL_CREDENTIAL_KEYS,
    JWT_SECRET: process.env.JWT_SECRET,
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ 'inv-k1': PRIVATE_PKCS8 });
    process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'inv-k1';
    process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET = 'test-isolation-secret-32-bytes-minimum';
    resetKnowledgeAssertionKeysetCache();
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetKnowledgeAssertionKeysetCache();
  });

  it('signs pairwise and direct statements with exact A-2 claims, TTL clamps, and offline verification', async () => {
    const q = makeMockQueryable();
    const invokedAt = new Date('2026-12-06T20:00:00.000Z');
    const signed = await signInvokerAssertion({
      issuer: 'https://relayhall.example/api',
      serviceId: SERVICE_ID,
      invokerPrincipalId: INVOKER_ID,
      invokerHandle: 'alice',
      subjectMode: 'pairwise',
      handleDisclosed: false,
      groupIds: [GROUP_B, GROUP_A, GROUP_A],
      groupSources: { [GROUP_A]: 'local', [GROUP_B]: 'directory' },
      directoryStale: true,
      basis: 'blueprint',
      invokedAt,
      retryCount: 2,
      blueprintInstanceId: '66666666-6666-4666-8666-666666666666',
      taskId: TASK_ID,
      runId: 'run-42',
      snapshot: {
        serviceId: SERVICE_ID,
        unitRef: 'unit/build',
        descriptorVersion: 3,
        inputsHash: 'a'.repeat(64),
      },
      nonce: 'nonce-123',
      ttlSeconds: 999,
      queryable: q,
    });

    expect(signed.header).toEqual({
      alg: 'EdDSA',
      typ: INVOKER_ASSERTION_TYP,
      kid: 'inv-k1',
    });
    expect(signed.claims.iss).toBe('https://relayhall.example/api');
    expect(signed.claims.act).toBe('relayhall-core');
    expect(signed.claims.aud).toBe(SERVICE_ID);
    expect(signed.claims.sub).not.toBe(INVOKER_ID);
    expect(signed.claims.sub).toMatch(/^gw_sub_[a-f0-9]{32}$/);
    expect(signed.claims.hdl).toBeUndefined();
    expect(signed.claims.grp).toEqual([GROUP_A, GROUP_B]);
    expect(signed.claims.gsrc).toEqual({ [GROUP_A]: 'local', [GROUP_B]: 'directory' });
    expect(signed.claims.dstale).toBe(true);
    expect(signed.claims.bas).toBe('blueprint');
    expect(signed.claims.ivt).toBe(Math.floor(invokedAt.getTime() / 1000));
    expect(signed.claims.rty).toBe(2);
    expect(signed.claims.bli).toBe('66666666-6666-4666-8666-666666666666');
    expect(signed.claims.tsk).toBe(TASK_ID);
    expect(signed.claims.run).toBe('run-42');
    expect(signed.claims.unit).toEqual({ ref: 'unit/build', dv: 3 });
    expect(signed.claims.inh).toBe('a'.repeat(64));
    expect(signed.claims.nce).toBe('nonce-123');
    expect(signed.claims.exp - signed.claims.iat).toBe(INVOKER_ASSERTION_MAX_TTL_SECONDS);
    expect(signed.claims.iat - signed.claims.nbf).toBe(INVOKER_ASSERTION_SKEW_SECONDS);
    expect(q.seen.has(signed.jti)).toBe(true);

    const verified = verifyInvokerAssertionSignature(signed.token);
    expect(verified?.claims).toEqual(signed.claims);

    // Direct mode + handleDisclosed omits bli/run when absent and uses default TTL.
    const direct = await signInvokerAssertion({
      issuer: 'https://relayhall.example/api',
      serviceId: SERVICE_ID,
      invokerPrincipalId: INVOKER_ID,
      invokerHandle: 'alice',
      subjectMode: 'direct',
      handleDisclosed: true,
      groupIds: [],
      groupSources: {},
      directoryStale: false,
      basis: 'armed',
      invokedAt,
      retryCount: 0,
      taskId: TASK_ID,
      snapshot: { serviceId: SERVICE_ID, unitRef: null, descriptorVersion: null, inputsHash: 'b'.repeat(64) },
      nonce: 'n2',
      queryable: q,
    });
    expect(direct.claims.sub).toBe(INVOKER_ID);
    expect(direct.claims.hdl).toBe('alice');
    expect(direct.claims.bli).toBeUndefined();
    expect(direct.claims.run).toBeUndefined();
    expect(direct.claims.exp - direct.claims.iat).toBe(INVOKER_ASSERTION_DEFAULT_TTL_SECONDS);
  });

  it('rejects tampered signatures, wrong typ, invalid TTL, and colliding jti', async () => {
    const q = makeMockQueryable();
    const baseInput = {
      issuer: 'https://relayhall.example/api',
      serviceId: SERVICE_ID,
      invokerPrincipalId: INVOKER_ID,
      subjectMode: 'pairwise' as const,
      handleDisclosed: false,
      groupIds: [],
      groupSources: {},
      directoryStale: false,
      basis: 'armed' as const,
      invokedAt: new Date(),
      retryCount: 0,
      taskId: TASK_ID,
      snapshot: { serviceId: SERVICE_ID, unitRef: null, descriptorVersion: null, inputsHash: 'c'.repeat(64) },
      nonce: 'n3',
    };

    const signed = await signInvokerAssertion({ ...baseInput, queryable: q });
    const [h, p, s] = signed.token.split('.');
    expect(verifyInvokerAssertionSignature(`${h}.${p}.${s.slice(0, -2)}aa`)).toBeNull();
    const wrongTypHeader = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'knowledge-assertion+jwt', kid: 'inv-k1' })).toString('base64url');
    expect(verifyInvokerAssertionSignature(`${wrongTypHeader}.${p}.${s}`)).toBeNull();

    await expect(signInvokerAssertion({ ...baseInput, ttlSeconds: 0, queryable: q }))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_INVOKER_TTL' });

    await expect(signInvokerAssertion({ ...baseInput, queryable: makeMockQueryable(true) }))
      .rejects.toMatchObject({ status: 409, code: 'ASSERTION_JTI_COLLISION' });
  });

  it('fails closed in production when isolation secret is unconfigured (never falls back to raw principal id)', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.RELAYHALL_GATEWAY_ISOLATION_SECRET;
    delete process.env.RELAYHALL_CREDENTIAL_KEYS;
    delete process.env.JWT_SECRET;

    expect(() => assertInvokerPairwiseSecretConfigured()).toThrow(
      expect.objectContaining({ status: 503, code: 'GATEWAY_ISOLATION_SECRET_UNCONFIGURED' }),
    );

    const q = makeMockQueryable();
    await expect(
      signInvokerAssertion({
        issuer: 'https://relayhall.example/api',
        serviceId: SERVICE_ID,
        invokerPrincipalId: INVOKER_ID,
        subjectMode: 'pairwise',
        handleDisclosed: false,
        groupIds: [],
        groupSources: {},
        directoryStale: false,
        basis: 'armed',
        invokedAt: new Date(),
        retryCount: 0,
        taskId: TASK_ID,
        snapshot: { serviceId: SERVICE_ID, unitRef: null, descriptorVersion: null, inputsHash: 'd'.repeat(64) },
        nonce: 'n4',
        queryable: q,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'GATEWAY_ISOLATION_SECRET_UNCONFIGURED' });
    expect(q.seen.size).toBe(0);
  });

  it('humanizes invoker.assertion.issued and invoker.stale system timeline events cleanly', () => {
    const issued = mapStreamRow({
      id: 'evt-1',
      created_at: '2026-12-06T20:00:00.000Z',
      provenance: 'system',
      event_type: 'invoker.assertion.issued',
      content: null,
      metadata: { jti: 'j-1', serviceId: SERVICE_ID },
    });
    const stale = mapStreamRow({
      id: 'evt-2',
      created_at: '2026-12-06T20:01:00.000Z',
      provenance: 'system',
      event_type: 'invoker.stale',
      content: null,
      metadata: { serviceId: SERVICE_ID },
    });
    expect(issued.title).toBe('Invoker statement issued');
    expect(issued.provenance).toBe('system');
    expect(stale.title).toBe('Execution profile changed since armed');
    expect(stale.provenance).toBe('system');
  });
});
