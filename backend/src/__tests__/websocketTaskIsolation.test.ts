/**
 * WS-ACTOR-ISOLATION (`016bf025`) — Principal-scoped WebSocket task delivery.
 *
 * Drives the REAL `WebSocketService` over a real `http.Server` and real `ws`
 * clients, wired through `wireTaskWebSocketEvents`, the real
 * `AuthorizationService` (`authorizeRoute` + `authorizeResource`),
 * `AuthorizationRepository.mapResource`, `requiredScopeFor`, `scopesForRole`,
 * and `TaskManagerDB.deleteTask` against a stateful transactional store where
 * `DELETE FROM tasks WHERE id = $1` physically removes the task before
 * `afterCommit` fires.
 *
 * Security invariants proven:
 *  1. Route ceiling mirrors `GET /tasks` (`tasks:read`, never `root` or
 *     `authenticated`), admitting `user`/`viewer` accounts while refusing
 *     unscoped roles (`SCOPE_CEILING`).
 *  2. An isolated group-admitted principal (`team-siblings`, `0` shared
 *     projects) receives `0` frames across unshared `task.created`, primary
 *     `task.updated`, dependent-cascade `task.updated`, blocker-cascade
 *     `task.updated`, `tasks.updated`, `task.archived`, and `task.deleted`.
 *  3. Cross-project unreadable `blockingTasks`, `dependentTasks`, and
 *     `dependsOn` entries are stripped per recipient while preserving accurate
 *     `blocked` state (`true` when blocked by an unreadable task, `false` once
 *     that blocker completes).
 *  4. Null-principal legacy tokens, group tokens, missing-`tasks:read` sockets,
 *     disabled principals, expired JWTs, and mid-connection revoked login
 *     sessions receive `0` task frames, and `wsService.broadcast` refuses all
 *     `task.*` / `tasks.*` frames.
 *  5. Authorized owners and shared-project members receive all live updates
 *     accurately, including post-commit `task.deleted` resolved pre-delete.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';
import jwt from 'jsonwebtoken';
import { WebSocket } from 'ws';
import type { Pool, PoolClient } from 'pg';

const sessionResolve = jest.fn();
const getPrincipalById = jest.fn();
const verifyActiveDashboardToken = jest.fn();

jest.mock('../services/LoginSessionService', () => ({
  SESSION_COOKIE_NAME: 'relayhall_session',
  loginSessionService: {
    resolve: (...args: unknown[]) => sessionResolve(...args),
  },
}));

jest.mock('../services/PrincipalService', () => ({
  principalService: {
    getPrincipalById: (...args: unknown[]) => getPrincipalById(...args),
    getPrincipalByIdStrict: (...args: unknown[]) => getPrincipalById(...args),
  },
}));

jest.mock('../utils/dashboardToken', () => ({
  verifyActiveDashboardToken: (...args: unknown[]) => verifyActiveDashboardToken(...args),
}));

jest.mock('../services/LifecyclePolicyService', () => ({
  lifecyclePolicyService: {
    evaluate: jest.fn(async () => undefined),
  },
}));

jest.mock('../services/FeedEventService', () => ({
  feedEventService: {
    emit: jest.fn(async () => undefined),
  },
}));

jest.mock('../services/AccessVehicleService', () => ({
  accessVehicleService: {
    detach: jest.fn(async () => undefined),
  },
}));

jest.mock('../services/AuditService', () => ({
  auditService: {
    record: jest.fn(async () => ({ id: '00000000-0000-4000-8000-000000000999' })),
  },
}));

import {
  TASK_STREAM_MIRRORED_PATH,
  WebSocketService,
  resolveWebSocketPrincipalActor,
  wireTaskWebSocketEvents,
  type TaskWebSocketWiringHandle,
} from '../services/websocket';
import {
  authorizationService,
  type AuthorizationActor,
  type AuthorizationGrant,
} from '../services/AuthorizationService';
import { authorizationRepository, mapResource } from '../services/AuthorizationRepository';
import { TaskManagerDB } from '../services/TaskManagerDB';
import { requiredScopeFor } from '../utils/scopeMap';

// ─────────────────────────────────────────────────────────────────
// Generic test fixtures (zero estate handles or domains)
// ─────────────────────────────────────────────────────────────────

const PRINCIPALS = {
  alice: {
    id: '10000000-0000-4000-8000-000000000001',
    handle: 'alice',
    status: 'active',
    kind: 'human',
    role: 'user',
    parentPrincipalId: null,
    legacyIdentity: false,
  },
  caraShared: {
    id: '10000000-0000-4000-8000-000000000002',
    handle: 'cara',
    status: 'active',
    kind: 'human',
    role: 'viewer',
    parentPrincipalId: null,
    legacyIdentity: false,
  },
  bobIsolated: {
    // Admitted via `team-siblings` group with valid `user` (`tasks:read`) role,
    // but shares 0 projects and holds 0 grants on Alice's or Shared projects.
    id: '10000000-0000-4000-8000-000000000003',
    handle: 'bob',
    status: 'active',
    kind: 'human',
    role: 'user',
    parentPrincipalId: null,
    legacyIdentity: false,
  },
  eveUnscoped: {
    id: '10000000-0000-4000-8000-000000000004',
    handle: 'eve-unscoped',
    status: 'active',
    kind: 'human',
    role: 'unrecognized-idp-role',
    parentPrincipalId: null,
    legacyIdentity: false,
  },
  frankDisabled: {
    id: '10000000-0000-4000-8000-000000000005',
    handle: 'frank',
    status: 'active',
    kind: 'human',
    role: 'user',
    parentPrincipalId: null,
    legacyIdentity: false,
  },
  delegatedChild: {
    id: '10000000-0000-4000-8000-000000000006',
    handle: 'connector-worker',
    status: 'active',
    kind: 'service',
    role: 'service',
    parentPrincipalId: '10000000-0000-4000-8000-000000000001',
    legacyIdentity: false,
  },
  teamSiblingsGroup: {
    id: '10000000-0000-4000-8000-000000000007',
    handle: 'group:team-siblings',
    status: 'active',
    kind: 'group',
    role: null,
    parentPrincipalId: null,
    legacyIdentity: false,
  },
} as const;

const PROJECTS = {
  alphaPrivate: {
    id: '20000000-0000-4000-8000-000000000001',
    name: 'project-alpha',
    ownerPrincipalId: PRINCIPALS.alice.id,
    visibility: 'private' as const,
    status: 'active',
  },
  betaShared: {
    id: '20000000-0000-4000-8000-000000000002',
    name: 'project-beta-shared',
    ownerPrincipalId: PRINCIPALS.alice.id,
    visibility: 'private' as const,
    status: 'active',
  },
};

const TASK_IDS = {
  alphaPrimary: '30000000-0000-4000-8000-000000000001',
  alphaDependent: '30000000-0000-4000-8000-000000000002',
  alphaBlocker: '30000000-0000-4000-8000-000000000003',
  betaShared: '30000000-0000-4000-8000-000000000004',
  publicShared: '30000000-0000-4000-8000-000000000005',
};

interface StoredTask {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
  project?: string;
  ownerPrincipalId: string | null;
  creatorPrincipalId: string | null;
  accountOwnerPrincipalId: string | null;
  visibility: 'private' | 'shared' | 'public';
  restrictedAccess?: boolean;
  dependsOn: string[];
  updatedAt: string;
}

class InMemoryBoardStore {
  public principals = new Map<string, Record<string, any>>();
  public tasks = new Map<string, StoredTask>();
  public grantsByPrincipal = new Map<string, AuthorizationGrant[]>();
  public sessions = new Map<string, { sessionId: string; principalId: string; roleSnapshot: string | null }>();
  public failNextDeleteCommit = false;

  reset(): void {
    this.principals.clear();
    for (const p of Object.values(PRINCIPALS)) {
      this.principals.set(p.id, { ...p });
    }
    this.tasks.clear();
    this.grantsByPrincipal.clear();
    this.sessions.clear();
    this.failNextDeleteCommit = false;

    // Cara holds an explicit `project:read` grant on `project-beta-shared` ONLY.
    // Bob (`team-siblings` group-admitted account) holds 0 project/task grants.
    this.grantsByPrincipal.set(PRINCIPALS.caraShared.id, [
      {
        resourceType: 'project',
        resourceId: PROJECTS.betaShared.id,
        verb: 'read',
        expiresAt: null,
      },
    ]);

    this.sessions.set('sess-alice', {
      sessionId: 'sid-alice',
      principalId: PRINCIPALS.alice.id,
      roleSnapshot: null,
    });
    this.sessions.set('sess-cara', {
      sessionId: 'sid-cara',
      principalId: PRINCIPALS.caraShared.id,
      roleSnapshot: null,
    });
    this.sessions.set('sess-bob', {
      sessionId: 'sid-bob',
      principalId: PRINCIPALS.bobIsolated.id,
      roleSnapshot: null,
    });
    this.sessions.set('sess-eve', {
      sessionId: 'sid-eve',
      principalId: PRINCIPALS.eveUnscoped.id,
      roleSnapshot: null,
    });
    this.sessions.set('sess-frank', {
      sessionId: 'sid-frank',
      principalId: PRINCIPALS.frankDisabled.id,
      roleSnapshot: null,
    });
  }

  putTask(input: Partial<StoredTask> & { id: string; title: string }): StoredTask {
    const row: StoredTask = {
      id: input.id,
      title: input.title,
      status: input.status ?? 'todo',
      projectId: input.projectId !== undefined ? input.projectId : PROJECTS.alphaPrivate.id,
      project: input.project,
      ownerPrincipalId: input.ownerPrincipalId ?? PRINCIPALS.alice.id,
      creatorPrincipalId: input.creatorPrincipalId ?? PRINCIPALS.alice.id,
      accountOwnerPrincipalId: input.accountOwnerPrincipalId ?? PRINCIPALS.alice.id,
      visibility: input.visibility ?? 'private',
      restrictedAccess: input.restrictedAccess ?? false,
      dependsOn: [...(input.dependsOn ?? [])],
      updatedAt: input.updatedAt ?? '2026-11-18T00:00:00.000Z',
    };
    this.tasks.set(row.id.toLowerCase(), row);
    return row;
  }

  isTaskBlocked(taskId: string): boolean {
    const task = this.tasks.get(taskId.toLowerCase());
    if (!task) return false;
    return task.dependsOn.some((depId) => {
      const blocker = this.tasks.get(depId.toLowerCase());
      return Boolean(blocker && blocker.status !== 'completed' && blocker.status !== 'archived');
    });
  }

  getBlockingTasks(taskId: string): Array<{ id: string; title: string }> {
    const task = this.tasks.get(taskId.toLowerCase());
    if (!task) return [];
    const out: Array<{ id: string; title: string }> = [];
    for (const depId of task.dependsOn) {
      const blocker = this.tasks.get(depId.toLowerCase());
      if (blocker && blocker.status !== 'completed' && blocker.status !== 'archived') {
        out.push({ id: blocker.id, title: blocker.title });
      }
    }
    return out;
  }

  getDependentTasks(taskId: string): StoredTask[] {
    const normalized = taskId.toLowerCase();
    return [...this.tasks.values()].filter((candidate) =>
      candidate.dependsOn.some((depId) => depId.toLowerCase() === normalized),
    );
  }

  /**
   * Evaluate object-level task readability using the REAL `mapResource` and
   * `authorizationService.authorizeResource` over the live (or uncommitted
   * transaction) task map. Once `DELETE FROM tasks` runs in a transaction, the
   * task is absent from that transaction's view — so a post-delete check returns
   * an empty set and would starve authorized owners unless evaluated pre-delete.
   */
  authorizedTaskIds(
    actor: AuthorizationActor,
    ids: string[],
    txView?: Map<string, StoredTask>,
  ): Set<string> {
    const taskView = txView ?? this.tasks;
    const grants = actor.principalId ? (this.grantsByPrincipal.get(actor.principalId) ?? []) : [];
    const allowed = new Set<string>();
    for (const rawId of ids) {
      const id = String(rawId).toLowerCase();
      const task = taskView.get(id);
      if (!task) continue;
      const proj = task.projectId === PROJECTS.alphaPrivate.id
        ? PROJECTS.alphaPrivate
        : task.projectId === PROJECTS.betaShared.id
          ? PROJECTS.betaShared
          : null;
      const resource = mapResource('task', {
        id: task.id,
        owner_principal_id: task.ownerPrincipalId,
        creator_principal_id: task.creatorPrincipalId,
        account_owner_principal_id: task.accountOwnerPrincipalId,
        project_owner_principal_id: proj?.ownerPrincipalId ?? null,
        project_id: task.projectId,
        project_visibility: proj?.visibility ?? null,
        project_status: proj?.status ?? null,
        visibility: task.visibility,
        restricted_access: task.restrictedAccess ?? false,
        phase_restricted_access: false,
      });
      if (authorizationService.authorizeResource(actor, 'read', resource, grants).allowed) {
        allowed.add(task.id);
      }
    }
    return allowed;
  }

  /** Build a transactional `Pool` double that executes `DELETE FROM tasks` against a tx snapshot. */
  createTransactionalPool(): Pool {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const store = this;
    return {
      async connect(): Promise<PoolClient> {
        let txTasks: Map<string, StoredTask> | null = null;
        const client: Record<string, unknown> = {
          __txTasks: () => txTasks ?? store.tasks,
          query: jest.fn(async (sqlText: unknown, params?: any[]) => {
            const sql = String(sqlText).trim();
            if (sql === 'BEGIN') {
              txTasks = new Map(
                [...store.tasks.entries()].map(([k, v]) => [k, { ...v, dependsOn: [...v.dependsOn] }]),
              );
              return { rows: [], rowCount: 0 } as any;
            }
            if (sql === 'COMMIT') {
              if (store.failNextDeleteCommit) {
                store.failNextDeleteCommit = false;
                throw new Error('Simulated commit failure');
              }
              if (txTasks) {
                store.tasks = txTasks;
                txTasks = null;
              }
              return { rows: [], rowCount: 0 } as any;
            }
            if (sql === 'ROLLBACK') {
              txTasks = null;
              return { rows: [], rowCount: 0 } as any;
            }
            const activeMap = txTasks ?? store.tasks;
            if (sql.includes('FROM tasks WHERE id = $1 FOR UPDATE')) {
              const id = String(params?.[0] ?? '').toLowerCase();
              const found = activeMap.get(id);
              if (!found) return { rows: [], rowCount: 0 } as any;
              return {
                rows: [{
                  id: found.id,
                  status: found.status,
                  updated_at: found.updatedAt,
                  project_id: found.projectId,
                  owner_principal_id: found.ownerPrincipalId,
                }],
                rowCount: 1,
              } as any;
            }
            if (sql.startsWith('DELETE FROM tasks WHERE id = $1')) {
              const id = String(params?.[0] ?? '').toLowerCase();
              const existed = activeMap.delete(id);
              return { rows: [], rowCount: existed ? 1 : 0 } as any;
            }
            return { rows: [], rowCount: 0 } as any;
          }),
          release: jest.fn(),
        };
        return client as unknown as PoolClient;
      },
    } as unknown as Pool;
  }
}

