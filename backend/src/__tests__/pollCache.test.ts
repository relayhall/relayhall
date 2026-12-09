import express from 'express';
import type { AddressInfo } from 'net';
import {
  POLL_CACHE_MAX_TTL_MS,
  authorityKey,
  pollCacheCounters,
  pollCacheInvalidation,
  pollCacheTtlMs,
  pollReadCache,
  resetPollCacheForTests,
} from '../middleware/pollCache';

describe('pollCache short-TTL single-flight cache', () => {
  let now = 1_000_000;
  let server: ReturnType<typeof express.application.listen>;
  let base: string;
  let handlerCalls = 0;
  let telemetryCalls = 0;
  let boardCalls = 0;
  let version = 1;
  let failNext = false;

  beforeAll((done) => {
    process.env.RELAYHALL_POLL_CACHE_TTL_MS = '5000';
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const actor = req.header('x-test-actor');
      if (actor) {
        const parsed = JSON.parse(actor);
        Object.assign(req, parsed);
      }
      next();
    });
    app.use(pollCacheInvalidation);

    app.get('/plugin-host/:name/bridge', pollReadCache('plugin-bridge', { ttlMs: 5_000 }), async (req, res) => {
      handlerCalls += 1;
      const delay = Number(req.query.delay ?? 0);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (failNext) {
        failNext = false;
        res.status(503).json({ code: 'PLUGIN_BRIDGE_UNAVAILABLE' });
        return;
      }
      res.set('Cache-Control', 'private, no-store');
      res.json({
        version,
        plugin: req.params.name,
        principal: (req as unknown as { principal?: { id: string } }).principal?.id ?? null,
        scopes: (req as unknown as { scopes?: string[] }).scopes ?? [],
      });
    });

    app.get('/telemetry/stats', pollReadCache('telemetry-stats', { groups: ['telemetry'], ttlMs: 2_000 }), (_req, res) => {
      telemetryCalls += 1;
      res.json({ telemetryCalls, version });
    });

    app.get('/notifications/actions', pollReadCache('notification-actions', { groups: ['board'], ttlMs: 2_000 }), (_req, res) => {
      boardCalls += 1;
      res.json({ boardCalls, version });
    });

    app.post('/tasks', (_req, res) => {
      version += 1;
      res.status(201).json({ version });
    });

    app.post('/telemetry/frames', (_req, res) => {
      res.status(202).json({ accepted: true });
    });

    server = app.listen(0, () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  afterAll((done) => {
    delete process.env.RELAYHALL_POLL_CACHE_TTL_MS;
    server.close(() => done());
  });

  beforeEach(() => {
    now = 1_000_000;
    handlerCalls = 0;
    telemetryCalls = 0;
    boardCalls = 0;
    version = 1;
    failNext = false;
    resetPollCacheForTests(() => now);
  });

  const json = async (res: Response): Promise<Record<string, any>> => (await res.json()) as Record<string, any>;

  const actorHeader = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    userId: 'acct-1',
    principal: { id: 'acct-1', kind: 'human', role: 'user', parentPrincipalId: null },
    scopes: ['services:read', 'tasks:read'],
    credentialId: 'cred-1',
    sessionId: 'sess-1',
    authMethod: 'session',
    ...overrides,
  });

  test('pollCacheTtlMs defaults off in test env unless configured, and caps at 10s', () => {
    expect(pollCacheTtlMs({ NODE_ENV: 'test' })).toBe(0);
    expect(pollCacheTtlMs({ NODE_ENV: 'production' })).toBe(POLL_CACHE_MAX_TTL_MS);
    expect(pollCacheTtlMs({ NODE_ENV: 'production', RELAYHALL_POLL_CACHE_TTL_MS: '60000' })).toBe(POLL_CACHE_MAX_TTL_MS);
    expect(pollCacheTtlMs({ NODE_ENV: 'test', RELAYHALL_POLL_CACHE_TTL_MS: '2500' })).toBe(2500);
    expect(pollCacheTtlMs({ NODE_ENV: 'production', RELAYHALL_POLL_CACHE_TTL_MS: '0' })).toBe(0);
  });

  test('never caches unauthenticated requests or non-serializable authority facts', () => {
    expect(authorityKey({} as never)).toBeNull();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(authorityKey({ principal: { id: 'p1' }, delegationLinks: circular } as never)).toBeNull();
  });

  test('isolates cache entries by Account, scopes, credential, and delegation', async () => {
    const r1 = await fetch(`${base}/plugin-host/demo/bridge`, { headers: { 'x-test-actor': actorHeader() } });
    const r2 = await fetch(`${base}/plugin-host/demo/bridge`, { headers: { 'x-test-actor': actorHeader() } });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('private, no-store');
    expect(r2.headers.get('x-relayhall-read-cache')).toBe('hit');
    expect(r2.headers.get('cache-control')).toBe('private, no-store');
    expect(handlerCalls).toBe(1);

    // Different Account
    const rOtherAcct = await fetch(`${base}/plugin-host/demo/bridge`, {
      headers: { 'x-test-actor': actorHeader({ userId: 'acct-2', principal: { id: 'acct-2', kind: 'human', role: 'user' } }) },
    });
    expect((await json(rOtherAcct)).principal).toBe('acct-2');
    expect(handlerCalls).toBe(2);

    // Same principal, narrower scopes
    const rNarrowScope = await fetch(`${base}/plugin-host/demo/bridge`, {
      headers: { 'x-test-actor': actorHeader({ scopes: ['services:read'] }) },
    });
    expect((await json(rNarrowScope)).scopes).toEqual(['services:read']);
    expect(handlerCalls).toBe(3);

    // Same principal, different delegationLinks
    const rDelegated = await fetch(`${base}/plugin-host/demo/bridge`, {
      headers: { 'x-test-actor': actorHeader({ delegationLinks: [{ principalId: 'svc-1' }] }) },
    });
    expect(rDelegated.status).toBe(200);
    expect(handlerCalls).toBe(4);

    // Anonymous request bypasses cache completely
    const rAnon1 = await fetch(`${base}/plugin-host/demo/bridge`);
    const rAnon2 = await fetch(`${base}/plugin-host/demo/bridge`);
    expect(rAnon1.status).toBe(200);
    expect(rAnon2.status).toBe(200);
    expect(handlerCalls).toBe(6);
  });

  test('coalesces concurrent identical requests via single-flight and expires after TTL', async () => {
    const hdrs = { 'x-test-actor': actorHeader() };
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => fetch(`${base}/plugin-host/demo/bridge?delay=40`, { headers: hdrs })),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const bodies = await Promise.all(responses.map((r) => json(r)));
    expect(bodies.every((b) => b.version === 1)).toBe(true);
    expect(handlerCalls).toBe(1);
    expect(pollCacheCounters('plugin-bridge').coalesced).toBe(9);

    now += 4_999;
    await fetch(`${base}/plugin-host/demo/bridge?delay=40`, { headers: hdrs });
    expect(handlerCalls).toBe(1);

    now += 2;
    await fetch(`${base}/plugin-host/demo/bridge?delay=40`, { headers: hdrs });
    expect(handlerCalls).toBe(2);
  });

  test('never caches errors and lets waiters recompute when leader fails', async () => {
    failNext = true;
    const hdrs = { 'x-test-actor': actorHeader() };
    const [a, b] = await Promise.all([
      fetch(`${base}/plugin-host/demo/bridge?delay=30`, { headers: hdrs }),
      fetch(`${base}/plugin-host/demo/bridge?delay=30`, { headers: hdrs }),
    ]);
    expect(a.status).toBe(503);
    expect(b.status).toBe(200);
    expect(handlerCalls).toBe(2);
  });

  test('invalidates board + telemetry on writes, while telemetry writes leave board-only caches intact', async () => {
    const hdrs = { 'x-test-actor': actorHeader() };
    expect((await json(await fetch(`${base}/notifications/actions`, { headers: hdrs }))).boardCalls).toBe(1);
    expect((await json(await fetch(`${base}/plugin-host/demo/bridge`, { headers: hdrs }))).version).toBe(1);
    expect((await json(await fetch(`${base}/telemetry/stats`, { headers: hdrs }))).telemetryCalls).toBe(1);

    // Telemetry write invalidates telemetry + plugin-bridge, NOT board-only caches
    await fetch(`${base}/telemetry/frames`, { method: 'POST', headers: hdrs });
    expect((await json(await fetch(`${base}/notifications/actions`, { headers: hdrs }))).boardCalls).toBe(1);
    expect(boardCalls).toBe(1);
    expect((await json(await fetch(`${base}/plugin-host/demo/bridge`, { headers: hdrs }))).version).toBe(1);
    expect(handlerCalls).toBe(2);
    expect((await json(await fetch(`${base}/telemetry/stats`, { headers: hdrs }))).telemetryCalls).toBe(2);
    expect(telemetryCalls).toBe(2);

    // Board write invalidates both board and telemetry
    await fetch(`${base}/tasks`, { method: 'POST', headers: hdrs });
    expect((await json(await fetch(`${base}/notifications/actions`, { headers: hdrs }))).version).toBe(2);
    expect(boardCalls).toBe(2);
    expect((await json(await fetch(`${base}/plugin-host/demo/bridge`, { headers: hdrs }))).version).toBe(2);
    expect(handlerCalls).toBe(3);
    expect((await json(await fetch(`${base}/telemetry/stats`, { headers: hdrs }))).version).toBe(2);
    expect(telemetryCalls).toBe(3);
  });
});
