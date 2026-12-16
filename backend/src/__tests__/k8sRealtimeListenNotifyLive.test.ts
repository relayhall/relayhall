/**
 * Track B1 — Multi-Pod WebSocket PG LISTEN/NOTIFY & Migration Advisory Lock Live Suite
 * (card eeb383da, Q3 Option A, S7, R2-N4).
 *
 * Proves against real PostgreSQL 16 and two independent in-process backend pods
 * (`http.Server` + `WebSocketService` + `PgListenNotifyTransport` + `TaskManagerDB`):
 *   1. Cross-pod `/ws` fan-out from Pod A -> PG16 `LISTEN/NOTIFY` -> Pod B for
 *      `task.created`, `task.updated` + dependent/blocker cascades, `task.archived`,
 *      payload-free `tasks.updated`, `task.deleted` (pre-delete reader snapshot),
 *      and `project.authority_changed`.
 *   2. Cross-project dependency stripping (`blockingTasks`, `dependentTasks`,
 *      `dependsOn`) for a shared-project member (`cara`) on Pod B while keeping
 *      `blocked` accurate.
 *   3. Sibling-isolated group-admitted principal (`bob` in `team-siblings` with
 *      0 shared project/task grants) on Pod B receives ZERO frames across ALL
 *      events (`T-WS-SIBLING`).
 *   4. Null-principal legacy break-glass socket on Pod B receives ZERO frames.
 *   5. Every PG `NOTIFY` payload on `relayhall_realtime` is `<= 1,024` bytes and
 *      contains zero full task objects (`task` / `tasks`).
 *   6. Concurrent `runMigrations()` invocations serialize cleanly on PG16 via
 *      session `pg_advisory_lock(hashtextextended('relayhall.schema_migrations', 0))`
 *      and release cleanly in `finally`.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
import crypto from 'crypto';
import http from 'http';
import jwt from 'jsonwebtoken';
import { Client, Pool } from 'pg';
import { WebSocket } from 'ws';
import { requireLiveDatabase } from './support/liveSuiteDatabase';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const TEST_DB_NAME = (() => {
  try { return decodeURIComponent(new URL(TEST_DB_URL).pathname.replace(/^\/+/, '')); } catch { return ''; }
})();
const HAS_LIVE_DB = requireLiveDatabase('k8sRealtimeListenNotifyLive', TEST_DB_URL);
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

jest.setTimeout(120_000);

describeLive('K8s multi-replica PG LISTEN/NOTIFY /ws fan-out & migration lock serialization (live PG16)', () => {
  const { pool } = require('../db/connection');
  const {
    MIGRATIONS_ADVISORY_LOCK_KEY,
    runMigrations,
  } = require('../db/migrate');
  const { TaskManagerDB } = require('../services/TaskManagerDB');
  const {
    WebSocketService,
    queryDefaultPreDeleteCandidates,
    wireTaskWebSocketEvents,
  } = require('../services/websocket');
  const {
    MAX_REALTIME_ENVELOPE_BYTES,
    PgListenNotifyTransport,
    REALTIME_CHANNEL,
  } = require('../services/realtimeTransport');
  const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
  const {
    projectOwnershipService,
    setProjectOwnerInvalidationSink,
  } = require('../services/ProjectOwnershipService');
  const { scopesForRole } = require('../utils/identityScopes');
  const { getJwtSecret } = require('../config/secrets');

  const tag = (): string => crypto.randomBytes(5).toString('hex');
  const pgDirectConfig = {
    host: process.env.DB_DIRECT_HOST || '127.0.0.1',
    port: Number(process.env.DB_DIRECT_PORT || '5432'),
    database: process.env.DB_NAME || 'relayhall_ci',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };

  let poolA: Pool;
  let poolB: Pool;
  let httpServerA: http.Server;
  let httpServerB: http.Server;
  let portB = 0;
  let wsServiceA: InstanceType<typeof WebSocketService>;
  let wsServiceB: InstanceType<typeof WebSocketService>;
  let transportA: InstanceType<typeof PgListenNotifyTransport>;
  let transportB: InstanceType<typeof PgListenNotifyTransport>;
  let taskManagerA: InstanceType<typeof TaskManagerDB>;
  let taskManagerB: InstanceType<typeof TaskManagerDB>;
  let wiringA: ReturnType<typeof wireTaskWebSocketEvents>;
  let wiringB: ReturnType<typeof wireTaskWebSocketEvents>;
  let monitorClient: Client;
  const monitorPayloads: string[] = [];
  const openedSockets: WebSocket[] = [];

  let adminPrincipal: { id: string; handle: string };
  let alicePrincipal: { id: string; handle: string };
  let caraPrincipal: { id: string; handle: string };
  let bobPrincipal: { id: string; handle: string };
  let aliceSession: string;
  let aliceSessionId: string;
  let caraSession: string;
  let bobSession: string;
  let nullLegacyJwt: string;

  // The default pre-delete candidate query reads EVERY active principal in the
  // database. On the full tier this suite shares its database with every step
  // before it, whose admin principals can read any Task; past 100 pre-delete
  // readers the product deliberately publishes the id-less
  // `{ kind: 'task.deleted', principals: null }` refetch envelope (e9215aa8,
  // covered in k8sCoreUnit.test.ts), so the per-id frame this suite asserts
  // never comes. The real query still runs; its rows are narrowed to the
  // principals this suite minted, which keeps the per-id branch deterministic.
  const suitePrincipalIds = new Set<string>();
  const unfilteredCandidateCounts: number[] = [];
  const missingSuitePrincipalSets: string[][] = [];
  const suiteScopedPreDeleteCandidates = async (client: unknown) => {
    const rows: Array<{ id: string }> = await queryDefaultPreDeleteCandidates(client);
    unfilteredCandidateCounts.push(rows.length);
    const rowIds = new Set(rows.map((row) => row.id));
    missingSuitePrincipalSets.push(
      Array.from(suitePrincipalIds).filter((id) => !rowIds.has(id)),
    );
    return rows.filter((row) => suitePrincipalIds.has(row.id));
  };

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

  async function makeAccount(role: string, label: string): Promise<{ id: string; handle: string }> {
    const handle = `k8s-${label}-${tag()}`;
    const res = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       VALUES ('human', $1, $1, 'active', $2)
       RETURNING id, handle`,
      [handle, role],
    );
    return { id: String(res.rows[0].id), handle: String(res.rows[0].handle) };
  }

  async function openWsClient(
    port: number,
    headers: Record<string, string> = {},
    query = '',
  ): Promise<{ socket: WebSocket; taskFrames: () => any[] }> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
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

  beforeAll(async () => {
    poolA = new Pool({ ...pgDirectConfig, max: 10 });
    poolB = new Pool({ ...pgDirectConfig, max: 10 });

    httpServerA = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    httpServerB = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    wsServiceA = new WebSocketService(httpServerA, '/ws');
    wsServiceB = new WebSocketService(httpServerB, '/ws');

    await Promise.all([
      new Promise<void>((resolve) => httpServerA.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => httpServerB.listen(0, '127.0.0.1', resolve)),
    ]);
    portB = (httpServerB.address() as { port: number }).port;

    taskManagerA = new TaskManagerDB(poolA);
    taskManagerB = new TaskManagerDB(poolB);

    transportA = new PgListenNotifyTransport({
      publisher: poolA,
      directConfig: pgDirectConfig,
      livenessIntervalMs: 60_000,
    });
    transportB = new PgListenNotifyTransport({
      publisher: poolB,
      directConfig: pgDirectConfig,
      livenessIntervalMs: 60_000,
    });

    wiringA = wireTaskWebSocketEvents({
      wsService: wsServiceA,
      taskManager: taskManagerA,
      realtimeTransport: transportA,
      preDeletePrincipalQuery: suiteScopedPreDeleteCandidates,
    });
    wiringB = wireTaskWebSocketEvents({
      wsService: wsServiceB,
      taskManager: taskManagerB,
      realtimeTransport: transportB,
      preDeletePrincipalQuery: suiteScopedPreDeleteCandidates,
    });

    setProjectOwnerInvalidationSink((recipients: string[]) => {
      wiringA.publishProjectAuthorityChanged(recipients);
    });

    monitorClient = new Client(pgDirectConfig);
    monitorClient.on('notification', (msg) => {
      if (msg.channel === REALTIME_CHANNEL && msg.payload) {
        monitorPayloads.push(msg.payload);
      }
    });
    await monitorClient.connect();
    await monitorClient.query(`LISTEN ${REALTIME_CHANNEL}`);

    await Promise.all([transportA.start(), transportB.start()]);

    // Measurement only, never an assertion: the board-wide counts the default
    // pre-delete candidate query sees at this point of the full-tier job, as
    // one stdout line. A failure here is printed and swallowed.
    try {
      const counts = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'active' AND kind IN ('human', 'service', 'agent'))::int AS active,
                COUNT(*) FILTER (WHERE status = 'active' AND kind = 'human' AND role IN ('admin', 'orchestrator'))::int AS admins
           FROM principals`,
      );
      const probe = await pool.connect();
      let candidates = -1;
      try { candidates = (await queryDefaultPreDeleteCandidates(probe)).length; } finally { probe.release(); }
      process.stdout.write(`k8sNotify precheck: activePrincipals=${Number(counts.rows[0].active)} `
        + `admins=${Number(counts.rows[0].admins)} preDeleteCandidates=${candidates}\n`);
    } catch (err) {
      process.stdout.write(`k8sNotify precheck: unavailable (${err instanceof Error ? err.name : 'error'})\n`);
    }

    adminPrincipal = await makeAccount('admin', 'admin');
    alicePrincipal = await makeAccount('user', 'alice');
    caraPrincipal = await makeAccount('viewer', 'cara');
    bobPrincipal = await makeAccount('user', 'bob-siblings');
    for (const minted of [adminPrincipal, alicePrincipal, caraPrincipal, bobPrincipal]) {
      suitePrincipalIds.add(minted.id);
    }

    // Admit Bob via a real `team-siblings` Group with zero project/task grants.
    const groupName = `team-siblings-${tag()}`;
    const groupRes = await pool.query(
      `WITH group_principal AS (
         INSERT INTO principals (id, kind, handle, display_name, status)
         SELECT minted.id, 'group', 'group:' || minted.id::text, $1::text, 'active'
           FROM (SELECT gen_random_uuid() AS id) minted
         RETURNING id
       )
       INSERT INTO groups (id, name, description)
       SELECT group_principal.id, $1::text, 'Isolated sibling team' FROM group_principal
       RETURNING id`,
      [groupName],
    );
    const groupId = String(groupRes.rows[0].id);
    await pool.query(
      `INSERT INTO group_members (group_id, account_principal_id, source) VALUES ($1, $2, 'local')`,
      [groupId, bobPrincipal.id],
    );

    const mintedAlice = await loginSessionService.mint({ principalId: alicePrincipal.id });
    aliceSession = mintedAlice.token;
    aliceSessionId = mintedAlice.sessionId;
    caraSession = (await loginSessionService.mint({ principalId: caraPrincipal.id })).token;
    bobSession = (await loginSessionService.mint({ principalId: bobPrincipal.id })).token;
    nullLegacyJwt = jwt.sign({ userId: `legacy_operator_${tag()}` }, getJwtSecret());
  });

  afterAll(async () => {
    setProjectOwnerInvalidationSink(() => undefined);
    for (const sock of openedSockets) {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close();
      }
    }
    const deadline = Date.now() + 3_000;
    while ((wsServiceA?.getClientCount() > 0 || wsServiceB?.getClientCount() > 0) && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 15));
    }
    wiringA?.detach();
    wiringB?.detach();
    await Promise.all([
      transportA?.stop(),
      transportB?.stop(),
      monitorClient?.end().catch(() => undefined),
    ]);
    wsServiceA?.shutdown();
    wsServiceB?.shutdown();
    await Promise.all([
      httpServerA ? new Promise<void>((resolve) => httpServerA.close(() => resolve())) : Promise.resolve(),
      httpServerB ? new Promise<void>((resolve) => httpServerB.close(() => resolve())) : Promise.resolve(),
    ]);
    await Promise.all([
      poolA?.end(),
      poolB?.end(),
      pool.end(),
    ]);
  });

  it('delivers cross-pod /ws frames via PG LISTEN/NOTIFY while enforcing actor isolation, dep stripping, null-principal refusal, and <=1024 B envelopes', async () => {
    const alphaRes = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id)
       VALUES ($1, 'active', 'private', $2)
       RETURNING id, revision`,
      [`alpha-private-${tag()}`, alicePrincipal.id],
    );
    const alphaProjectId = String(alphaRes.rows[0].id);
    const alphaRevision = String(alphaRes.rows[0].revision);

    const betaRes = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id)
       VALUES ($1, 'active', 'private', $2)
       RETURNING id`,
      [`beta-shared-${tag()}`, alicePrincipal.id],
    );
    const betaProjectId = String(betaRes.rows[0].id);

    // Grant Cara `project:read` ONLY on betaShared (zero grants on alphaPrivate).
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       VALUES ('principal', $1, 'project', $2, 'read', $3)`,
      [caraPrincipal.id, betaProjectId, adminPrincipal.id],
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
    const projectTarget = async (identifier: string) => identifier;

    // All WebSocket clients connect to Pod B ONLY (Pod A has 0 WS sockets!).
    const [aliceConn, caraConn, bobConn, nullConn] = await Promise.all([
      openWsClient(portB, { Cookie: `${SESSION_COOKIE_NAME}=${aliceSession}` }),
      openWsClient(portB, { Cookie: `${SESSION_COOKIE_NAME}=${caraSession}` }),
      openWsClient(portB, { Cookie: `${SESSION_COOKIE_NAME}=${bobSession}` }),
      openWsClient(portB, {}, `?token=${encodeURIComponent(nullLegacyJwt)}`),
    ]);

    expect(wsServiceA.connectedPrincipalIds()).toEqual([]);
    expect(wsServiceB.connectedPrincipalIds().sort()).toEqual(
      [alicePrincipal.id, caraPrincipal.id, bobPrincipal.id].sort(),
    );

    // 1. task.created on Pod A -> Pod B receives hydrated frames for Alice only (0 for Bob/null).
    const blockerTitle = `Alpha Confidential Blocker ${tag()}`;
    const primaryTitle = `Alpha Confidential Primary ${tag()}`;
    const blocker = await taskManagerA.createTask(
      { title: blockerTitle, status: 'in-progress', project: alphaProjectId },
      aliceActor,
      projectTarget,
    );
    const primary = await taskManagerA.createTask(
      { title: primaryTitle, status: 'todo', project: alphaProjectId, dependsOn: [blocker.id] },
      aliceActor,
      projectTarget,
    );
    const sharedTask = await taskManagerA.createTask(
      { title: `Beta Shared Task ${tag()}`, status: 'todo', project: betaProjectId, dependsOn: [blocker.id] },
      aliceActor,
      projectTarget,
    );
    const dependent = await taskManagerA.createTask(
      { title: `Alpha Dependent ${tag()}`, status: 'todo', project: alphaProjectId, dependsOn: [primary.id] },
      aliceActor,
      projectTarget,
    );

    await waitFor(
      () => aliceConn.taskFrames().filter((f) => f.type === 'task.created').length >= 4,
      10_000,
      'Alice cross-pod task.created frames',
    );
    await waitFor(
      () => caraConn.taskFrames().some((f) => f.type === 'task.created' && f.task?.id === sharedTask.id),
      10_000,
      'Cara cross-pod task.created frame for sharedTask',
    );

    const caraCreated = caraConn.taskFrames().find((f) => f.type === 'task.created' && f.task?.id === sharedTask.id);
    expect(caraCreated.task).toMatchObject({
      id: sharedTask.id,
      blocked: true,
      blockingTasks: [],
      dependsOn: [],
    });

    // 2. task.updated + dependent & blocker cascade on Pod A -> Pod B delivers cascades.
    await taskManagerA.updateTask(
      primary.id,
      { title: `Alpha Primary Updated ${tag()}` },
      aliceActor,
    );
    await waitFor(() => {
      const updatedIds = aliceConn.taskFrames().filter((f) => f.type === 'task.updated').map((f) => f.task.id);
      return updatedIds.includes(primary.id) && updatedIds.includes(dependent.id) && updatedIds.includes(blocker.id);
    }, 10_000, 'Alice cross-pod task.updated + cascade frames');

    // Completing alpha blocker unblocks sharedTask via cross-pod cascade for Cara without disclosing blocker.
    await poolA.query("UPDATE tasks SET status = 'review', verifier_principal_id = $2 WHERE id = $1", [blocker.id, alicePrincipal.id]);
    await taskManagerA.updateTask(blocker.id, { status: 'completed' }, aliceActor);
    await waitFor(
      () => caraConn.taskFrames().some(
        (f) => f.type === 'task.updated' && f.task?.id === sharedTask.id && f.task?.blocked === false,
      ),
      10_000,
      'Cara cross-pod unblock cascade',
    );

    // 3. task.archived + payload-free tasks.updated on Pod A -> Pod B
    await taskManagerA.archiveTask(dependent.id, {}, aliceActor);
    await waitFor(
      () =>
        aliceConn.taskFrames().some((f) => f.type === 'task.archived' && f.id === dependent.id) &&
        aliceConn.taskFrames().some((f) => f.type === 'tasks.updated'),
      10_000,
      'Alice cross-pod task.archived and payload-free tasks.updated',
    );
    const tasksUpdatedFrames = aliceConn.taskFrames().filter((f) => f.type === 'tasks.updated');
    for (const frame of tasksUpdatedFrames) {
      expect(frame).toEqual({ type: 'tasks.updated' });
      expect(frame).not.toHaveProperty('tasks');
    }

    // 4. task.deleted on Pod A (with 0 sockets on Pod A!) -> Pod B delivers pre-delete authorized frame to Alice only.
    await taskManagerA.deleteTask(primary.id, aliceActor);
    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'task.deleted' && f.id === primary.id),
      10_000,
      'Alice cross-pod task.deleted frame',
    );
    // The real candidate query ran for this delete and saw every principal minted by this suite.
    expect(unfilteredCandidateCounts.length).toBeGreaterThanOrEqual(1);
    expect(Math.min(...unfilteredCandidateCounts)).toBeGreaterThanOrEqual(suitePrincipalIds.size);
    expect(missingSuitePrincipalSets).toEqual(unfilteredCandidateCounts.map(() => []));

    // 5. project.authority_changed on Pod A -> Pod B delivers to Alice (prior owner) only.
    await projectOwnershipService.change(
      alphaProjectId,
      adminPrincipal.id,
      alphaRevision,
      {
        authorization: {
          principalId: adminPrincipal.id,
          handle: adminPrincipal.handle,
          role: 'admin',
          scopes: scopesForRole('admin'),
          authenticated: true,
          delegation: null,
        },
        authMethod: 'session',
        audit: {
          principalId: adminPrincipal.id,
          handle: adminPrincipal.handle,
          authMethod: 'session',
        },
      },
    );
    await waitFor(
      () => aliceConn.taskFrames().some((f) => f.type === 'project.authority_changed'),
      10_000,
      'Alice cross-pod project.authority_changed frame',
    );

    // Brief settle window to confirm zero delayed leaks reach isolated/null sockets.
    await new Promise((r) => setTimeout(r, 100));

    // Sibling-isolated Bob and null-principal legacy socket received ZERO frames across ALL events.
    expect(bobConn.taskFrames()).toEqual([]);
    expect(nullConn.taskFrames()).toEqual([]);

    // Cara never saw private alpha task IDs/titles or alpha's project.authority_changed.
    const caraSerialized = JSON.stringify(caraConn.taskFrames());
    expect(caraSerialized).not.toContain(blocker.id);
    expect(caraSerialized).not.toContain(blockerTitle);
    expect(caraSerialized).not.toContain(primary.id);
    expect(caraSerialized).not.toContain(primaryTitle);
    expect(caraConn.taskFrames().some((f) => f.type === 'project.authority_changed')).toBe(false);

    // Every NOTIFY payload sent over PG16 stayed <= 1,024 B and contained no full task objects.
    expect(monitorPayloads.length).toBeGreaterThanOrEqual(6);
    for (const raw of monitorPayloads) {
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_REALTIME_ENVELOPE_BYTES);
      const parsed = JSON.parse(raw);
      expect(parsed).not.toHaveProperty('task');
      expect(parsed).not.toHaveProperty('tasks');
    }
    const allMonitorText = monitorPayloads.join('\n');
    expect(allMonitorText).not.toContain(blockerTitle);
    expect(allMonitorText).not.toContain(primaryTitle);
  });

  // Owner ruling E988 (W135 = B, card e2362ec9): past 100 pre-delete readers the
  // id-less refetch frame goes only to sockets whose principal can read the
  // deleted Task's Project. A socket that holds tasks:read but cannot read the
  // Project gets nothing; a Project reader gets `{ type: 'task.deleted' }` with
  // no id. Every pod runs the real pre-delete query and real authorization.
  it('past 100 pre-delete readers, sends the id-less cross-pod refetch only to Project readers (E988)', async () => {
    const gammaRes = await pool.query(
      `INSERT INTO projects (name, status, visibility, owner_principal_id)
       VALUES ($1, 'active', 'private', $2)
       RETURNING id`,
      [`gamma-wide-${tag()}`, alicePrincipal.id],
    );
    const gammaProjectId = String(gammaRes.rows[0].id);

    // 101 extra Project readers: with Alice (owner) and the admin, 103 readers > 100.
    const readerTag = tag();
    const readersRes = await pool.query(
      `INSERT INTO principals (kind, handle, display_name, status, role)
       SELECT 'human', 'k8s-reader-' || $1::text || '-' || g, 'k8s-reader-' || $1::text || '-' || g, 'active', 'user'
         FROM generate_series(1, 101) AS g
       RETURNING id`,
      [readerTag],
    );
    const readerIds: string[] = readersRes.rows.map((row: { id: string }) => String(row.id));
    expect(readerIds).toHaveLength(101);
    for (const id of readerIds) suitePrincipalIds.add(id);
    await pool.query(
      `INSERT INTO grants (grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id)
       SELECT 'principal', reader, 'project', $2, 'read', $3
         FROM unnest($1::uuid[]) AS reader`,
      [readerIds, gammaProjectId, adminPrincipal.id],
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

    try {
      // Fresh sockets on Pod B only. Cara holds tasks:read (viewer) but cannot read gamma.
      const [aliceConn, caraConn, bobConn] = await Promise.all([
        openWsClient(portB, { Cookie: `${SESSION_COOKIE_NAME}=${aliceSession}` }),
        openWsClient(portB, { Cookie: `${SESSION_COOKIE_NAME}=${caraSession}` }),
        openWsClient(portB, { Cookie: `${SESSION_COOKIE_NAME}=${bobSession}` }),
      ]);

      const wideTask = await taskManagerA.createTask(
        { title: `Gamma Wide Task ${tag()}`, status: 'todo', project: gammaProjectId },
        aliceActor,
        async (identifier: string) => identifier,
      );
      await waitFor(
        () => aliceConn.taskFrames().some((f) => f.type === 'task.created' && f.task?.id === wideTask.id),
        10_000,
        'Alice cross-pod task.created frame for the gamma Task',
      );

      const notifyStart = monitorPayloads.length;
      await taskManagerA.deleteTask(wideTask.id, aliceActor);

      // The Project reader gets the id-less refetch.
      await waitFor(
        () => aliceConn.taskFrames().some((f) => f.type === 'task.deleted'),
        10_000,
        'Alice id-less cross-pod task.deleted refetch',
      );
      const aliceDeleted = aliceConn.taskFrames().filter((f) => f.type === 'task.deleted');
      expect(aliceDeleted).toEqual([{ type: 'task.deleted' }]);

      // Settle, then: the non-reader sockets got nothing at all from the delete.
      await new Promise((r) => setTimeout(r, 300));
      expect(caraConn.taskFrames()).toEqual([]);
      expect(bobConn.taskFrames()).toEqual([]);

      // The over-budget envelope names the Project and never the Task.
      const overBudget = monitorPayloads.slice(notifyStart)
        .map((raw) => JSON.parse(raw))
        .filter((env) => env.kind === 'task.deleted');
      expect(overBudget).toEqual([
        { v: 1, pod: transportA.podId, kind: 'task.deleted', principals: null, projectId: gammaProjectId },
      ]);
      for (const raw of monitorPayloads.slice(notifyStart)) {
        expect(raw).not.toContain(wideTask.id);
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_REALTIME_ENVELOPE_BYTES);
      }
    } finally {
      // Leave no active principals behind for later steps that share this database.
      await pool.query(`UPDATE principals SET status = 'disabled' WHERE id = ANY($1::uuid[])`, [readerIds]);
      for (const id of readerIds) suitePrincipalIds.delete(id);
    }
  });

  it('serializes concurrent runMigrations() calls via PG session advisory lock and releases in finally', async () => {
    const holder = await poolA.connect();
    let runnerSettled = false;
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [MIGRATIONS_ADVISORY_LOCK_KEY]);

      const runnerPromise = runMigrations(false, poolB as any).then(() => {
        runnerSettled = true;
      });

      // Confirm Pod B is genuinely blocked on the advisory lock held by `holder`.
      await waitFor(async () => {
        const locks = await pool.query(
          `SELECT COUNT(*)::int AS waiters
             FROM pg_locks
            WHERE locktype = 'advisory'
              AND granted = FALSE`,
        );
        return Number(locks.rows[0]?.waiters ?? 0) >= 1;
      }, 5_000, 'advisory lock waiter in pg_locks');

      expect(runnerSettled).toBe(false);

      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [MIGRATIONS_ADVISORY_LOCK_KEY]);
      await runnerPromise;
      expect(runnerSettled).toBe(true);
    } finally {
      holder.release();
    }

    // Two concurrent runs without manual lock succeed cleanly and leave 0 lingering advisory locks.
    await Promise.all([runMigrations(false, poolA as any), runMigrations(false, poolB as any)]);
    const remaining = await pool.query(
      `SELECT COUNT(*)::int AS held
         FROM pg_locks
        WHERE locktype = 'advisory'
          AND pid <> pg_backend_pid()`,
    );
    expect(Number(remaining.rows[0]?.held ?? 0)).toBe(0);
  });
});
