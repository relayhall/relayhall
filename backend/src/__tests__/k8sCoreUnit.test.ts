import { EventEmitter } from 'events';
import http from 'http';
import { WebSocket } from 'ws';

const mockPoolQuery = jest.fn();
const mockPoolConnect = jest.fn();
const mockPoolEnd = jest.fn();

jest.mock('../db/connection', () => ({
  BOOT_CHECK_MODE: false,
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
    connect: (...args: unknown[]) => mockPoolConnect(...args),
    end: (...args: unknown[]) => mockPoolEnd(...args),
  },
}));

const mockSessionResolve = jest.fn();
const mockGetPrincipalByIdStrict = jest.fn();
const mockVerifyActiveDashboardToken = jest.fn();

jest.mock('../services/LoginSessionService', () => ({
  SESSION_COOKIE_NAME: 'relayhall_session',
  loginSessionService: {
    resolve: (...args: unknown[]) => mockSessionResolve(...args),
  },
}));

jest.mock('../services/PrincipalService', () => ({
  principalService: {
    getPrincipalById: (...args: unknown[]) => mockGetPrincipalByIdStrict(...args),
    getPrincipalByIdStrict: (...args: unknown[]) => mockGetPrincipalByIdStrict(...args),
  },
}));

jest.mock('../utils/dashboardToken', () => ({
  verifyActiveDashboardToken: (...args: unknown[]) => mockVerifyActiveDashboardToken(...args),
}));

import {
  DEFAULT_LIVENESS_INTERVAL_MS,
  MAX_REALTIME_ENVELOPE_BYTES,
  MemoryRealtimeTransport,
  PgListenNotifyTransport,
  REALTIME_CHANNEL,
  RealtimeEnvelopeError,
  chunkPrincipalsForEnvelope,
  chunkTaskIdsForEnvelope,
  createRealtimeTransportFromEnv,
  parseRealtimeEnvelope,
  resolveDirectPgConfig,
  resolveRealtimeTransportMode,
  serializeAndValidateEnvelope,
  type PgListenClientLike,
} from '../services/realtimeTransport';
import { WebSocketService, wireTaskWebSocketEvents } from '../services/websocket';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { API_RATE_LIMIT_EXEMPT } from '../middleware/apiRateLimit';
import {
  STRICT_SCHEMA_CACHE_TTL_MS,
  createReadinessHandler,
  isServerDraining,
  livezHandler,
  resetReadinessStateForTest,
  setServerDraining,
} from '../routes/health';
import {
  MIGRATIONS_ADVISORY_LOCK_KEY,
  runMigrations,
  runMigrationsOnStartup,
  withPgAdvisoryLock,
} from '../db/migrate';
import fs from 'fs';
import path from 'path';
import { TaskOrchestrationService } from '../services/TaskOrchestrationService';

class MockPgListenClient extends EventEmitter implements PgListenClientLike {
  public queries: Array<{ text: string; params?: unknown[] }> = [];
  public connected = false;
  public ended = false;
  public connectImpl: () => Promise<void> = async () => {
    this.connected = true;
  };
  public queryImpl: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> = async () => ({
    rows: [],
  });

  async connect(): Promise<void> {
    await this.connectImpl();
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: any[] }> {
    this.queries.push({ text, params });
    return this.queryImpl(text, params);
  }

  async end(): Promise<void> {
    this.ended = true;
    this.connected = false;
  }
}

