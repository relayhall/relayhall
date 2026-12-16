/**
 * Multi-Replica Two-Process K8s Live Smoke Suite (card eeb383da).
 *
 * Spawns two completely separate OS Node processes (`Replica A` and `Replica B`) against one
 * isolated PostgreSQL 16 database, proving:
 *   1. Real cross-process WebSocket fan-out from Replica A -> PG16 `LISTEN/NOTIFY` -> Replica B
 *      (`task.created`, `task.updated`, and `project.authority_changed`) while preserving
 *      per-principal authorization isolation (`bob` receives zero frames) and <= 1,024 B envelopes.
 *   2. Single-winner `evaluateAlarms` advisory-lock mutual exclusion
 *      (`relayhall.sweeper.telemetryAlarms` via `withPgAdvisoryLock`) under both deterministic
 *      barrier contention and simultaneous concurrent ticks across Replica A and Replica B,
 *      with zero leaked PG advisory locks and clean handoff on the next tick.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client } from 'pg';
import { WebSocket } from 'ws';
import { mainPoolMax } from '../db/connection';
import { resolveRealtimeTransportMode } from '../services/realtimeTransport';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return decodeURIComponent(new URL(TEST_DB_URL).pathname.replace(/^\/+/, '')); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('k8sMultiReplicaSmokeLive', TEST_DB_URL);

if (HAS_LIVE_DB) {
  const parsedUrl = new URL(TEST_DB_URL);
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DB_HOST = parsedUrl.hostname || '127.0.0.1';
  process.env.DB_PORT = parsedUrl.port || '5432';
  process.env.DB_DIRECT_HOST = parsedUrl.hostname || '127.0.0.1';
  process.env.DB_DIRECT_PORT = parsedUrl.port || '5432';
  process.env.DB_NAME = TEST_DB_NAME;
  process.env.DB_USER = decodeURIComponent(parsedUrl.username || 'postgres');
  process.env.DB_PASSWORD = decodeURIComponent(parsedUrl.password || 'postgres');
}
process.env.AUTH_DEV_STUB = 'false';
process.env.RELAYHALL_SESSIONS = 'on';
process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const describeLive = HAS_LIVE_DB ? describe : describe.skip;

jest.setTimeout(90_000);

describe('K8s multi-replica smoke static contracts (eeb383da)', () => {
  it('resolves postgres realtime mode, bounded DB_POOL_MAX=10, and wires evaluateAlarms behind relayhall.sweeper.telemetryAlarms', () => {
    expect(resolveRealtimeTransportMode({ RELAYHALL_REALTIME_TRANSPORT: 'postgres' })).toBe('postgres');
    expect(mainPoolMax({ DB_POOL_MAX: '10' })).toBe(10);

    const serverSource = fs.readFileSync(path.resolve(__dirname, '..', 'server.ts'), 'utf8');
    expect(serverSource).toContain("withPgAdvisoryLock('relayhall.sweeper.telemetryAlarms'");
  });
});

interface ReplicaReadyInfo {
  pid: number;
  port: number;
  podId: string;
  poolMax: number;
}

interface ReplicaHandle {
  name: string;
  child: ChildProcess;
  ready: ReplicaReadyInfo;
  call: <T = unknown>(cmd: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  waitForLockAcquired: (id: string, timeoutMs?: number) => Promise<void>;
  releaseLock: (id: string) => void;
  shutdown: () => Promise<void>;
}

describeLive('K8s 2-process multi-replica PG16 live smoke (LISTEN/NOTIFY + evaluateAlarms advisory lock)', () => {
  const { pool } = require('../db/connection');
  const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
  const {
    MAX_REALTIME_ENVELOPE_BYTES,
    REALTIME_CHANNEL,
  } = require('../services/realtimeTransport');
  const { TelemetryQuarantineService } = require('../services/TelemetryQuarantineService');
  const { scopesForRole } = require('../utils/identityScopes');

  const tag = (): string => crypto.randomBytes(5).toString('hex');
  const backendDir = path.resolve(__dirname, '..', '..');
  const tsxBin = path.join(backendDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const workerPath = path.join(__dirname, 'support', 'k8sReplicaWorker.ts');
  const pgDirectConfig = {
    host: process.env.DB_DIRECT_HOST || '127.0.0.1',
    port: Number(process.env.DB_DIRECT_PORT || '5432'),
    database: process.env.DB_NAME || 'relayhall_ci',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };

  let replicaA: ReplicaHandle;
  let replicaB: ReplicaHandle;
  let monitorClient: Client;
  const monitorPayloads: string[] = [];
  const openedSockets: WebSocket[] = [];
  const createdConnectorIds: string[] = [];
  const createdBulkPrincipalIds: string[] = [];

  let alicePrincipal: { id: string; handle: string };
  let bobPrincipal: { id: string; handle: string };
  let aliceSession: string;
  let aliceSessionId: string;
  let bobSession: string;

  async function waitFor<T>(
    predicate: () => T | Promise<T>,
    timeoutMs = 10_000,
    label = 'condition',
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      try {
        const result = await predicate();
        if (result) return result;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ''}`);
  }

  function spawnReplica(name: string): Promise<ReplicaHandle> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [tsxBin, workerPath], {
        cwd: backendDir,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          ...process.env,
          NODE_ENV: 'test',
          DB_POOL_MAX: '10',
          RELAYHALL_REALTIME_TRANSPORT: 'postgres',
          RELAYHALL_STRICT_SCHEMA_READINESS: 'true',
          AUTH_DEV_STUB: 'false',
          RELAYHALL_SESSIONS: 'on',
        },
      });

      const stderrLines: string[] = [];
      child.stderr?.on('data', (chunk) => {
        stderrLines.push(chunk.toString());
      });

      const pendingReplies = new Map<string, { resolve: (val: any) => void; reject: (err: Error) => void }>();
      const lockWaiters = new Map<string, () => void>();
      const earlyLockAcquired = new Set<string>();
      let settledReady = false;

      const bootTimer = setTimeout(() => {
        if (!settledReady) {
          settledReady = true;
          reject(new Error(`${name} timed out waiting for ready; stderr=${stderrLines.join('')}`));
        }
      }, 20_000);
      bootTimer.unref();

      child.on('exit', (code, signal) => {
        if (!settledReady) {
          settledReady = true;
          clearTimeout(bootTimer);
          reject(new Error(`${name} exited before ready (code=${code}, signal=${signal}); stderr=${stderrLines.join('')}`));
        }
        for (const [id, entry] of pendingReplies.entries()) {
          pendingReplies.delete(id);
          entry.reject(new Error(`${name} exited while awaiting ${id} (code=${code}, signal=${signal})`));
        }
      });

      child.on('message', (msg: any) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready' && !settledReady) {
          settledReady = true;
          clearTimeout(bootTimer);
          const ready: ReplicaReadyInfo = {
            pid: Number(msg.pid),
            port: Number(msg.port),
            podId: String(msg.podId),
            poolMax: Number(msg.poolMax),
          };
          const handle: ReplicaHandle = {
            name,
            child,
            ready,
            call<T = unknown>(cmd: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
              const id = crypto.randomUUID();
              return new Promise<T>((resCall, rejCall) => {
                const t = setTimeout(() => {
                  pendingReplies.delete(id);
                  rejCall(new Error(`${name} IPC call ${String(cmd.cmd)} timed out after ${timeoutMs}ms`));
                }, timeoutMs);
                t.unref();
                pendingReplies.set(id, {
                  resolve: (val) => {
                    clearTimeout(t);
                    resCall(val as T);
                  },
                  reject: (err) => {
                    clearTimeout(t);
                    rejCall(err);
                  },
                });
                child.send({ ...cmd, id });
              });
            },
            waitForLockAcquired(id: string, timeoutMs = 10_000): Promise<void> {
              if (earlyLockAcquired.delete(id)) return Promise.resolve();
              return new Promise<void>((resWait, rejWait) => {
                const t = setTimeout(() => {
                  lockWaiters.delete(id);
                  rejWait(new Error(`${name} timed out waiting for alarm_lock_acquired (${id})`));
                }, timeoutMs);
                t.unref();
                lockWaiters.set(id, () => {
                  clearTimeout(t);
                  lockWaiters.delete(id);
                  resWait();
                });
              });
            },
            releaseLock(id: string): void {
              child.send({ type: 'release_alarm_lock', id });
            },
            async shutdown(): Promise<void> {
              if (child.exitCode !== null || child.killed) return;
              try {
                await handle.call({ cmd: 'shutdown' }, 5_000);
              } catch {
                child.kill('SIGKILL');
              }
            },
          };
          resolve(handle);
          return;
        }
        if (msg.type === 'alarm_lock_acquired') {
          const waiter = lockWaiters.get(msg.id);
          if (waiter) {
            waiter();
          } else {
            earlyLockAcquired.add(msg.id);
          }
          return;
        }
        if (typeof msg.id === 'string') {
          const entry = pendingReplies.get(msg.id);
          if (entry) {
            pendingReplies.delete(msg.id);
            if (msg.ok) entry.resolve(msg.result);
            else entry.reject(new Error(`${name} error: ${String(msg.error)}`));
          }
        }
      });
    });
  }

  async function openWsClient(
    port: number,
    headers: Record<string, string>,
  ): Promise<{ socket: WebSocket; taskFrames: () => any[] }> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    openedSockets.push(socket);
    const allFrames: any[] = [];
    socket.on('message', (raw) => {
      allFrames.push(JSON.parse(raw.toString()));
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    await waitFor(() => allFrames.some((f) => f.type === 'connected'), 5_000, 'ws connected');
    return {
      socket,
      taskFrames: () => allFrames.filter((f) => f.type !== 'connected' && f.type !== 'pong'),
    };
  }

  async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string }> {
    const handle = `k8s-smoke-${label}-${tag()}`;
    const res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $1, 'active', $2)
       RETURNING id, handle`,
      [handle, role],
    );
    return { id: String(res.rows[0].id), handle: String(res.rows[0].handle) };
  }

  beforeAll(async () => {
    monitorClient = new Client(pgDirectConfig);
    monitorClient.on('notification', (msg) => {
      if (msg.channel === REALTIME_CHANNEL && msg.payload) {
        monitorPayloads.push(msg.payload);
      }
    });
    await monitorClient.connect();
    await monitorClient.query(`LISTEN ${REALTIME_CHANNEL}`);

    [replicaA, replicaB] = await Promise.all([
      spawnReplica('replica-A'),
      spawnReplica('replica-B'),
    ]);

    alicePrincipal = await makeAccount('user', 'alice');
    bobPrincipal = await makeAccount('user', 'bob');

    // Admit Bob via a group with zero project/task grants.
    const groupName = `k8s-smoke-siblings-${tag()}`;
    const groupRes = await pool.query(
      `WITH group_principal AS (
         INSERT INTO principals (id, kind, handle, display_name, status)
         SELECT minted.id, 'group', 'group:' || minted.id::text, $1::text, 'active'
           FROM (SELECT gen_random_uuid() AS id) minted
         RETURNING id
       )
       INSERT INTO groups (id, name, description)
       SELECT group_principal.id, $1::text, 'Isolated smoke sibling team' FROM group_principal
       RETURNING id`,
      [groupName],
    );
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [String(groupRes.rows[0].id), bobPrincipal.id],
    );

    const mintedAlice = await loginSessionService.mint({ principalId: alicePrincipal.id });
    aliceSession = mintedAlice.token;
    aliceSessionId = mintedAlice.sessionId;
    bobSession = (await loginSessionService.mint({ principalId: bobPrincipal.id })).token;
  });

  afterAll(async () => {
    for (const sock of openedSockets) {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close();
      }
    }
    if (createdConnectorIds.length > 0) {
      await pool.query('DELETE FROM session_quarantine WHERE connector_id = ANY($1::uuid[])', [createdConnectorIds]);
      await pool.query('DELETE FROM telemetry_quarantine_budget WHERE connector_id = ANY($1::uuid[])', [createdConnectorIds]);
    }
    if (createdBulkPrincipalIds.length > 0) {
      await pool.query('DELETE FROM object_role_grants WHERE subject_id = ANY($1::uuid[])', [createdBulkPrincipalIds]);
      await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [createdBulkPrincipalIds]);
    }
    await Promise.allSettled([
      replicaA?.shutdown(),
      replicaB?.shutdown(),
      monitorClient?.end(),
    ]);
    await pool.end();
  });

  it('broadcasts /ws task events from Replica A OS process -> PG16 LISTEN/NOTIFY -> Replica B OS process with isolation', async () => {
    expect(replicaA.ready.pid).not.toBe(replicaB.ready.pid);
    expect(replicaA.ready.podId).not.toBe(replicaB.ready.podId);
    expect(replicaA.ready.poolMax).toBe(10);
    expect(replicaB.ready.poolMax).toBe(10);

    const projectRes = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id)
       VALUES ($1, 'active', 'private', $2)
       RETURNING id`,
      [`k8s-smoke-proj-${tag()}`, alicePrincipal.id],
    );
    const projectId = String(projectRes.rows[0].id);

    const aliceActor = {
      principalId: alicePrincipal.id,
      handle: alicePrincipal.handle,
      role: 'user',
      authMethod: 'session' as const,
      sessionId: aliceSessionId,
      authorization: {
        principalId: alicePrincipal.id,
        handle: alicePrincipal.handle,
        role: 'user',
        scopes: scopesForRole('user'),
        authenticated: true,
        delegation: null,
      },
    };

    // Connect WebSocket clients to Replica B ONLY; Replica A holds 0 WebSocket clients.
    const [aliceConn, bobConn] = await Promise.all([
      openWsClient(replicaB.ready.port, { Cookie: `${SESSION_COOKIE_NAME}=${aliceSession}` }),
      openWsClient(replicaB.ready.port, { Cookie: `${SESSION_COOKIE_NAME}=${bobSession}` }),
    ]);

    const statusA = await replicaA.call<{ clientCount: number }>({ cmd: 'wsStatus' });
    const statusB = await replicaB.call<{ clientCount: number; connectedPrincipals: string[] }>({ cmd: 'wsStatus' });
    expect(statusA.clientCount).toBe(0);
    expect(statusB.clientCount).toBe(2);
    expect(statusB.connectedPrincipals.sort()).toEqual([alicePrincipal.id, bobPrincipal.id].sort());

    const notifyStart = monitorPayloads.length;
    const created = await replicaA.call<{ id: string; title: string }>({
      cmd: 'createTask',
      input: { title: `Two-Process Event ${tag()}`, status: 'todo', project: projectId },
      actor: aliceActor,
    });

    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'task.created' && f.task?.id === created.id),
      10_000,
      'Alice cross-process task.created frame on Replica B',
    );

    const updatedTitle = `Two-Process Updated ${tag()}`;
    await replicaA.call({
      cmd: 'updateTask',
      taskId: created.id,
      patch: { title: updatedTitle },
      actor: aliceActor,
    });

    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'task.updated' && f.task?.id === created.id && f.task?.title === updatedTitle),
      10_000,
      'Alice cross-process task.updated frame on Replica B',
    );

    // Authority invalidation across processes from Replica A -> Replica B
    await replicaA.call({ cmd: 'publishAuthorityChanged', recipients: [alicePrincipal.id] });
    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'project.authority_changed'),
      10_000,
      'Alice cross-process project.authority_changed invalidation on Replica B',
    );

    await new Promise((r) => setTimeout(r, 250));
    expect(bobConn.taskFrames()).toEqual([]);

    const emittedEnvelopes = monitorPayloads.slice(notifyStart).map((raw) => {
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_REALTIME_ENVELOPE_BYTES);
      expect(raw).not.toContain(updatedTitle);
      return JSON.parse(raw) as { pod: string; kind: string };
    });
    expect(emittedEnvelopes.some((e) => e.pod === replicaA.ready.podId && e.kind === 'task.created')).toBe(true);
    expect(emittedEnvelopes.some((e) => e.pod === replicaA.ready.podId && e.kind === 'task.updated')).toBe(true);
  });

  it('enforces single-winner evaluateAlarms advisory lock mutual exclusion under simultaneous 2-replica ticks', async () => {
    const connHandle = `k8s-alarm-conn-${tag()}`;
    const connRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status)
       VALUES ('service', $1, $1, 'active')
       RETURNING id`,
      [connHandle],
    );
    const connectorId = String(connRes.rows[0].id);
    createdConnectorIds.push(connectorId);

    // Seed 5 quarantined attempts so TelemetryQuarantineService raises an alarm cleanly.
    const quarantineSeeder = new TelemetryQuarantineService(pool);
    const now = new Date();
    for (let i = 0; i < 5; i += 1) {
      await quarantineSeeder.record(
        { connectorId, policyTier: 0 },
        { reasonCode: 'SCHEMA_INVALID', sourceKey: `src-${i}`, payload: { seq: i } },
        now,
      );
    }

    // 1. Deterministic barrier contention: Replica A holds `relayhall.sweeper.telemetryAlarms`
    // while Replica B fires a simultaneous tick -> Replica B skips (`acquired: false`, 0 emitted).
    const reqIdA = crypto.randomUUID();
    const tickAPromise = new Promise<{
      pid: number; podId: string; acquired: boolean; emittedLines: string[]; signalCount: number;
    }>((resolve, reject) => {
      const handler = (msg: any) => {
        if (msg && msg.id === reqIdA && typeof msg.ok === 'boolean') {
          replicaA.child.off('message', handler);
          if (msg.ok) resolve(msg.result);
          else reject(new Error(String(msg.error)));
        }
      };
      replicaA.child.on('message', handler);
      replicaA.child.send({ id: reqIdA, cmd: 'runAlarmTick', holdBarrier: true });
    });

    await replicaA.waitForLockAcquired(reqIdA);

    // Confirm PG16 pg_locks actively holds the advisory lock before Replica B ticks.
    const heldLocks = await pool.query(
      `SELECT COUNT(*)::int AS cnt
         FROM pg_locks
        WHERE locktype = 'advisory'
          AND granted = TRUE
          AND objid = (hashtextextended('relayhall.sweeper.telemetryAlarms', 0) & 4294967295)::oid`,
    );
    expect(Number(heldLocks.rows[0]?.cnt ?? 0)).toBeGreaterThanOrEqual(1);

    const tickBResult = await replicaB.call<{
      pid: number; podId: string; acquired: boolean; emittedLines: string[]; signalCount: number;
    }>({ cmd: 'runAlarmTick' });

    expect(tickBResult.acquired).toBe(false);
    expect(tickBResult.emittedLines).toEqual([]);
    expect(tickBResult.signalCount).toBe(0);

    replicaA.releaseLock(reqIdA);
    const tickAResult = await tickAPromise;

    expect(tickAResult.acquired).toBe(true);
    expect(tickAResult.emittedLines.length).toBe(1);
    expect(tickAResult.emittedLines[0]).toContain(connectorId);
    expect(tickAResult.emittedLines[0]).toContain('quarantine alarm raised');

    // Total alarms emitted across both replicas for that simultaneous tick is strictly 1.
    expect(tickAResult.emittedLines.length + tickBResult.emittedLines.length).toBe(1);

    // 2. Zero leaked advisory locks after commit; Replica B acquires cleanly on the next tick.
    const remainingLocks = await pool.query(
      `SELECT COUNT(*)::int AS cnt
         FROM pg_locks
        WHERE locktype = 'advisory'
          AND pid <> pg_backend_pid()`,
    );
    expect(Number(remainingLocks.rows[0]?.cnt ?? 0)).toBe(0);

    const followUpB = await replicaB.call<{
      pid: number; podId: string; acquired: boolean; emittedLines: string[]; signalCount: number;
    }>({ cmd: 'runAlarmTick' });
    expect(followUpB.acquired).toBe(true);
    expect(followUpB.emittedLines.length).toBe(1);

    // 3. Unbarriered simultaneous Promise.all tick race on a freshly alarming connector yields 1 winner + 1 alarm.
    const conn2Res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status)
       VALUES ('service', $1, $1, 'active')
       RETURNING id`,
      [`k8s-alarm-conn2-${tag()}`],
    );
    const connectorId2 = String(conn2Res.rows[0].id);
    createdConnectorIds.push(connectorId2);
    for (let i = 0; i < 5; i += 1) {
      await quarantineSeeder.record(
        { connectorId: connectorId2, policyTier: 0 },
        { reasonCode: 'SCHEMA_INVALID', sourceKey: `src2-${i}`, payload: { seq: i } },
        new Date(),
      );
    }

    const [raceA, raceB] = await Promise.all([
      replicaA.call<{ acquired: boolean; emittedLines: string[] }>({ cmd: 'runAlarmTick', holdAfterLockMs: 250 }),
      replicaB.call<{ acquired: boolean; emittedLines: string[] }>({ cmd: 'runAlarmTick', holdAfterLockMs: 250 }),
    ]);
    const acquiredCount = Number(raceA.acquired) + Number(raceB.acquired);
    expect(acquiredCount).toBe(1);
    const emittedForConn2 = [...raceA.emittedLines, ...raceB.emittedLines].filter((line) => line.includes(connectorId2));
    expect(emittedForConn2).toHaveLength(1);
  });

  it('routes round-robin LB health/readiness drain across 2 replicas and fans out WS updates bidirectionally (eeb383da 2086703)', async () => {
    const projectRes = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id)
       VALUES ($1, 'active', 'private', $2)
       RETURNING id`,
      [`k8s-lb-proj-${tag()}`, alicePrincipal.id],
    );
    const projectId = String(projectRes.rows[0].id);
    const aliceActor = {
      principalId: alicePrincipal.id,
      handle: alicePrincipal.handle,
      role: 'user',
      authMethod: 'session' as const,
      sessionId: aliceSessionId,
      authorization: {
        principalId: alicePrincipal.id,
        handle: alicePrincipal.handle,
        role: 'user',
        scopes: scopesForRole('user'),
        authenticated: true,
        delegation: null,
      },
    };

    // Round-robin reverse proxy (simulating K8s Service with sessionAffinity: None)
    const ports = [replicaA.ready.port, replicaB.ready.port];
    let rrIndex = 0;
    const lbServer = http.createServer((req, res) => {
      const targetPort = ports[rrIndex % ports.length];
      rrIndex += 1;
      const proxyReq = http.request(
        { hostname: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on('error', () => {
        res.writeHead(502);
        res.end();
      });
      req.pipe(proxyReq);
    });
    await new Promise<void>((resolve) => lbServer.listen(0, '127.0.0.1', resolve));
    const lbPort = (lbServer.address() as { port: number }).port;

    const getViaLb = (route: string) => new Promise<{ status: number; pod: string; body: any }>((resolve, reject) => {
      http.get(`http://127.0.0.1:${lbPort}${route}`, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            pod: String(res.headers['x-relayhall-pod'] || ''),
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        });
      }).on('error', reject);
    });

    try {
      const h1 = await getViaLb('/livez');
      const h2 = await getViaLb('/livez');
      expect(h1.status).toBe(200);
      expect(h2.status).toBe(200);
      expect(h1.pod).toBe(replicaA.ready.podId);
      expect(h2.pod).toBe(replicaB.ready.podId);

      const r1 = await getViaLb('/readiness');
      const r2 = await getViaLb('/readiness');
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.body.ready).toBe(true);
      expect(r2.body.ready).toBe(true);

      // Drain Replica B -> /readiness flips to 503 while /livez remains 200 (safe preStop window)
      await replicaB.call({ cmd: 'setDraining', draining: true });
      const drainLiveA = await getViaLb('/livez');
      const drainReadyB = await getViaLb('/readiness');
      expect(drainLiveA.pod).toBe(replicaA.ready.podId);
      expect(drainReadyB.pod).toBe(replicaB.ready.podId);
      expect(drainReadyB.status).toBe(503);
      expect(drainReadyB.body.reason).toBe('draining');
      const liveCheckB = await new Promise<number>((resolve, reject) => {
        http.get(`http://127.0.0.1:${replicaB.ready.port}/livez`, (res) => resolve(res.statusCode || 0)).on('error', reject);
      });
      expect(liveCheckB).toBe(200);
      await replicaB.call({ cmd: 'setDraining', draining: false });

      // Bidirectional fan-out: client connected on Replica A receives mutation executed on Replica B
      const aliceOnA = await openWsClient(replicaA.ready.port, { Cookie: `${SESSION_COOKIE_NAME}=${aliceSession}` });
      const createdOnB = await replicaB.call<{ id: string }>({
        cmd: 'createTask',
        input: { title: `LB BiDir ${tag()}`, status: 'todo', project: projectId },
        actor: aliceActor,
      });
      await waitFor(
        () => aliceOnA.taskFrames().some((f) => f.type === 'task.created' && f.task?.id === createdOnB.id),
        10_000,
        'Replica B mutation broadcast via PG NOTIFY to Replica A WS client',
      );
    } finally {
      await new Promise<void>((resolve) => lbServer.close(() => resolve()));
    }
  });

  it('proves live PG16 W135-B >100-reader scoped deletion refetch, no-Project silence, and rolling-deploy fail-closed gap (eeb383da 2086747 2086758)', async () => {
    const frankPrincipal = await makeAccount('user', 'frank');
    createdBulkPrincipalIds.push(frankPrincipal.id);
    const frankSession = (await loginSessionService.mint({ principalId: frankPrincipal.id })).token;

    const projectRes = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id)
       VALUES ($1, 'active', 'private', $2)
       RETURNING id`,
      [`k8s-w135b-proj-${tag()}`, alicePrincipal.id],
    );
    const projectId = String(projectRes.rows[0].id);

    // Mint 102 active user principals with read grant on `projectId` so deleting a Task crosses >100 readers natively in PG16.
    const bulkHandles = Array.from({ length: 102 }, (_, i) => `k8s-bulk-${i}-${tag()}`);
    const bulkInsert = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       SELECT 'human', h, h, 'active', 'user'
         FROM unnest($1::text[]) AS h
       RETURNING id`,
      [bulkHandles],
    );
    const bulkIds = bulkInsert.rows.map((r: any) => String(r.id));
    createdBulkPrincipalIds.push(...bulkIds);

    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
       SELECT 'project', $1::uuid, 'account', sid, 'user', $2::uuid
         FROM unnest($3::uuid[]) AS sid`,
      [projectId, alicePrincipal.id, bulkIds],
    );

    const aliceActor = {
      principalId: alicePrincipal.id,
      handle: alicePrincipal.handle,
      role: 'user',
      authMethod: 'session' as const,
      sessionId: aliceSessionId,
      authorization: {
        principalId: alicePrincipal.id,
        handle: alicePrincipal.handle,
        role: 'user',
        scopes: scopesForRole('user'),
        authenticated: true,
        delegation: null,
      },
    };

    const [aliceConn, frankConn, bobConn] = await Promise.all([
      openWsClient(replicaB.ready.port, { Cookie: `${SESSION_COOKIE_NAME}=${aliceSession}` }),
      openWsClient(replicaB.ready.port, { Cookie: `${SESSION_COOKIE_NAME}=${frankSession}` }),
      openWsClient(replicaB.ready.port, { Cookie: `${SESSION_COOKIE_NAME}=${bobSession}` }),
    ]);

    // 1. Delete Task inside private Project with >100 readers on Replica A -> PG NOTIFY -> Replica B
    const projectTask = await replicaA.call<{ id: string }>({
      cmd: 'createTask',
      input: { title: `W135-B Project Delete ${tag()}`, status: 'todo', project: projectId },
      actor: aliceActor,
    });
    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'task.created' && f.task?.id === projectTask.id),
      10_000,
      'W135-B task.created on Replica B',
    );
    const aliceCountBeforeDelete = aliceConn.taskFrames().length;
    const notifyCursor1 = monitorPayloads.length;

    await replicaA.call({
      cmd: 'deleteTask',
      taskId: projectTask.id,
      actor: aliceActor,
    });

    await waitFor(
      () => aliceConn.taskFrames().slice(aliceCountBeforeDelete).some((f) => f.type === 'task.deleted' && f.id === undefined),
      10_000,
      'Alice receives id-less scoped task.deleted refetch past 100 readers',
    );
    await new Promise((r) => setTimeout(r, 250));
    expect(frankConn.taskFrames()).toEqual([]);
    expect(bobConn.taskFrames()).toEqual([]);

    const deletePayloads1 = monitorPayloads.slice(notifyCursor1).map((p) => JSON.parse(p));
    const overBudgetEnv = deletePayloads1.find((e) => e.kind === 'task.deleted' && e.principals === null);
    expect(overBudgetEnv).toBeDefined();
    expect(overBudgetEnv?.projectId).toBe(projectId);
    expect(overBudgetEnv?.taskId).toBeUndefined();

    // 2. Delete no-Project Task with >100 task-level readers -> emits without projectId -> 0 WS frames (E988 W135=B)
    const soloTask = await replicaA.call<{ id: string }>({
      cmd: 'createTask',
      input: { title: `W135-B No-Project Delete ${tag()}`, status: 'todo' },
      actor: aliceActor,
    });
    await pool.query(
      `INSERT INTO object_role_grants (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id)
       SELECT 'task', $1::uuid, 'account', sid, 'user', $2::uuid
         FROM unnest($3::uuid[]) AS sid`,
      [soloTask.id, alicePrincipal.id, bulkIds],
    );
    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'task.created' && f.task?.id === soloTask.id),
      10_000,
      'no-Project task.created on Replica B',
    );
    const aliceBeforeSoloDelete = aliceConn.taskFrames().length;
    await replicaA.call({
      cmd: 'deleteTask',
      taskId: soloTask.id,
      actor: aliceActor,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(aliceConn.taskFrames().slice(aliceBeforeSoloDelete)).toEqual([]);
    expect(frankConn.taskFrames()).toEqual([]);
    expect(bobConn.taskFrames()).toEqual([]);

    // 3. Mixed-version rolling-deploy gap (subtask 2086747): older pre-W135-B pod emits over-budget
    // task.deleted without projectId -> newer Replica B fails closed (0 refetch frames until single-version window).
    const aliceBeforeMixed = aliceConn.taskFrames().length;
    await replicaA.call({
      cmd: 'publishRawEnvelope',
      envelope: {
        v: 1,
        pod: 'older-pod-pre-w135b',
        kind: 'task.deleted',
        principals: null,
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(aliceConn.taskFrames().slice(aliceBeforeMixed)).toEqual([]);
    expect(frankConn.taskFrames()).toEqual([]);
    expect(bobConn.taskFrames()).toEqual([]);
  });
});