describe('WS-ACTOR-ISOLATION: principal-scoped /ws task broadcasts', () => {
  const store = new InMemoryBoardStore();
  let server: http.Server;
  let port = 0;
  let wsService: WebSocketService;
  let taskManager: TaskManagerDB;
  let wiring: TaskWebSocketWiringHandle;
  const openedSockets: WebSocket[] = [];

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    wsService = new WebSocketService(server, '/ws');
    await new Promise<void>((resolve) => {
      server.listen(0, resolve);
    });
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RELAYHALL_SESSIONS = 'on';
    store.reset();

    sessionResolve.mockImplementation(async (token: string) => store.sessions.get(token));
    getPrincipalById.mockImplementation(async (id: string) => store.principals.get(id));
    verifyActiveDashboardToken.mockRejectedValue(new Error('invalid dashboard token'));

    taskManager = new TaskManagerDB(store.createTransactionalPool());
    jest.spyOn(taskManager, 'isTaskBlocked').mockImplementation(async (id: string) => store.isTaskBlocked(id));
    jest.spyOn(taskManager, 'getBlockingTasks').mockImplementation(async (id: string) => store.getBlockingTasks(id) as any);
    jest.spyOn(taskManager, 'getDependentTasks').mockImplementation(async (id: string) => store.getDependentTasks(id) as any);
    jest.spyOn(taskManager, 'getTask').mockImplementation(async (id: string) => (store.tasks.get(id.toLowerCase()) ?? null) as any);

    jest.spyOn(authorizationRepository, 'authorizedIds').mockImplementation(
      async (actor, type, ids, action, queryable) => {
        expect(type).toBe('task');
        expect(action).toBe('read');
        const txClient = queryable as ({ __txTasks?: () => Map<string, StoredTask> } | undefined);
        const txMap = typeof txClient?.__txTasks === 'function' ? txClient.__txTasks() : undefined;
        return store.authorizedTaskIds(actor, ids, txMap);
      },
    );

    // Call `wireTaskWebSocketEvents` with the exact two-field production shape `server.ts` uses
    // so every default binding (`resolveWebSocketPrincipalActor`, `authorizationService.authorizeRoute`,
    // `requiredScopeFor`, `authorizationRepository.authorizedIds`) is exercised directly.
    wiring = wireTaskWebSocketEvents({ wsService, taskManager });
  });

  afterEach(async () => {
    await wiring.flush();
    wiring.detach();
    await closeTrackedSockets();
    jest.restoreAllMocks();
    delete process.env.RELAYHALL_SESSIONS;
  });

  afterAll(async () => {
    await closeTrackedSockets();
    wsService.shutdown();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  async function closeTrackedSockets(): Promise<void> {
    const closing = openedSockets.splice(0, openedSockets.length).map((socket) => {
      if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 1000);
        timer.unref();
        socket.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          try {
            socket.close();
          } catch {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });
    await Promise.all(closing);
    const deadline = Date.now() + 3000;
    while (wsService.getClientCount() > 0 && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(wsService.getClientCount()).toBe(0);
  }

  async function openClient(
    headers: Record<string, string> = {},
    query = '',
  ): Promise<{ socket: WebSocket; taskFrames: () => any[]; allFrames: any[] }> {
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
    // Wait for initial `{ type: 'connected' }` frame so frame counts are deterministic.
    const deadline = Date.now() + 1000;
    while (allFrames.length === 0 && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return {
      socket,
      allFrames,
      taskFrames: () => allFrames.filter((f) => f.type !== 'connected' && f.type !== 'pong'),
    };
  }

  async function emitAndSettle(fn: () => Promise<unknown> | unknown): Promise<void> {
    await fn();
    await wiring.flush();
    // Allow loop-back TCP frames to land on `ws` client listeners.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  it('pins the stream route ceiling to tasks:read (never root or authenticated)', async () => {
    expect(TASK_STREAM_MIRRORED_PATH).toBe('/tasks');
    expect(requiredScopeFor('GET', TASK_STREAM_MIRRORED_PATH)).toBe('tasks:read');

    const aliceActor = await resolveWebSocketPrincipalActor(PRINCIPALS.alice.id, null);
    const caraActor = await resolveWebSocketPrincipalActor(PRINCIPALS.caraShared.id, null);
    const eveActor = await resolveWebSocketPrincipalActor(PRINCIPALS.eveUnscoped.id, null);
    const delegatedActor = await resolveWebSocketPrincipalActor(PRINCIPALS.delegatedChild.id, null);
    const groupActor = await resolveWebSocketPrincipalActor(PRINCIPALS.teamSiblingsGroup.id, null);

    expect(aliceActor).not.toBeNull();
    expect(caraActor).not.toBeNull();
    expect(eveActor).not.toBeNull();
    // Delegated child principals and Group principals must fail closed (`null`).
    expect(delegatedActor).toBeNull();
    expect(groupActor).toBeNull();

    expect(authorizationService.authorizeRoute(aliceActor!, requiredScopeFor('GET', TASK_STREAM_MIRRORED_PATH)).allowed).toBe(true);
    expect(authorizationService.authorizeRoute(caraActor!, requiredScopeFor('GET', TASK_STREAM_MIRRORED_PATH)).allowed).toBe(true);
    expect(authorizationService.authorizeRoute(eveActor!, requiredScopeFor('GET', TASK_STREAM_MIRRORED_PATH))).toEqual({
      allowed: false,
      denial: 'SCOPE_CEILING',
    });
  });

  it('delivers ZERO frames to an isolated group-admitted principal across all 5 task events and both cascades', async () => {
    const blocker = store.putTask({
      id: TASK_IDS.alphaBlocker,
      title: 'Alpha blocker work item',
      status: 'in-progress',
      projectId: PROJECTS.alphaPrivate.id,
    });
    const primary = store.putTask({
      id: TASK_IDS.alphaPrimary,
      title: 'Alpha confidential roadmap task',
      status: 'todo',
      projectId: PROJECTS.alphaPrivate.id,
      dependsOn: [blocker.id],
    });
    const dependent = store.putTask({
      id: TASK_IDS.alphaDependent,
      title: 'Alpha downstream milestone',
      status: 'todo',
      projectId: PROJECTS.alphaPrivate.id,
      dependsOn: [primary.id],
    });

    const [aliceConn, bobIsolatedConn] = await Promise.all([
      openClient({ Cookie: 'relayhall_session=sess-alice' }),
      openClient({ Cookie: 'relayhall_session=sess-bob' }),
    ]);

    expect(wsService.connectedPrincipalIds().sort()).toEqual([
      PRINCIPALS.alice.id,
      PRINCIPALS.bobIsolated.id,
    ].sort());

    // 1. task.created on unshared project-alpha
    await emitAndSettle(() => taskManager.emit('task.created', primary));
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(aliceConn.taskFrames()).toHaveLength(1);
    expect(aliceConn.taskFrames()[0]).toMatchObject({
      type: 'task.created',
      task: {
        id: primary.id,
        blocked: true,
        blockingTasks: [{ id: blocker.id, title: blocker.title }],
        dependentTasks: [{ id: dependent.id, title: dependent.title }],
      },
    });

    // 2. task.updated on primary -> triggers BOTH dependent cascade (alphaDependent)
    //    AND blocker cascade (alphaBlocker): 3 frames to Alice, 0 frames to Bob.
    await emitAndSettle(() => taskManager.emit('task.updated', primary));
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(aliceConn.taskFrames().filter((f) => f.type === 'task.updated').map((f) => f.task.id)).toEqual([
      primary.id,
      dependent.id,
      blocker.id,
    ]);

    // 3. tasks.updated bulk refresh containing only unshared tasks -> payload-free to Alice, 0 frames to Bob.
    await emitAndSettle(() => taskManager.emit('tasks.updated', [blocker, primary, dependent]));
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    const aliceBulk = aliceConn.taskFrames().find((f) => f.type === 'tasks.updated');
    expect(aliceBulk).toEqual({ type: 'tasks.updated' });
    expect(aliceBulk).not.toHaveProperty('tasks');

    // 4. task.archived on unshared task -> 0 frames to Bob.
    primary.status = 'archived';
    await emitAndSettle(() => taskManager.emit('task.archived', primary.id));
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(aliceConn.taskFrames()).toContainEqual({ type: 'task.archived', id: primary.id });

    // 5. task.deleted via REAL TaskManagerDB.deleteTask (pre-delete snapshot before DELETE) -> 0 frames to Bob, 1 to Alice.
    await emitAndSettle(() =>
      taskManager.deleteTask(primary.id, { principalId: PRINCIPALS.alice.id, handle: 'alice' }),
    );
    expect(store.tasks.has(primary.id)).toBe(false);
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(aliceConn.taskFrames()).toContainEqual({ type: 'task.deleted', id: primary.id });

    // 6. Direct `task.deleted` fallback (without pre-delete snapshot):
    //    - Already-deleted ID resolves to empty `authorizedIds` -> 0 frames to everyone;
    //    - Existing unshared `blocker` -> 1 frame to Alice, 0 frames to isolated Bob.
    const aliceCountBeforeFallback = aliceConn.taskFrames().length;
    await emitAndSettle(() => taskManager.emit('task.deleted', primary.id));
    expect(aliceConn.taskFrames()).toHaveLength(aliceCountBeforeFallback);
    expect(bobIsolatedConn.taskFrames()).toEqual([]);

    await emitAndSettle(() => taskManager.emit('task.deleted', blocker.id));
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(aliceConn.taskFrames()).toContainEqual({ type: 'task.deleted', id: blocker.id });
  });

  it('strips cross-project unreadable blockingTasks, dependentTasks, and dependsOn while keeping blocked accurate', async () => {
    const privateBlocker = store.putTask({
      id: TASK_IDS.alphaBlocker,
      title: 'Confidential security audit blocker',
      status: 'in-progress',
      projectId: PROJECTS.alphaPrivate.id,
    });
    const sharedTask = store.putTask({
      id: TASK_IDS.betaShared,
      title: 'Shared release checklist',
      status: 'todo',
      projectId: PROJECTS.betaShared.id,
      dependsOn: [privateBlocker.id],
    });
    const privateDependent = store.putTask({
      id: TASK_IDS.alphaDependent,
      title: 'Confidential follow-up deployment',
      status: 'todo',
      projectId: PROJECTS.alphaPrivate.id,
      dependsOn: [sharedTask.id],
    });

    const [aliceConn, caraSharedConn, bobIsolatedConn] = await Promise.all([
      openClient({ Cookie: 'relayhall_session=sess-alice' }),
      openClient({ Cookie: 'relayhall_session=sess-cara' }),
      openClient({ Cookie: 'relayhall_session=sess-bob' }),
    ]);

    // Emit task.created for sharedTask:
    // - Alice sees full blockingTasks + dependentTasks + dependsOn;
    // - Cara sees sharedTask with blocked=true, but ZERO private IDs/titles;
    // - Bob sees ZERO frames.
    await emitAndSettle(() => taskManager.emit('task.created', sharedTask));

    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(aliceConn.taskFrames()).toHaveLength(1);
    expect(aliceConn.taskFrames()[0].task).toMatchObject({
      id: sharedTask.id,
      blocked: true,
      blockingTasks: [{ id: privateBlocker.id, title: privateBlocker.title }],
      dependentTasks: [{ id: privateDependent.id, title: privateDependent.title }],
      dependsOn: [privateBlocker.id],
    });

    expect(caraSharedConn.taskFrames()).toHaveLength(1);
    expect(caraSharedConn.taskFrames()[0]).toMatchObject({
      type: 'task.created',
      task: {
        id: sharedTask.id,
        title: sharedTask.title,
        blocked: true,
        blockingTasks: [],
        dependentTasks: [],
        dependsOn: [],
      },
    });

    // Now Alice completes `privateBlocker` and `task.updated(privateBlocker)` fires:
    // - Cara must NOT receive `privateBlocker` itself, MUST receive the cascade
    //   `task.updated` for `sharedTask` with `blocked: false` and stripped edges.
    privateBlocker.status = 'completed';
    await emitAndSettle(() => taskManager.emit('task.updated', privateBlocker));

    expect(bobIsolatedConn.taskFrames()).toEqual([]);
    expect(caraSharedConn.taskFrames()).toHaveLength(2);
    expect(caraSharedConn.taskFrames()[1]).toMatchObject({
      type: 'task.updated',
      task: {
        id: sharedTask.id,
        blocked: false,
        blockingTasks: [],
        dependentTasks: [],
        dependsOn: [],
      },
    });

    // Now `privateDependent` updates (blocker cascade touches `sharedTask`):
    // - Cara receives ONLY `sharedTask` with `dependentTasks: []`, never `privateDependent`.
    await emitAndSettle(() => taskManager.emit('task.updated', privateDependent));
    expect(caraSharedConn.taskFrames()).toHaveLength(3);
    expect(caraSharedConn.taskFrames()[2]).toMatchObject({
      type: 'task.updated',
      task: {
        id: sharedTask.id,
        blockingTasks: [],
        dependentTasks: [],
        dependsOn: [],
      },
    });

    // Bulk `tasks.updated` with mixed private + shared tasks delivers payload-free invalidation to Cara (zero private IDs/titles).
    await emitAndSettle(() =>
      taskManager.emit('tasks.updated', [privateBlocker, sharedTask, privateDependent]),
    );
    const caraBulk = caraSharedConn.taskFrames().find((f) => f.type === 'tasks.updated');
    expect(caraBulk).toEqual({ type: 'tasks.updated' });
    expect(caraBulk).not.toHaveProperty('tasks');

    const serializedCaraWire = JSON.stringify(caraSharedConn.taskFrames());
    expect(serializedCaraWire).not.toContain(privateBlocker.id);
    expect(serializedCaraWire).not.toContain(privateBlocker.title);
    expect(serializedCaraWire).not.toContain(privateDependent.id);
    expect(serializedCaraWire).not.toContain(privateDependent.title);

    // Shared member Cara also receives `task.deleted` when `sharedTask` is deleted, while Bob gets 0.
    await emitAndSettle(() =>
      taskManager.deleteTask(sharedTask.id, { principalId: PRINCIPALS.alice.id, handle: 'alice' }),
    );
    expect(caraSharedConn.taskFrames()).toContainEqual({ type: 'task.deleted', id: sharedTask.id });
    expect(bobIsolatedConn.taskFrames()).toEqual([]);
  });

  it('delivers ZERO frames to null-principal, unscoped, disabled, expired-JWT, and revoked-session sockets', async () => {
    const publicTask = store.putTask({
      id: TASK_IDS.publicShared,
      title: 'Publicly visible workspace announcement',
      status: 'todo',
      projectId: PROJECTS.betaShared.id,
      visibility: 'public',
    });

    const expiringJwt = jwt.sign(
      { v: 2, sub: PRINCIPALS.caraShared.id, handle: 'cara', kind: 'human', exp: Math.floor(Date.now() / 1000) + 60 },
      'unit-test-secret',
    );
    const alreadyExpiredJwt = jwt.sign(
      { v: 2, sub: PRINCIPALS.caraShared.id, handle: 'cara', kind: 'human', exp: Math.floor(Date.now() / 1000) - 30 },
      'unit-test-secret',
    );

    verifyActiveDashboardToken.mockImplementation(async (token: string) => {
      if (token === 'legacy-break-glass') return { userId: 'legacy_operator' };
      if (token === 'group-token') {
        return { userId: 'group:team-siblings', principalId: PRINCIPALS.teamSiblingsGroup.id, kind: 'group' };
      }
      if (token === expiringJwt || token === alreadyExpiredJwt) {
        return { userId: 'cara', principalId: PRINCIPALS.caraShared.id, kind: 'human' };
      }
      throw new Error('bad token');
    });

    // Group principal upgrade must be rejected outright with 401.
    const groupStatus = await new Promise<string>((resolve) => {
      const sock = new WebSocket(`ws://127.0.0.1:${port}/ws?token=group-token`);
      sock.on('unexpected-response', (_req, res) => {
        res.resume();
        resolve(String(res.statusCode));
      });
      sock.on('open', () => {
        sock.close();
        resolve('open');
      });
      sock.on('error', () => resolve('error'));
    });
    expect(groupStatus).toBe('401');

    // Add a second session for Alice that will stay live when `sess-alice-revoked` is revoked.
    store.sessions.set('sess-alice-revoked', {
      sessionId: 'sid-alice-revoked',
      principalId: PRINCIPALS.alice.id,
      roleSnapshot: null,
    });
    // And a session whose `roleSnapshot` narrows scopes to `[]` (missing `tasks:read`).
    store.sessions.set('sess-cara-narrowed', {
      sessionId: 'sid-cara-narrowed',
      principalId: PRINCIPALS.caraShared.id,
      roleSnapshot: 'unrecognized-session-role',
    });

    const [
      nullPrincipalConn,
      unscopedRoleConn,
      narrowedSessionConn,
      disabledPrincipalConn,
      revokedSessionConn,
      liveAliceSessionConn,
      expiredJwtConn,
      liveJwtConn,
    ] = await Promise.all([
      openClient({}, '?token=legacy-break-glass'),
      openClient({ Cookie: 'relayhall_session=sess-eve' }),
      openClient({ Cookie: 'relayhall_session=sess-cara-narrowed' }),
      openClient({ Cookie: 'relayhall_session=sess-frank' }),
      openClient({ Cookie: 'relayhall_session=sess-alice-revoked' }),
      openClient({ Cookie: 'relayhall_session=sess-alice' }),
      openClient({}, `?token=${encodeURIComponent(alreadyExpiredJwt)}`),
      openClient({}, `?token=${encodeURIComponent(expiringJwt)}`),
    ]);

    // Legacy null-principal socket must NOT appear in connectedPrincipalIds.
    expect(wsService.connectedPrincipalIds()).not.toContain(null);
    expect(wsService.connectedPrincipalIds()).not.toContain('');

    // Mid-connection state transitions BEFORE task emission:
    // 1. Revoke `sess-alice-revoked` while `sess-alice` stays live;
    // 2. Disable `frank` in `principals`.
    store.sessions.delete('sess-alice-revoked');
    store.principals.set(PRINCIPALS.frankDisabled.id, {
      ...PRINCIPALS.frankDisabled,
      status: 'disabled',
    });

    // Blind `wsService.broadcast` must also refuse any `task.*` / `tasks.*` payload.
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      wsService.broadcast({ type: 'task.created', task: publicTask });
      wsService.broadcast({ type: 'tasks.updated', tasks: [publicTask] });
    } finally {
      errSpy.mockRestore();
    }

    await emitAndSettle(() => taskManager.emit('task.created', publicTask));
    await emitAndSettle(() => taskManager.emit('task.updated', publicTask));
    await emitAndSettle(() => taskManager.emit('tasks.updated', [publicTask]));
    await emitAndSettle(() => taskManager.emit('task.archived', publicTask.id));
    await emitAndSettle(() =>
      taskManager.deleteTask(publicTask.id, { principalId: PRINCIPALS.alice.id, handle: 'alice' }),
    );

    expect(nullPrincipalConn.taskFrames()).toEqual([]);
    expect(unscopedRoleConn.taskFrames()).toEqual([]);
    expect(narrowedSessionConn.taskFrames()).toEqual([]);
    expect(disabledPrincipalConn.taskFrames()).toEqual([]);
    expect(revokedSessionConn.taskFrames()).toEqual([]);
    expect(expiredJwtConn.taskFrames()).toEqual([]);

    // Meanwhile, both authorized live sockets (Alice's live session & Cara's live JWT) received all 5 events!
    expect(liveAliceSessionConn.taskFrames().map((f) => f.type)).toEqual([
      'task.created',
      'task.updated',
      'tasks.updated',
      'task.archived',
      'task.deleted',
    ]);
    expect(liveJwtConn.taskFrames().map((f) => f.type)).toEqual([
      'task.created',
      'task.updated',
      'tasks.updated',
      'task.archived',
      'task.deleted',
    ]);
  });

  it('skips actor and repository lookups when zero authenticated principals are connected, and emits nothing on rolled-back delete', async () => {
    const task = store.putTask({
      id: TASK_IDS.alphaPrimary,
      title: 'No-listener task',
      status: 'todo',
      projectId: PROJECTS.alphaPrivate.id,
    });

    // Only a null-principal socket is open -> `connectedPrincipalIds()` is empty.
    verifyActiveDashboardToken.mockResolvedValue({ userId: 'legacy_operator' });
    const legacyConn = await openClient({}, '?token=legacy');
    expect(wsService.connectedPrincipalIds()).toEqual([]);

    getPrincipalById.mockClear();
    await emitAndSettle(() => taskManager.emit('task.created', task));
    await emitAndSettle(() => taskManager.emit('task.updated', task));
    await emitAndSettle(() => taskManager.emit('tasks.updated', [task]));
    await emitAndSettle(() => taskManager.emit('task.archived', task.id));
    expect(getPrincipalById).not.toHaveBeenCalled();
    expect(legacyConn.taskFrames()).toEqual([]);

    // Now connect Alice ( across two concurrent browser tabs to also pin deduplication )
    // and force `COMMIT` to fail in `deleteTask`: no `task.deleted` frame may escape.
    store.sessions.set('sess-alice-tab2', {
      sessionId: 'sid-alice-tab2',
      principalId: PRINCIPALS.alice.id,
      roleSnapshot: null,
    });
    const [aliceConn, aliceTab2Conn] = await Promise.all([
      openClient({ Cookie: 'relayhall_session=sess-alice' }),
      openClient({ Cookie: 'relayhall_session=sess-alice-tab2' }),
    ]);
    expect(wsService.connectedPrincipalIds()).toEqual([PRINCIPALS.alice.id]);

    await emitAndSettle(() => taskManager.emit('task.created', task));
    expect(aliceConn.taskFrames()).toHaveLength(1);
    expect(aliceTab2Conn.taskFrames()).toHaveLength(1);
    expect(legacyConn.taskFrames()).toEqual([]);

    store.failNextDeleteCommit = true;
    await expect(
      taskManager.deleteTask(task.id, { principalId: PRINCIPALS.alice.id, handle: 'alice' }),
    ).rejects.toThrow('Simulated commit failure');
    await wiring.flush();
    expect(aliceConn.taskFrames()).toHaveLength(1);
    expect(aliceTab2Conn.taskFrames()).toHaveLength(1);
    expect(store.tasks.has(task.id)).toBe(true);
  });

  it('pins server.ts and TaskManagerDB.ts wiring so production cannot bypass principal-scoped delivery', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    expect(serverSource).not.toContain('wsService.broadcast(');
    expect(serverSource).not.toMatch(/taskManager\.on\(/);
    expect(serverSource).toContain('wireTaskWebSocketEvents({ wsService, taskManager });');

    const taskManagerSource = fs.readFileSync(
      path.join(__dirname, '..', 'services', 'TaskManagerDB.ts'),
      'utf8',
    );
    const preDeleteIdx = taskManagerSource.indexOf('this.preDeleteReadersResolver(id, client)');
    const detachIdx = taskManagerSource.indexOf('accessVehicleService.detach(client, id', preDeleteIdx);
    const deleteSqlIdx = taskManagerSource.indexOf("DELETE FROM tasks WHERE id = $1", detachIdx);
    expect(preDeleteIdx).toBeGreaterThan(-1);
    expect(detachIdx).toBeGreaterThan(preDeleteIdx);
    expect(deleteSqlIdx).toBeGreaterThan(detachIdx);
  });
});