/** Connect a WebSocket test client with an event-driven waiter for non-`connected` frames. */
async function connectTestWsClient(
  port: number,
  opened: WebSocket[],
  headers: Record<string, string>,
  query = '',
) {
  const sock = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
  opened.push(sock);
  const frames: any[] = [];
  const waiters: Array<() => void> = [];
  sock.on('message', (raw) => {
    frames.push(JSON.parse(raw.toString()));
    while (waiters.length > 0) waiters.shift()!();
  });
  await new Promise<void>((resolve, reject) => {
    sock.once('open', () => resolve());
    sock.once('error', reject);
  });
  const waitFor = async (predicate: () => boolean, timeoutMs: number, label: string) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for ${label}`);
      await new Promise<void>((resolve) => {
        const onMessage = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onMessage);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve();
        }, remaining);
        waiters.push(onMessage);
      });
    }
  };
  await waitFor(() => frames.length > 0, 2_000, 'initial connected frame');
  const nonConnectedFrames = () => frames.filter((f) => f.type !== 'connected');
  return {
    sock,
    frames: nonConnectedFrames,
    waitForFrames: (count: number, timeoutMs = 5_000) =>
      waitFor(() => nonConnectedFrames().length >= count, timeoutMs, `${count} event frame(s)`),
  };
}

describe('RealtimeTransport mode, config, and compact envelope bounds', () => {
  it('selects memory by default and validates postgres vs invalid modes', () => {
    expect(resolveRealtimeTransportMode({})).toBe('memory');
    expect(resolveRealtimeTransportMode({ RELAYHALL_REALTIME_TRANSPORT: '' })).toBe('memory');
    expect(resolveRealtimeTransportMode({ RELAYHALL_REALTIME_TRANSPORT: 'memory' })).toBe('memory');
    expect(resolveRealtimeTransportMode({ RELAYHALL_REALTIME_TRANSPORT: 'postgres' })).toBe('postgres');
    expect(() => resolveRealtimeTransportMode({ RELAYHALL_REALTIME_TRANSPORT: 'redis' })).toThrow(
      /Invalid RELAYHALL_REALTIME_TRANSPORT/,
    );

    const mem = createRealtimeTransportFromEnv({});
    expect(mem.mode).toBe('memory');
    expect(mem.isDistributed).toBe(false);

    const pg = createRealtimeTransportFromEnv({ RELAYHALL_REALTIME_TRANSPORT: 'postgres' });
    expect(pg.mode).toBe('postgres');
    expect(pg.isDistributed).toBe(true);
  });

  it('prefers DB_DIRECT_HOST/DB_DIRECT_PORT and falls back to DB_HOST/DB_PORT', () => {
    expect(
      resolveDirectPgConfig({
        DB_HOST: 'pgbouncer.internal',
        DB_PORT: '6432',
        DB_DIRECT_HOST: 'pg-primary.internal',
        DB_DIRECT_PORT: '5433',
        DB_NAME: 'relayhall',
        DB_USER: 'rh',
        DB_PASSWORD: 'pw',
      }),
    ).toEqual({
      host: 'pg-primary.internal',
      port: 5433,
      database: 'relayhall',
      user: 'rh',
      password: 'pw',
    });

    expect(
      resolveDirectPgConfig({
        DB_HOST: 'pg-host.internal',
        DB_PORT: '5432',
        DB_NAME: 'relayhall',
        DB_USER: 'rh',
        DB_PASSWORD: 'pw',
      }),
    ).toMatchObject({
      host: 'pg-host.internal',
      port: 5432,
    });

    expect(() => resolveDirectPgConfig({ DB_DIRECT_PORT: 'not-a-port' })).toThrow(/Invalid direct PostgreSQL port/);
  });

  it('rejects oversized (>1024 B) and full-task envelopes before pg_notify', async () => {
    const oversizedIds = Array.from({ length: 30 }, (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(() =>
      serializeAndValidateEnvelope({
        v: 1,
        pod: 'pod-a',
        kind: 'task.updated',
        taskIds: oversizedIds,
      }),
    ).toThrow(RealtimeEnvelopeError);

    expect(() =>
      serializeAndValidateEnvelope({
        v: 1,
        pod: 'pod-a',
        kind: 'tasks.updated',
        tasks: [{ id: '1', title: 'secret' }],
      } as any),
    ).toThrow(/never carry full task objects/);

    expect(() =>
      serializeAndValidateEnvelope({
        v: 1,
        pod: 'pod-a',
        kind: 'task.created',
        task: { id: '1', title: 'secret' },
      } as any),
    ).toThrow(/never carry full task objects/);

    expect(parseRealtimeEnvelope('not-json')).toBeNull();
    expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p', kind: 'tasks.updated', tasks: [] }))).toBeNull();

    const publisher = { query: jest.fn<Promise<{ rows: any[] }>, [string, any[]?]>(async () => ({ rows: [] })) };
    const transport = new PgListenNotifyTransport({ publisher });
    await expect(
      transport.publish(REALTIME_CHANNEL, {
        v: 1,
        pod: transport.podId,
        kind: 'task.updated',
        taskIds: oversizedIds,
      }),
    ).rejects.toThrow(RealtimeEnvelopeError);
    expect(publisher.query).not.toHaveBeenCalled();

    const chunkedTasks = chunkTaskIdsForEnvelope('pod-a', 'task.updated', oversizedIds);
    expect(chunkedTasks.length).toBeGreaterThan(1);
    for (const chunk of chunkedTasks) {
      expect(Buffer.byteLength(serializeAndValidateEnvelope(chunk), 'utf8')).toBeLessThanOrEqual(
        MAX_REALTIME_ENVELOPE_BYTES,
      );
    }

    const chunkedPrincipals = chunkPrincipalsForEnvelope('pod-a', 'project.authority_changed', oversizedIds);
    expect(chunkedPrincipals.length).toBeGreaterThan(1);
    for (const chunk of chunkedPrincipals) {
      expect(Buffer.byteLength(serializeAndValidateEnvelope(chunk), 'utf8')).toBeLessThanOrEqual(
        MAX_REALTIME_ENVELOPE_BYTES,
      );
    }
  });

  it('MemoryRealtimeTransport validates and delivers compact envelopes in-memory', async () => {
    const transport = new MemoryRealtimeTransport('pod-mem');
    const seen: any[] = [];
    const unsub = transport.subscribe(REALTIME_CHANNEL, (env) => {
      seen.push(env);
    });
    await transport.start();
    await transport.publish(REALTIME_CHANNEL, {
      v: 1,
      pod: 'pod-mem',
      kind: 'task.created',
      taskIds: ['30000000-0000-4000-8000-000000000001'],
    });
    expect(seen).toEqual([
      {
        v: 1,
        pod: 'pod-mem',
        kind: 'task.created',
        taskIds: ['30000000-0000-4000-8000-000000000001'],
      },
    ]);
    unsub();
    await transport.stop();
  });
});

describe('PgListenNotifyTransport liveness, reconnect, and R2-N4 batching', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('listens on relayhall_realtime, runs 15s SELECT 1 liveness, and auto-reconnects emitting reconnect callbacks', async () => {
    expect(DEFAULT_LIVENESS_INTERVAL_MS).toBe(15_000);
    const clients: MockPgListenClient[] = [];
    const publisher = { query: jest.fn<Promise<{ rows: any[] }>, [string, any[]?]>(async () => ({ rows: [] })) };
    const transport = new PgListenNotifyTransport({
      publisher,
      directConfig: { host: 'direct-pg.internal', port: 5439, database: 'db', user: 'u', password: 'p' },
      clientFactory: () => {
        const c = new MockPgListenClient();
        clients.push(c);
        return c;
      },
      livenessIntervalMs: 15_000,
      livenessTimeoutMs: 5_000,
      reconnectDelayMs: 500,
    });

    const received: any[] = [];
    const reconnects = jest.fn();
    transport.subscribe(REALTIME_CHANNEL, (env) => {
      received.push(env);
    });
    transport.onReconnect(reconnects);

    await transport.start();
    expect(clients).toHaveLength(1);
    expect(clients[0].queries.map((q) => q.text)).toContain('LISTEN relayhall_realtime');
    expect(reconnects).not.toHaveBeenCalled();

    // Publish invokes pg_notify with validated JSON <= 1,024 B
    await transport.publish(REALTIME_CHANNEL, {
      v: 1,
      pod: transport.podId,
      kind: 'tasks.updated',
      principals: null,
    });
    expect(publisher.query).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', [
      REALTIME_CHANNEL,
      expect.any(String),
    ]);
    expect(Buffer.byteLength(String(publisher.query.mock.calls[0][1]![1]), 'utf8')).toBeLessThanOrEqual(1024);

    // Incoming notification delivers envelope
    clients[0].emit('notification', {
      channel: REALTIME_CHANNEL,
      payload: JSON.stringify({
        v: 1,
        pod: 'remote-pod',
        kind: 'task.created',
        taskIds: ['30000000-0000-4000-8000-000000000009'],
      }),
    });
    expect(received).toHaveLength(1);

    // 15s healthy SELECT 1 ping keeps same client
    await jest.advanceTimersByTimeAsync(15_000);
    expect(clients[0].queries.some((q) => q.text === 'SELECT 1')).toBe(true);
    expect(clients).toHaveLength(1);
    expect(reconnects).not.toHaveBeenCalled();

    // Next 15s SELECT 1 fails -> drops client, auto-reconnects after 500ms, re-LISTENS & notifies reconnect
    clients[0].queryImpl = async (text) => {
      if (text === 'SELECT 1') throw new Error('connection terminated');
      return { rows: [] };
    };
    await jest.advanceTimersByTimeAsync(15_000);
    expect(clients[0].ended).toBe(true);

    await jest.advanceTimersByTimeAsync(500);
    expect(clients).toHaveLength(2);
    expect(clients[1].queries.map((q) => q.text)).toContain('LISTEN relayhall_realtime');
    expect(reconnects).toHaveBeenCalledTimes(1);

    await transport.stop();
  });

  it('batches authorizedIds once per distinct connected principal per envelope and delivers reconnect invalidation only to authenticated sockets', async () => {
    jest.useRealTimers();
    process.env.RELAYHALL_SESSIONS = 'on';

    const aliceId = '10000000-0000-4000-8000-000000000011';
    const bobId = '10000000-0000-4000-8000-000000000012';
    const task1 = '30000000-0000-4000-8000-000000000021';
    const task2 = '30000000-0000-4000-8000-000000000022';
    const task3 = '30000000-0000-4000-8000-000000000023';

    mockSessionResolve.mockImplementation(async (token: string) => {
      if (token === 'sess-alice') return { id: 's1', principalId: aliceId, roleSnapshot: null };
      if (token === 'sess-bob') return { id: 's2', principalId: bobId, roleSnapshot: null };
      return undefined;
    });
    mockGetPrincipalByIdStrict.mockImplementation(async (id: string) => {
      if (id === aliceId) return { id: aliceId, handle: 'alice', status: 'active', kind: 'human', role: 'user', parentPrincipalId: null, legacyIdentity: false };
      if (id === bobId) return { id: bobId, handle: 'bob', status: 'active', kind: 'human', role: 'user', parentPrincipalId: null, legacyIdentity: false };
      return undefined;
    });
    mockVerifyActiveDashboardToken.mockImplementation(async (token: string) => {
      if (token === 'legacy-null') return { userId: 'legacy_operator' };
      throw new Error('invalid token');
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const wsService = new WebSocketService(server, '/ws');
    const tasks = new Map<string, any>([
      [task1, { id: task1, title: 'Primary', status: 'todo', dependsOn: [task3] }],
      [task2, { id: task2, title: 'Dependent', status: 'todo', dependsOn: [task1] }],
      [task3, { id: task3, title: 'Blocker', status: 'in-progress', dependsOn: [] }],
    ]);

    const taskManager = new EventEmitter() as any;
    taskManager.getTask = jest.fn(async (id: string) => tasks.get(id) ?? null);
    taskManager.isTaskBlocked = jest.fn(async () => false);
    taskManager.getBlockingTasks = jest.fn(async () => []);
    taskManager.getDependentTasks = jest.fn(async (id: string) => (id === task1 ? [tasks.get(task2)] : []));
    taskManager.setPreDeleteReadersResolver = jest.fn();

    const clients: MockPgListenClient[] = [];
    const transport = new PgListenNotifyTransport({
      publisher: {
        query: jest.fn(async (_sql, params: any[]) => {
          clients[clients.length - 1]?.emit('notification', {
            channel: REALTIME_CHANNEL,
            payload: params[1],
          });
          return { rows: [] };
        }),
      },
      clientFactory: () => {
        const c = new MockPgListenClient();
        clients.push(c);
        return c;
      },
      livenessIntervalMs: 60_000,
      reconnectDelayMs: 20,
    });

    const authorizedIdsSpy = jest.fn(async (actor: any, _type: 'task', ids: string[]) => {
      if (actor.principalId === aliceId) return new Set(ids);
      return new Set<string>();
    });

    const wiring = wireTaskWebSocketEvents({
      wsService,
      taskManager,
      realtimeTransport: transport,
      authorizedIds: authorizedIdsSpy,
    });

    const opened: WebSocket[] = [];
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;

      const openSocket = (headers: Record<string, string>, query = '') =>
        connectTestWsClient(port, opened, headers, query);

      const aliceSock = await openSocket({ Cookie: 'relayhall_session=sess-alice' });
      const bobSock = await openSocket({ Cookie: 'relayhall_session=sess-bob' });
      const nullSock = await openSocket({}, '?token=legacy-null');
      await transport.start();
      taskManager.emit('task.updated', tasks.get(task1));
      await wiring.flush();
      await aliceSock.waitForFrames(3);
      await new Promise((r) => setImmediate(r));

      // R2-N4: 3 tasks in envelope x 2 connected principals -> ONLY 2 authorizedIds calls (1 per principal),
      // and getTask called 3 times (once per taskId), NOT 3*2=6 times.
      expect(authorizedIdsSpy).toHaveBeenCalledTimes(2);
      expect(taskManager.getTask).toHaveBeenCalledTimes(3);
      expect(aliceSock.frames().map((f) => f.task.id)).toEqual([task1, task2, task3]);
      expect(bobSock.frames()).toEqual([]);
      expect(nullSock.frames()).toEqual([]);

      // Simulate PG connection drop -> auto-reconnect emits payload-free tasks.updated + project.authority_changed
      clients[0].emit('end');
      await Promise.all([
        aliceSock.waitForFrames(5),
        bobSock.waitForFrames(2),
      ]);
      await wiring.flush();
      await new Promise((r) => setImmediate(r));

      const alicePostReconnect = aliceSock.frames().slice(3);
      const bobPostReconnect = bobSock.frames();
      expect(alicePostReconnect).toEqual([
        { type: 'tasks.updated' },
        { type: 'project.authority_changed' },
      ]);
      expect(bobPostReconnect).toEqual([
        { type: 'tasks.updated' },
        { type: 'project.authority_changed' },
      ]);
      expect(nullSock.frames()).toEqual([]);
    } finally {
      for (const sock of opened) {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close();
        }
      }
      const closeDeadline = Date.now() + 2_000;
      while (wsService.getClientCount() > 0 && Date.now() < closeDeadline) {
        await new Promise((r) => setImmediate(r));
      }
      wiring.detach();
      await transport.stop();
      wsService.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      delete process.env.RELAYHALL_SESSIONS;
    }
  });
});

describe('K8s health probes (/livez and /readiness)', () => {
  function mockRes() {
    const res: any = {
      statusCode: 200,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
        return this;
      },
    };
    return res;
  }

  beforeEach(() => {
    resetReadinessStateForTest();
    mockPoolQuery.mockReset();
  });

  it('GET /livez answers 200 { alive: true } synchronously with zero DB queries and is rate-limit exempt', () => {
    expect(API_RATE_LIMIT_EXEMPT.has('/livez')).toBe(true);
    const res = mockRes();
    livezHandler({} as any, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ alive: true });
    expect(mockPoolQuery).not.toHaveBeenCalled();
  });

  it('GET /readiness returns 503 immediately on SIGTERM drain without querying DB', async () => {
    const queryDb = jest.fn(async () => ({ rows: [{ '?column?': 1 }] }));
    const handler = createReadinessHandler({ queryDb, isStrictSchemaEnabled: () => false });

    const okRes = mockRes();
    await handler({} as any, okRes);
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toEqual({ status: 'ready', ready: true });
    expect(queryDb).toHaveBeenCalledTimes(1);

    setServerDraining(true);
    expect(isServerDraining()).toBe(true);
    const drainRes = mockRes();
    await handler({} as any, drainRes);
    expect(drainRes.statusCode).toBe(503);
    expect(drainRes.body).toMatchObject({ status: 'not-ready', ready: false, reason: 'draining' });
    expect(queryDb).toHaveBeenCalledTimes(1);
  });

  it('GET /readiness enforces RELAYHALL_STRICT_SCHEMA_READINESS=true with 5s cache', async () => {
    expect(STRICT_SCHEMA_CACHE_TTL_MS).toBe(5_000);
    let clock = 10_000;
    const checkSchema = jest
      .fn<Promise<string[]>, []>()
      .mockResolvedValueOnce(['migration file never applied/stamped: 192_test.sql'])
      .mockResolvedValueOnce([]);
    const handler = createReadinessHandler({
      queryDb: async () => ({ rows: [{ '?column?': 1 }] }),
      checkSchema,
      isStrictSchemaEnabled: () => true,
      now: () => clock,
    });

    // First call checks schema -> returns 503 and caches for 5s
    const r1 = mockRes();
    await handler({} as any, r1);
    expect(r1.statusCode).toBe(503);
    expect(r1.body).toMatchObject({ ready: false, reason: 'schema-drift' });
    expect(checkSchema).toHaveBeenCalledTimes(1);

    // Within 5s TTL: cached result reused
    clock += 4_999;
    const r2 = mockRes();
    await handler({} as any, r2);
    expect(r2.statusCode).toBe(503);
    expect(checkSchema).toHaveBeenCalledTimes(1);

    // Past 5s TTL: re-checks and returns 200 when schema is clean
    clock += 1;
    const r3 = mockRes();
    await handler({} as any, r3);
    expect(r3.statusCode).toBe(200);
    expect(r3.body).toEqual({ status: 'ready', ready: true });
    expect(checkSchema).toHaveBeenCalledTimes(2);
  });
});

describe('migrate.ts session advisory lock, RELAYHALL_MIGRATE_ON_BOOT=false, and withPgAdvisoryLock', () => {
  afterEach(() => {
    delete process.env.RELAYHALL_MIGRATE_ON_BOOT;
    delete process.env.AUTO_MIGRATE;
  });

  it('wraps runMigrations() in session pg_advisory_lock and always releases pg_advisory_unlock in finally', async () => {
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const release = jest.fn();
    const lockClient: any = {
      query: jest.fn(async (text: string, params?: unknown[]) => {
        queries.push({ text, params });
        if (text.includes('SELECT name FROM schema_migrations')) {
          throw new Error('simulated failure after acquiring lock');
        }
        return { rows: [] };
      }),
      release,
    };
    const fakePool: any = {
      connect: jest.fn(async () => lockClient),
      query: jest.fn(),
      end: jest.fn(),
    };

    await expect(runMigrations(false, fakePool)).rejects.toThrow('simulated failure after acquiring lock');

    const lockCall = queries.find((q) => q.text.includes('pg_advisory_lock'));
    const unlockCall = queries.find((q) => q.text.includes('pg_advisory_unlock'));
    expect(lockCall?.params).toEqual([MIGRATIONS_ADVISORY_LOCK_KEY]);
    expect(unlockCall?.params).toEqual([MIGRATIONS_ADVISORY_LOCK_KEY]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('skips runMigrationsOnStartup() when RELAYHALL_MIGRATE_ON_BOOT=false even if AUTO_MIGRATE=true', async () => {
    process.env.AUTO_MIGRATE = 'true';
    process.env.RELAYHALL_MIGRATE_ON_BOOT = 'false';
    mockPoolConnect.mockClear();

    await runMigrationsOnStartup();
    expect(mockPoolConnect).not.toHaveBeenCalled();
  });

  it('withPgAdvisoryLock runs fn only when pg_try_advisory_xact_lock succeeds and rolls back otherwise', async () => {
    const queries: string[] = [];
    const release = jest.fn();
    let acquireNext = true;
    const fakePool: any = {
      connect: jest.fn(async () => ({
        query: jest.fn(async (text: string) => {
          queries.push(text);
          if (text.includes('pg_try_advisory_xact_lock')) {
            return { rows: [{ acquired: acquireNext }] };
          }
          return { rows: [] };
        }),
        release,
      })),
    };

    const fn = jest.fn(async () => 42);
    const first = await withPgAdvisoryLock('relayhall.sweeper.autoArchive', fn, fakePool);
    expect(first).toEqual({ acquired: true, result: 42 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(queries).toContain('COMMIT');

    acquireNext = false;
    const second = await withPgAdvisoryLock('relayhall.sweeper.autoArchive', fn, fakePool);
    expect(second).toEqual({ acquired: false });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(queries).toContain('ROLLBACK');
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('E925 rework regressions: authority scope gates, envelope validation, timeouts, and sweeper locks', () => {
  afterEach(() => {
    delete process.env.RELAYHALL_SESSIONS;
  });

  it('gates project.authority_changed and tasks.updated on checkRoute + per-socket sessionRole/liveSockets on reconnect and targeted invalidation', async () => {
    jest.useRealTimers();
    process.env.RELAYHALL_SESSIONS = 'on';

    const aliceId = '10000000-0000-4000-8000-000000000101';
    const eveId = '10000000-0000-4000-8000-000000000102';

    mockSessionResolve.mockImplementation(async (token: string) => {
      if (token === 'sess-alice-valid') return { id: 'sa1', principalId: aliceId, roleSnapshot: null };
      if (token === 'sess-alice-narrowed') return { id: 'sa2', principalId: aliceId, roleSnapshot: 'unrecognized-session-role' };
      if (token === 'sess-alice-stale') return { id: 'sa3', principalId: aliceId, roleSnapshot: null };
      if (token === 'sess-eve-unscoped') return { id: 'se1', principalId: eveId, roleSnapshot: null };
      return undefined;
    });
    mockGetPrincipalByIdStrict.mockImplementation(async (id: string) => {
      if (id === aliceId) return { id: aliceId, handle: 'alice', status: 'active', kind: 'human', role: 'user', parentPrincipalId: null, legacyIdentity: false };
      if (id === eveId) return { id: eveId, handle: 'eve', status: 'active', kind: 'human', role: 'custom-unscoped', parentPrincipalId: null, legacyIdentity: false };
      return undefined;
    });
    mockVerifyActiveDashboardToken.mockImplementation(async (token: string) => {
      if (token === 'legacy-null') return { userId: 'legacy_operator' };
      throw new Error('invalid token');
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const wsService = new WebSocketService(server, '/ws');
    const taskManager = new EventEmitter() as any;
    taskManager.getTask = jest.fn(async () => null);
    taskManager.isTaskBlocked = jest.fn(async () => false);
    taskManager.getBlockingTasks = jest.fn(async () => []);
    taskManager.getDependentTasks = jest.fn(async () => []);
    taskManager.setPreDeleteReadersResolver = jest.fn();

    const clients: MockPgListenClient[] = [];
    const transport = new PgListenNotifyTransport({
      publisher: {
        query: jest.fn(async (_sql, params: any[]) => {
          clients[clients.length - 1]?.emit('notification', {
            channel: REALTIME_CHANNEL,
            payload: params[1],
          });
          return { rows: [] };
        }),
      },
      clientFactory: () => {
        const c = new MockPgListenClient();
        clients.push(c);
        return c;
      },
      livenessIntervalMs: 60_000,
      reconnectDelayMs: 20,
    });

    const wiring = wireTaskWebSocketEvents({
      wsService,
      taskManager,
      realtimeTransport: transport,
    });

    const opened: WebSocket[] = [];
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;

      const openSocket = (headers: Record<string, string>, query = '') =>
        connectTestWsClient(port, opened, headers, query);

      const aliceValid = await openSocket({ Cookie: 'relayhall_session=sess-alice-valid' });
      const aliceNarrowed = await openSocket({ Cookie: 'relayhall_session=sess-alice-narrowed' });
      const aliceTransientSkipped = await openSocket({ Cookie: 'relayhall_session=sess-alice-stale' });
      const eveUnscoped = await openSocket({ Cookie: 'relayhall_session=sess-eve-unscoped' });
      const nullSock = await openSocket({}, '?token=legacy-null');

      const baseResolve = mockSessionResolve.getMockImplementation()!;
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      mockSessionResolve.mockImplementation(async (token: string) => {
        if (token === 'sess-alice-stale') throw new Error('transient DB timeout');
        return baseResolve(token);
      });

      try {
        await transport.start();
        clients[0].emit('end');
        await aliceValid.waitForFrames(2);
        await wiring.flush();

        wiring.publishProjectAuthorityChanged([aliceId, eveId]);
        await aliceValid.waitForFrames(3);
        await wiring.flush();
        await new Promise((r) => setImmediate(r));
      } finally {
        errSpy.mockRestore();
      }

      expect(aliceValid.frames()).toEqual([
        { type: 'tasks.updated' },
        { type: 'project.authority_changed' },
        { type: 'project.authority_changed' },
      ]);
      expect(aliceNarrowed.frames()).toEqual([]);
      expect(aliceTransientSkipped.frames()).toEqual([]);
      expect(eveUnscoped.frames()).toEqual([]);
      expect(nullSock.frames()).toEqual([]);
    } finally {
      for (const sock of opened) {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close();
        }
      }
      const closeDeadline = Date.now() + 2_000;
      while (wsService.getClientCount() > 0 && Date.now() < closeDeadline) {
        await new Promise((r) => setImmediate(r));
      }
      wiring.detach();
      await transport.stop();
      wsService.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Minimal sink without liveSocketsForPrincipal must also enforce GET /projects checkRoute
    const fallbackDelivered: Array<{ principalId: string; data: unknown }> = [];
    const fallbackTransport = new MemoryRealtimeTransport();
    const fallbackWiring = wireTaskWebSocketEvents({
      wsService: {
        connectedPrincipalIds: () => ['p-user', 'p-unscoped'],
        sendToPrincipal: (principalId: string, data: unknown) => {
          fallbackDelivered.push({ principalId, data });
        },
      },
      taskManager: new EventEmitter() as any,
      realtimeTransport: fallbackTransport,
      resolveActor: async (id) => ({
        principalId: id,
        handle: id,
        role: id === 'p-user' ? 'user' : 'custom-unscoped',
        scopes: id === 'p-user' ? ['projects:read', 'tasks:read'] : [],
        authenticated: true,
        delegation: null,
      }),
    });
    fallbackWiring.publishProjectAuthorityChanged(['p-user', 'p-unscoped']);
    await fallbackWiring.flush();
    fallbackWiring.detach();
    expect(fallbackDelivered).toEqual([
      { principalId: 'p-user', data: { type: 'project.authority_changed' } },
    ]);
  });

  it('rejects malformed taskId/taskIds/principals and >1024 B incoming NOTIFY payloads in parseRealtimeEnvelope, while allowing id-less >100-principal task.deleted', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(parseRealtimeEnvelope('x'.repeat(MAX_REALTIME_ENVELOPE_BYTES + 1))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted' }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', taskId: 't1', principals: null }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'tasks.updated', taskIds: 'bad' }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'tasks.updated', taskIds: [] }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.archived', taskId: 't1', principals: [123] }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', principals: null }))).toEqual({
        v: 1,
        pod: 'p1',
        kind: 'task.deleted',
        principals: null,
      });
      // E988: the over-budget delete envelope may name the Task's Project, and only that shape may.
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', principals: null, projectId: 'proj-1' }))).toEqual({
        v: 1,
        pod: 'p1',
        kind: 'task.deleted',
        principals: null,
        projectId: 'proj-1',
      });
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', principals: null, projectId: '' }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', principals: null, projectId: 7 }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', taskId: 't1', principals: ['a'], projectId: 'proj-1' }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'task.deleted', taskId: 't1', projectId: 'proj-1' }))).toBeNull();
      expect(parseRealtimeEnvelope(JSON.stringify({ v: 1, pod: 'p1', kind: 'tasks.updated', principals: null }))).toEqual({
        v: 1,
        pod: 'p1',
        kind: 'tasks.updated',
        principals: null,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Owner ruling E988 (W135 = B, card e2362ec9): above 100 pre-delete readers the
  // id-less refetch frame goes, in multi-replica mode, only to sockets whose
  // principal can read the deleted Task's Project. The single-replica memory path
  // is unchanged. `runOverBudgetDelete` drives one over-budget delete through the
  // real WebSocketService and either transport and reports every frame and
  // published envelope.
  const OVER_BUDGET_ALICE = '10000000-0000-4000-8000-000000000201';
  const OVER_BUDGET_EVE = '10000000-0000-4000-8000-000000000202';
  const OVER_BUDGET_FRANK = '10000000-0000-4000-8000-000000000203';
  const OVER_BUDGET_PROJECT = '20000000-0000-4000-8000-000000000201';
  const OVER_BUDGET_TASK = '30000000-0000-4000-8000-000000000999';

  async function runOverBudgetDelete(
    transportKind: 'postgres' | 'memory',
    act: (taskManager: EventEmitter, transport: PgListenNotifyTransport | MemoryRealtimeTransport) => Promise<void> | void,
  ): Promise<{
    published: any[];
    notifiedRaw: string[];
    alice: any[];
    eve: any[];
    frank: any[];
    nullSocket: any[];
    projectChecks: Array<{ principalId: string | null; ids: string[] }>;
  }> {
    jest.useRealTimers();
    process.env.RELAYHALL_SESSIONS = 'on';

    mockSessionResolve.mockImplementation(async (token: string) => {
      if (token === 'sess-alice') return { id: 'sd1', principalId: OVER_BUDGET_ALICE, roleSnapshot: null };
      if (token === 'sess-eve') return { id: 'sd2', principalId: OVER_BUDGET_EVE, roleSnapshot: null };
      if (token === 'sess-frank') return { id: 'sd3', principalId: OVER_BUDGET_FRANK, roleSnapshot: null };
      return undefined;
    });
    mockGetPrincipalByIdStrict.mockImplementation(async (id: string) => {
      if (id === OVER_BUDGET_ALICE) return { id, handle: 'alice', status: 'active', kind: 'human', role: 'user', parentPrincipalId: null, legacyIdentity: false };
      if (id === OVER_BUDGET_EVE) return { id, handle: 'eve', status: 'active', kind: 'human', role: 'custom-unscoped', parentPrincipalId: null, legacyIdentity: false };
      if (id === OVER_BUDGET_FRANK) return { id, handle: 'frank', status: 'active', kind: 'human', role: 'user', parentPrincipalId: null, legacyIdentity: false };
      return undefined;
    });
    mockVerifyActiveDashboardToken.mockImplementation(async (token: string) => {
      if (token === 'legacy-null') return { userId: 'legacy_operator' };
      throw new Error('invalid token');
    });

    // Alice reads the Project; Frank holds tasks:read but cannot read it.
    const projectChecks: Array<{ principalId: string | null; ids: string[] }> = [];
    const authorizedIdsSpy = jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(
      async (actor: any, type: any, ids: string[]) => {
        if (type !== 'project') throw new Error(`unexpected authorizedIds type ${String(type)}`);
        projectChecks.push({ principalId: actor?.principalId ?? null, ids: [...ids] });
        return new Set(actor?.principalId === OVER_BUDGET_ALICE ? ids : []);
      },
    );

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const wsService = new WebSocketService(server, '/ws');
    const taskManager = new EventEmitter() as any;
    taskManager.getTask = jest.fn(async () => null);
    taskManager.isTaskBlocked = jest.fn(async () => false);
    taskManager.getBlockingTasks = jest.fn(async () => []);
    taskManager.getDependentTasks = jest.fn(async () => []);
    taskManager.setPreDeleteReadersResolver = jest.fn();

    const clients: MockPgListenClient[] = [];
    const notifiedRaw: string[] = [];
    const published: any[] = [];
    let transport: PgListenNotifyTransport | MemoryRealtimeTransport;
    if (transportKind === 'postgres') {
      transport = new PgListenNotifyTransport({
        publisher: {
          query: jest.fn(async (_sql, params: any[]) => {
            notifiedRaw.push(String(params[1]));
            published.push(JSON.parse(String(params[1])));
            clients[clients.length - 1]?.emit('notification', {
              channel: REALTIME_CHANNEL,
              payload: params[1],
            });
            return { rows: [] };
          }),
        },
        clientFactory: () => {
          const c = new MockPgListenClient();
          clients.push(c);
          return c;
        },
        livenessIntervalMs: 60_000,
        reconnectDelayMs: 20,
      });
    } else {
      const memory = new MemoryRealtimeTransport('pod-mem-over-budget');
      const realPublish = memory.publish.bind(memory);
      (memory as any).publish = async (channel: string, envelope: any) => {
        const raw = serializeAndValidateEnvelope(envelope);
        notifiedRaw.push(raw);
        published.push(JSON.parse(raw));
        return realPublish(channel, envelope);
      };
      transport = memory;
    }

    const wiring = wireTaskWebSocketEvents({
      wsService,
      taskManager,
      realtimeTransport: transport,
    });

    const opened: WebSocket[] = [];
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const openSocket = async (headers: Record<string, string>, query = '') => {
        const sock = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
        opened.push(sock);
        const frames: any[] = [];
        sock.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
        await new Promise<void>((resolve, reject) => {
          sock.once('open', () => resolve());
          sock.once('error', reject);
        });
        const deadline = Date.now() + 2_000;
        while (frames.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }
        return { sock, frames: () => frames.filter((f) => f.type !== 'connected') };
      };

      const aliceConn = await openSocket({ Cookie: 'relayhall_session=sess-alice' });
      const eveConn = await openSocket({ Cookie: 'relayhall_session=sess-eve' });
      const frankConn = await openSocket({ Cookie: 'relayhall_session=sess-frank' });
      const nullConn = await openSocket({}, '?token=legacy-null');

      await transport.start();
      await act(taskManager, transport);
      await new Promise((r) => setTimeout(r, 30));
      await wiring.flush();

      return {
        published,
        notifiedRaw,
        alice: aliceConn.frames(),
        eve: eveConn.frames(),
        frank: frankConn.frames(),
        nullSocket: nullConn.frames(),
        projectChecks,
      };
    } finally {
      for (const sock of opened) {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close();
        }
      }
      const closeDeadline = Date.now() + 2_000;
      while (wsService.getClientCount() > 0 && Date.now() < closeDeadline) {
        await new Promise((r) => setImmediate(r));
      }
      wiring.detach();
      await transport.stop();
      wsService.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      authorizedIdsSpy.mockRestore();
    }
  }

  const overBudgetPrincipals = (): string[] => [
    OVER_BUDGET_ALICE,
    ...Array.from({ length: 100 }, (_, i) => `10000000-0000-4000-8000-${String(i + 300).padStart(12, '0')}`),
  ];

  it('multi-replica: publishes id-less { kind: task.deleted, principals: null, projectId } past 100 readers and delivers id-less { type: task.deleted } only to Project readers (E988, W135 = B)', async () => {
    const manyPrincipals = overBudgetPrincipals();
    expect(manyPrincipals.length).toBe(101);

    const out = await runOverBudgetDelete('postgres', (taskManager) => {
      taskManager.emit('task.deleted', {
        id: OVER_BUDGET_TASK,
        authorizedPrincipalIds: manyPrincipals,
        projectId: OVER_BUDGET_PROJECT,
      });
    });

    expect(out.notifiedRaw).toHaveLength(1);
    const envelopeRaw = out.notifiedRaw[0];
    expect(Buffer.byteLength(envelopeRaw, 'utf8')).toBeLessThanOrEqual(MAX_REALTIME_ENVELOPE_BYTES);
    expect(parseRealtimeEnvelope(envelopeRaw)).toEqual({
      v: 1,
      pod: expect.any(String),
      kind: 'task.deleted',
      principals: null,
      projectId: OVER_BUDGET_PROJECT,
    });
    // The Task id never travels on the over-budget envelope or frame.
    expect(envelopeRaw).not.toContain(OVER_BUDGET_TASK);
    expect(out.alice).toEqual([{ type: 'task.deleted' }]);
    // Frank holds tasks:read but cannot read the Project: nothing.
    expect(out.frank).toEqual([]);
    expect(out.eve).toEqual([]);
    expect(out.nullSocket).toEqual([]);
    // One scoped Project check per route-allowed principal, on the Project id only.
    expect(out.projectChecks.map((c) => c.principalId).sort()).toEqual([OVER_BUDGET_ALICE, OVER_BUDGET_FRANK].sort());
    for (const check of out.projectChecks) expect(check.ids).toEqual([OVER_BUDGET_PROJECT]);
  });

  it('multi-replica: the positional emit form (id, readers, projectId) TaskManagerDB uses carries the Project id', async () => {
    const out = await runOverBudgetDelete('postgres', (taskManager) => {
      taskManager.emit('task.deleted', OVER_BUDGET_TASK, overBudgetPrincipals(), OVER_BUDGET_PROJECT);
    });
    expect(out.published).toEqual([
      { v: 1, pod: expect.any(String), kind: 'task.deleted', principals: null, projectId: OVER_BUDGET_PROJECT },
    ]);
    expect(out.alice).toEqual([{ type: 'task.deleted' }]);
    expect(out.frank).toEqual([]);
  });

  it('multi-replica: an over-budget envelope without a Project id (no Project, or an older pod) reaches no socket', async () => {
    const out = await runOverBudgetDelete('postgres', async (_taskManager, transport) => {
      await transport.publish(REALTIME_CHANNEL, { v: 1, pod: 'older-pod', kind: 'task.deleted', principals: null });
    });
    expect(out.alice).toEqual([]);
    expect(out.frank).toEqual([]);
    expect(out.eve).toEqual([]);
    expect(out.nullSocket).toEqual([]);
    expect(out.projectChecks).toEqual([]);
  });

  it('multi-replica: under 100 readers the per-id path is unchanged and never runs the Project check', async () => {
    const out = await runOverBudgetDelete('postgres', (taskManager) => {
      taskManager.emit('task.deleted', OVER_BUDGET_TASK, [OVER_BUDGET_ALICE], OVER_BUDGET_PROJECT);
    });
    expect(out.published).toEqual([
      { v: 1, pod: expect.any(String), kind: 'task.deleted', taskId: OVER_BUDGET_TASK, principals: [OVER_BUDGET_ALICE] },
    ]);
    expect(out.alice).toEqual([{ type: 'task.deleted', id: OVER_BUDGET_TASK }]);
    expect(out.frank).toEqual([]);
    expect(out.projectChecks).toEqual([]);
  });

  it('single-replica memory path is unchanged: the over-budget envelope carries no Project id and the id-less frame reaches every tasks:read socket', async () => {
    const out = await runOverBudgetDelete('memory', (taskManager) => {
      taskManager.emit('task.deleted', {
        id: OVER_BUDGET_TASK,
        authorizedPrincipalIds: overBudgetPrincipals(),
        projectId: OVER_BUDGET_PROJECT,
      });
    });
    expect(out.published).toEqual([
      { v: 1, pod: 'pod-mem-over-budget', kind: 'task.deleted', principals: null },
    ]);
    expect(out.alice).toEqual([{ type: 'task.deleted' }]);
    expect(out.frank).toEqual([{ type: 'task.deleted' }]);
    expect(out.eve).toEqual([]);
    expect(out.nullSocket).toEqual([]);
    expect(out.projectChecks).toEqual([]);
  });

  it('wraps TaskOrchestrationService.expireActiveLeases and all periodic non-SKIP-LOCKED server.ts DB sweepers in withPgAdvisoryLock, and times out hung readiness schema checks', async () => {
    const queries: string[] = [];
    let acquireNext = true;
    const clientQuery = jest.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: acquireNext }] };
      if (sql.includes('UPDATE task_execution_leases')) return { rows: [], rowCount: 3 };
      return { rows: [] };
    });
    const fakePool: any = {
      connect: jest.fn(async () => ({ query: clientQuery, release: jest.fn() })),
      query: jest.fn(),
    };
    const orchestration = new TaskOrchestrationService(fakePool);
    expect(await orchestration.expireActiveLeases()).toBe(3);
    expect(queries.some((q) => q.includes('pg_try_advisory_xact_lock'))).toBe(true);

    acquireNext = false;
    expect(await orchestration.expireActiveLeases()).toBe(0);

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handler = createReadinessHandler({
        isDraining: () => false,
        queryDb: async () => ({ rows: [{ '?column?': 1 }] }),
        checkSchema: () => new Promise<string[]>(() => undefined),
        isStrictSchemaEnabled: () => true,
        dbTimeoutMs: 25,
      });
      const res: any = {
        statusCode: 200,
        body: null,
        status(c: number) { this.statusCode = c; return this; },
        json(p: unknown) { this.body = p; return this; },
      };
      await handler({} as any, res);
      expect(res.statusCode).toBe(503);
      expect(res.body).toMatchObject({ ready: false, reason: 'schema-drift', errorId: expect.any(String) });
    } finally {
      errSpy.mockRestore();
    }

    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    const orchestrationSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'TaskOrchestrationService.ts'), 'utf8');
    for (const key of [
      'relayhall.sweeper.sweepStuckTasks',
      'relayhall.sweeper.idempotency',
      'relayhall.sweeper.cliHandoffs',
      'relayhall.sweeper.telemetryRetention',
      'relayhall.sweeper.telemetryAlarms',
      'relayhall.sweeper.warrantLifecycle',
      'relayhall.sweeper.approvalTtls',
      'relayhall.sweeper.terminalAgents',
      'relayhall.sweeper.oauthAuthorization',
      'relayhall.sweeper.loginSessionTokenDisposal',
      'relayhall.sweeper.knowledgeSharedWriterExpiry',
      'relayhall.sweeper.authorityEditReverts',
      'relayhall.sweeper.changeReverts',
    ]) {
      expect(serverSource).toContain(key);
    }
    expect(orchestrationSource).toContain('relayhall.sweeper.expireActiveLeases');
  });

  it('provides stateless multi-replica Helm manifests wired to /livez, /readiness, DB_POOL_MAX, PG transport, and drain controls', () => {
    const k8sRoot = path.join(__dirname, '..', '..', '..', 'deployment', 'k8s');
    const valuesYaml = fs.readFileSync(path.join(k8sRoot, 'values.yaml'), 'utf8');
    const deployYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'deployment.yaml'), 'utf8');
    const jobYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'migration-job.yaml'), 'utf8');
    const svcYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'service.yaml'), 'utf8');
    const pdbYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'pdb.yaml'), 'utf8');
    const hpaYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'hpa.yaml'), 'utf8');
    const saYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'serviceaccount.yaml'), 'utf8');
    const netPolYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'networkpolicy.yaml'), 'utf8');
    const ingressYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'ingress.yaml'), 'utf8');
    const helpersTpl = fs.readFileSync(path.join(k8sRoot, 'templates', '_helpers.tpl'), 'utf8');
    const defined = new Set([...helpersTpl.matchAll(/\{\{-?\s*define\s+"([^"]+)"/g)].map((m) => m[1]));
    expect(defined.has('relayhall.fullname')).toBe(true);
    expect(defined.has('relayhall.serviceAccountName')).toBe(true);
    for (const tpl of [deployYaml, jobYaml, svcYaml, pdbYaml, hpaYaml, saYaml, netPolYaml, ingressYaml]) {
      for (const m of tpl.matchAll(/include\s+"([^"]+)"/g)) {
        expect(defined.has(m[1])).toBe(true);
      }
    }

    const parsedValues = require('yaml').parse(valuesYaml) as Record<string, any>;
    expect(parsedValues.serviceAccount?.automountServiceAccountToken).toBe(false);
    expect(parsedValues.ingress?.enabled).toBe(false);
    expect(parsedValues.ingress?.annotations?.['nginx.ingress.kubernetes.io/proxy-http-version']).toBe('1.1');
    expect(parsedValues.networkPolicy?.enabled).toBe(true);

    expect(valuesYaml).toContain('replicaCount: 2');
    expect(valuesYaml).toContain('sessionAffinity: None');
    expect(valuesYaml).toContain('poolMax: 10');
    expect(valuesYaml).toContain('migrateOnBoot: false');
    expect(valuesYaml).toContain('strictSchemaReadiness: true');
    expect(valuesYaml).toContain('drainMs: 15000');
    expect(deployYaml).toContain('REALTIME_TRANSPORT');
    expect(deployYaml).toContain('DB_POOL_MAX');
    expect(deployYaml).toContain('DB_DIRECT_HOST');
    expect(deployYaml).toContain('DB_DIRECT_PORT');
    expect(deployYaml).toContain('RELAYHALL_MIGRATE_ON_BOOT');
    expect(deployYaml).toContain('RELAYHALL_STRICT_SCHEMA_READINESS');
    expect(deployYaml).toContain('RELAYHALL_SHUTDOWN_DRAIN_MS');
    expect(deployYaml).toContain('livenessProbe:');
    expect(deployYaml).toContain('readinessProbe:');
    expect(deployYaml).toContain('preStop:');
    expect(deployYaml).toContain('runAsNonRoot: true');
    expect(deployYaml).toContain('readOnlyRootFilesystem: true');
    expect(deployYaml).toContain('allowPrivilegeEscalation: false');
    expect(deployYaml).toContain('drop: ["ALL"]');
    expect(deployYaml).toContain('type: RuntimeDefault');
    expect(deployYaml).toContain('automountServiceAccountToken:');
    expect(jobYaml).toContain('"helm.sh/hook": pre-install,pre-upgrade');
    expect(jobYaml).toContain('runAsNonRoot: true');
    expect(jobYaml).toContain('readOnlyRootFilesystem: true');
    expect(jobYaml).toContain('drop: ["ALL"]');
    expect(jobYaml).toContain('automountServiceAccountToken:');
    expect(svcYaml).toContain('sessionAffinity:');
    expect(pdbYaml).toContain('PodDisruptionBudget');
    expect(hpaYaml).toContain('HorizontalPodAutoscaler');
    expect(saYaml).toContain('kind: ServiceAccount');
    expect(saYaml).toContain('automountServiceAccountToken:');
    expect(netPolYaml).toContain('kind: NetworkPolicy');
    expect(netPolYaml).toContain('Ingress');
    expect(netPolYaml).toContain('Egress');
    expect(netPolYaml).toContain('directPort');
    expect(ingressYaml).toContain('{{- if .Values.ingress.enabled }}');
    expect(ingressYaml).toContain('kind: Ingress');
    expect(ingressYaml).toContain('annotations:');
  });

  it('wires Phase 2 telemetry pool, DB_* secret keys, RELAYHALL_REALTIME_TRANSPORT, HPA behavior, PDB options, [C11] remote values/NetworkPolicy, and runbook', () => {
    const repoRoot = path.join(__dirname, '..', '..', '..');
    const k8sRoot = path.join(repoRoot, 'deployment', 'k8s');
    const valuesYaml = fs.readFileSync(path.join(k8sRoot, 'values.yaml'), 'utf8');
    const remoteValuesYaml = fs.readFileSync(path.join(k8sRoot, 'values-k8s-remote.yaml'), 'utf8');
    const deployYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'deployment.yaml'), 'utf8');
    const jobYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'migration-job.yaml'), 'utf8');
    const pdbYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'pdb.yaml'), 'utf8');
    const hpaYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'hpa.yaml'), 'utf8');
    const netPolYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'networkpolicy.yaml'), 'utf8');
    const rbRemoteYaml = fs.readFileSync(path.join(k8sRoot, 'templates', 'relaybrain-remote.yaml'), 'utf8');
    const docsK8s = fs.readFileSync(path.join(repoRoot, 'docs', 'kubernetes.md'), 'utf8');

    const yamlLib = require('yaml') as { parse: (src: string) => Record<string, any> };
    const baseVals = yamlLib.parse(valuesYaml);
    const remoteVals = yamlLib.parse(remoteValuesYaml);

    // Phase 2 base alignment with realtimeTransport.ts + db/connection.ts
    expect(baseVals.realtime?.transport).toBe('postgres');
    expect(baseVals.database?.poolMax).toBe(10);
    expect(baseVals.database?.telemetryPoolMax).toBe(2);
    expect(baseVals.database?.directPort).toBe(5432);
    expect(baseVals.database?.pooledPort).toBe(6432);
    expect(baseVals.hpa?.enabled).toBe(false);
    expect(baseVals.strategy?.type).toBe('RollingUpdate');
    expect(baseVals.relaybrainRemote?.enabled).toBe(false);
    expect(baseVals.relaybrainRemote?.manageManifests).toBe(false);
    expect(baseVals.relaybrainRemote?.s3?.verifyRdStrict).toBe(true);
    expect(baseVals.relaybrainRemote?.clock?.provider).toBe('k8s-remote-pg');
    expect(baseVals.relaybrainRemote?.leaderLeaseMode).toBe('pg-advisory-lock');

    expect(deployYaml).toContain('strategy:');
    expect(rbRemoteYaml).toContain('RELAYBRAIN_CAS_BACKEND');
    expect(rbRemoteYaml).toContain('RELAYBRAIN_CAS_VERIFY_RD');
    expect(rbRemoteYaml).toContain('RELAYBRAIN_CLOCK_PROVIDER');
    expect(rbRemoteYaml).toContain('RELAYBRAIN_LEADER_LEASE_MODE');
    expect(rbRemoteYaml).toContain('readOnlyRootFilesystem: true');
    expect(remoteVals.relaybrainRemote?.manageManifests).toBe(true);
    expect(remoteVals.relaybrainRemote?.leaderLeaseMode).toBe('pg-advisory-lock');
    expect(docsK8s).toContain('drill-k8s-multi-replica.py');
    expect(docsK8s).toContain('strategy.type=Recreate');

    expect(deployYaml).toContain('name: RELAYHALL_REALTIME_TRANSPORT');
    expect(deployYaml).toContain('if eq .Values.realtime.transport "pg"');
    expect(deployYaml).toContain('name: RELAYHALL_TELEMETRY_DB_POOL_MAX');
    for (const envName of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) {
      expect(deployYaml).toContain(`name: ${envName}`);
    }
    expect(deployYaml).toContain('topologySpreadConstraints:');
    expect(deployYaml).toContain('affinity:');

    // Pre-upgrade migration hook bypasses PgBouncer transaction pooling via directHostKey + directPort
    expect(jobYaml).toContain('name: DB_HOST');
    expect(jobYaml).toContain('.Values.database.directHostKey');
    expect(jobYaml).toContain('name: DB_PORT');
    expect(jobYaml).toContain('.Values.database.directPort');
    for (const envName of ['DB_NAME', 'DB_USER', 'DB_PASSWORD']) {
      expect(jobYaml).toContain(`name: ${envName}`);
    }

    // Opt-in [C11] remote-HA profile + HPA/PDB/NetworkPolicy wiring
    expect(remoteVals.replicaCount).toBeGreaterThanOrEqual(2);
    expect(remoteVals.hpa?.enabled).toBe(true);
    expect(remoteVals.hpa?.scaleDownStabilizationWindowSeconds).toBe(300);
    expect(remoteVals.pdb?.enabled).toBe(true);
    expect(remoteVals.pdb?.minAvailable).toBeGreaterThanOrEqual(2);
    expect(remoteVals.relaybrainRemote?.enabled).toBe(true);
    expect(remoteVals.relaybrainRemote?.port).toBe(8765);
    expect(Array.isArray(remoteVals.topologySpreadConstraints)).toBe(true);
    expect(remoteVals.topologySpreadConstraints.length).toBeGreaterThan(0);
    expect(remoteVals.affinity?.podAntiAffinity).toBeDefined();

    expect(pdbYaml).toContain('maxUnavailable');
    expect(pdbYaml).toContain('minAvailable');
    expect(hpaYaml).toContain('scaleDown:');
    expect(hpaYaml).toContain('stabilizationWindowSeconds:');
    expect(hpaYaml).toContain('name: memory');
    expect(netPolYaml).toContain('.Values.database.pooledPort');
    expect(netPolYaml).toContain('.Values.relaybrainRemote.enabled');
    expect(netPolYaml).toContain('.Values.relaybrainRemote.port');

    // Runbook accuracy against actual codebase contract
    expect(docsK8s).toContain('RELAYHALL_REALTIME_TRANSPORT=postgres');
    expect(docsK8s).toContain('RELAYHALL_TELEMETRY_DB_POOL_MAX');
    expect(docsK8s).toContain('DB_DIRECT_HOST');
    expect(docsK8s).toContain('K8sRemotePgClockProvider');
    expect(docsK8s).toContain('S3CasBackend');
    expect(docsK8s).toContain('values-k8s-remote.yaml');
  });
});
