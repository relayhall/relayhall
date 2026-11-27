import { WebSocketServer, WebSocket } from 'ws';
import { Server, IncomingMessage } from 'http';
import jwt from 'jsonwebtoken';
import type { PoolClient } from 'pg';
import { verifyActiveDashboardToken } from '../utils/dashboardToken';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { readCookie } from '../utils/cookies';
import { isFlagOn, FLAG_SESSIONS } from '../utils/featureFlags';
import { SESSION_COOKIE_NAME } from './LoginSessionService';
import { resolveActiveLoginSession, SessionAuthenticationUnavailableError } from './sessionAuthentication';
import { authorizationService, type AuthorizationActor, type AuthorizationDecision } from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import { principalService, type Principal } from './PrincipalService';
import { requiredScopeFor, type RequiredScope } from '../utils/scopeMap';
import { scopesForRole } from '../utils/identityScopes';
import { resolveActorRole } from '../utils/taskAutomationRole';
import {
  REALTIME_CHANNEL,
  type RealtimeEnvelope,
  type RealtimeTransport,
  chunkPrincipalsForEnvelope,
  chunkTaskIdsForEnvelope,
  getRealtimeTransport,
  publishProjectAuthorityChanged,
} from './realtimeTransport';

/**
 * Mounted route path mirrored by the `/ws` task event stream.
 * Express mounts the tasks router at `/tasks` (without `/api`), so
 * `requiredScopeFor('GET', TASK_STREAM_MIRRORED_PATH)` resolves to `'tasks:read'`.
 */
export const TASK_STREAM_MIRRORED_PATH = '/tasks';

type ClientAuthSource =
  | { kind: 'session'; sessionToken: string }
  | { kind: 'token'; token: string };

export interface LivePrincipalSocket {
  socket: WebSocket;
  sessionRole: string | null;
}

/**
 * SS-W1: authenticate the upgrade from the login-session cookie.
 *
 * The stream URL carries `?token=` read from localStorage, which a session
 * user does not have — so every Account that signed in the new way got an
 * unauthenticated upgrade and no live updates at all. An upgrade request is
 * same-origin and carries cookies, so the same predicate the REST ingress
 * uses works here unchanged: live row, un-idled, unrevoked, active principal.
 */
async function sessionAuthenticatesUpgrade(
  cookieHeader: string | undefined,
): Promise<{ principalId: string; sessionToken: string } | null> {
  if (!isFlagOn(FLAG_SESSIONS)) return null;
  const sessionToken = readCookie(cookieHeader, SESSION_COOKIE_NAME);
  if (!sessionToken) return null;
  const resolved = await resolveActiveLoginSession(sessionToken);
  if (!resolved || resolved.principal.handle.startsWith('group:')) return null;
  return { principalId: resolved.principal.id, sessionToken };
}

function isTaskStreamEvent(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const type = (data as { type?: unknown }).type;
  return typeof type === 'string' && (type === 'tasks.updated' || type.startsWith('task.'));
}

function isJwtExpired(token: string): boolean {
  try {
    const decoded = jwt.decode(token);
    if (decoded && typeof decoded === 'object' && typeof (decoded as jwt.JwtPayload).exp === 'number') {
      return (decoded as jwt.JwtPayload).exp! * 1000 <= Date.now();
    }
    return false;
  } catch {
    return false;
  }
}

export class WebSocketService {
  private wss: WebSocketServer;
  private clients: Set<WebSocket> = new Set();
  private readonly principalForClient = new WeakMap<WebSocket, string>();
  private readonly authSourceForClient = new WeakMap<WebSocket, ClientAuthSource>();

  constructor(server: Server, path: string = '/ws') {
    this.wss = new WebSocketServer({ noServer: true });

    // Handle the upgrade manually so each service owns exactly one path
    server.on('upgrade', async (request, socket, head) => {
      const url = new URL(request.url || '', `http://${request.headers.host}`);
      if (url.pathname !== path) return; // Let other upgrade handlers claim other paths

      const token = url.searchParams.get('token');
      let authenticated = false;
      let principalId: string | null = null;
      let authSource: ClientAuthSource | null = null;
      if (token) {
        try {
          // Legacy break-glass `{ userId }` tokens whose handle has no principal row
          // still authenticate the upgrade (`principalId = null`), but are never
          // recorded in `principalForClient` and therefore receive ZERO `task.*` or
          // `tasks.*` frames. Group handles (`group:*`, migration 146) never authenticate.
          const identity = await verifyActiveDashboardToken(token);
          if (identity.userId.startsWith('group:')) {
            authenticated = false;
          } else {
            principalId = identity.principalId ?? null;
            authenticated = true;
            if (principalId) {
              authSource = { kind: 'token', token };
            }
          }
        } catch {
          authenticated = false;
        }
      }
      if (!authenticated) {
        try {
          const sessionAuth = await sessionAuthenticatesUpgrade(request.headers.cookie);
          if (sessionAuth) {
            principalId = sessionAuth.principalId;
            authSource = { kind: 'session', sessionToken: sessionAuth.sessionToken };
            authenticated = true;
          }
        } catch (error) {
          const unavailable = error instanceof SessionAuthenticationUnavailableError;
          const errorId = logCaughtFailure(
            unavailable ? '[WebSocket] session authentication lookup unavailable:' : '[WebSocket] upgrade authentication failed:',
            unavailable ? error.cause : error,
          );
          socket.write(`HTTP/1.1 ${unavailable ? '503 Service Unavailable' : '500 Internal Server Error'}\r\nX-Error-Id: ${errorId}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
      }
      if (!authenticated) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.wss.emit('connection', ws, request, principalId, authSource);
      });
    });

    this.wss.on(
      'connection',
      (ws: WebSocket, _request: IncomingMessage, principalId: string | null, authSource?: ClientAuthSource | null) => {
        this.handleConnection(ws, principalId, authSource ?? null);
      },
    );

    console.log(`🔌 WebSocket server initialized on ${path}`);
  }

  // ─────────────────────────────────────────────────────────────────
  // Connection lifecycle
  // ─────────────────────────────────────────────────────────────────

  private handleConnection(ws: WebSocket, principalId: string | null, authSource: ClientAuthSource | null = null) {
    console.log('📡 Client connected');
    this.clients.add(ws);
    if (principalId) this.principalForClient.set(ws, principalId);
    if (principalId && authSource) this.authSourceForClient.set(ws, authSource);

    // Send initial connection confirmation
    ws.send(JSON.stringify({
      type: 'connected',
      timestamp: Date.now()
    }));

    // Heartbeat to keep connection alive
    const heartbeatInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, 30000); // Every 30 seconds

    // Handle pong responses
    ws.on('pong', () => {
      // Client is alive
    });

    // Handle messages from client
    ws.on('message', (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString());
        this.handleClientMessage(ws, message);
      } catch (error) {
        logCaughtFailure('[WebSocket] client message parse failed', error);
      }
    });

    // Handle disconnection
    ws.on('close', () => {
      console.log('📡 Client disconnected');
      this.clients.delete(ws);
      this.principalForClient.delete(ws);
      this.authSourceForClient.delete(ws);
      clearInterval(heartbeatInterval);
    });

    // Handle errors
    ws.on('error', (error: Error) => {
      logCaughtFailure('[WebSocket] connection failed', error);
      this.clients.delete(ws);
      this.principalForClient.delete(ws);
      this.authSourceForClient.delete(ws);
    });
  }

  private handleClientMessage(ws: WebSocket, message: any) {
    // Handle client requests
    if (message.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
    }
  }

  private evictClient(client: WebSocket, reason: string): void {
    this.principalForClient.delete(client);
    this.authSourceForClient.delete(client);
    this.clients.delete(client);
    try {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.close(1008, reason);
      }
    } catch (error) {
      logCaughtFailure('[WebSocket] revoked client close failed', error);
    }
  }

  /**
   * Deduplicated non-null authenticated principal IDs across currently open sockets.
   * Sockets without a bound `principalId` (e.g. legacy break-glass tokens) are excluded.
   */
  public connectedPrincipalIds(): string[] {
    const ids = new Set<string>();
    for (const client of this.clients) {
      if (client.readyState !== WebSocket.OPEN) {
        if (client.readyState === WebSocket.CLOSED) this.clients.delete(client);
        continue;
      }
      const principalId = this.principalForClient.get(client);
      if (principalId) ids.add(principalId);
    }
    return [...ids];
  }

  /**
   * Re-verify open sockets bound to `principalId`, evicting any socket whose login
   * session has been revoked/expired or whose JWT has expired while open.
   */
  public async liveSocketsForPrincipal(principalId: string): Promise<LivePrincipalSocket[]> {
    if (!principalId) return [];
    const live: LivePrincipalSocket[] = [];
    for (const client of [...this.clients]) {
      if (client.readyState !== WebSocket.OPEN) {
        if (client.readyState === WebSocket.CLOSED) this.clients.delete(client);
        continue;
      }
      const clientPrincipalId = this.principalForClient.get(client);
      if (!clientPrincipalId || clientPrincipalId !== principalId) continue;

      const source = this.authSourceForClient.get(client);
      if (source?.kind === 'session') {
        try {
          if (!isFlagOn(FLAG_SESSIONS)) {
            this.evictClient(client, 'Session authentication disabled');
            continue;
          }
          const resolved = await resolveActiveLoginSession(source.sessionToken);
          if (
            !resolved ||
            resolved.principal.id !== principalId ||
            resolved.principal.status !== 'active' ||
            resolved.principal.handle.startsWith('group:')
          ) {
            this.evictClient(client, 'Session expired or revoked');
            continue;
          }
          live.push({ socket: client, sessionRole: resolved.session.roleSnapshot ?? null });
        } catch (error) {
          logCaughtFailure('[WebSocket] live session revalidation failed', error);
          continue;
        }
      } else if (source?.kind === 'token') {
        if (isJwtExpired(source.token)) {
          this.evictClient(client, 'Token expired');
          continue;
        }
        live.push({ socket: client, sessionRole: null });
      } else {
        live.push({ socket: client, sessionRole: null });
      }
    }
    return live;
  }

  /**
   * Send a serialized frame to all currently open sockets bound to `principalId`.
   * Never delivers to null-principal or unauthenticated sockets.
   */
  public sendToPrincipal(principalId: string, data: unknown): void {
    if (!principalId) return;
    const message = JSON.stringify(data);
    for (const client of this.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const clientPrincipalId = this.principalForClient.get(client);
      if (!clientPrincipalId || clientPrincipalId !== principalId) continue;
      try {
        client.send(message);
      } catch (error) {
        logCaughtFailure('[WebSocket] targeted principal send failed', error);
      }
    }
  }

  /** Send a serialized frame to one specific open socket. */
  public sendToSocket(socket: WebSocket, data: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!this.principalForClient.get(socket)) return;
    try {
      socket.send(JSON.stringify(data));
    } catch (error) {
      logCaughtFailure('[WebSocket] targeted socket send failed', error);
    }
  }

  /**
   * Broadcast a non-task message to all connected clients.
   * Refuses `task.*` and `tasks.*` frames unconditionally so task data can never
   * bypass per-principal authorization filtering.
   */
  public broadcast(data: any) {
    if (isTaskStreamEvent(data)) {
      logCaughtFailure(
        '[WebSocket] refused un-scoped task broadcast',
        new Error('Task events must be delivered per authorized principal'),
      );
      return;
    }
    const message = JSON.stringify(data);
    let successCount = 0;
    let failCount = 0;

    this.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(message);
          successCount++;
        } catch (error) {
          logCaughtFailure('[WebSocket] client send failed', error);
          failCount++;
        }
      } else {
        // Remove dead clients
        this.clients.delete(client);
      }
    });

    // Log only if there are clients
    if (successCount > 0 || failCount > 0) {
      console.log(`📤 Broadcast: ${successCount} sent, ${failCount} failed, ${this.clients.size} total clients`);
    }
  }

  /** The payload contains no Project or Account identifiers. */
  public broadcastToPrincipals(principalIds: Array<string | null>, data: { type: string }): void {
    const recipients = new Set(principalIds.filter((id): id is string => !!id));
    const message = JSON.stringify(data);
    for (const client of this.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const principalId = this.principalForClient.get(client);
      if (!principalId || !recipients.has(principalId)) continue;
      try {
        client.send(message);
      } catch (error) {
        logCaughtFailure('[WebSocket] targeted invalidation failed', error);
      }
    }
  }

  /**
   * Get the number of connected clients
   */
  public getClientCount(): number {
    return this.clients.size;
  }

  /**
   * Close all connections and shut down the server
   */
  public shutdown() {
    console.log('🔌 Shutting down WebSocket server...');
    this.clients.forEach((client) => {
      client.close();
    });
    this.wss.close();
  }
}

// ─────────────────────────────────────────────────────────────────
// Principal-scoped Task WebSocket delivery (WS-ACTOR-ISOLATION)
// ─────────────────────────────────────────────────────────────────

/**
 * Resolve the live `AuthorizationActor` for a connected browser/dashboard socket
 * principal, mirroring `middleware/auth.ts` (`attachSessionPrincipal` &
 * `dashboard_jwt`) + `sharedAuthorization.ts` (`actorFromRequest`).
 *
 * Why not `SubscriberActorService.actorFor(principalId, null)`:
 * `SubscriberActorService` is exclusively for Connector webhook/work delivery —
 * it requires a non-null `subscriberCredentialId` (`SUBSCRIBER_CREDENTIAL_MISSING`)
 * and `is_connector === true` (`SUBSCRIBER_LAYER_INELIGIBLE`), whereas human
 * Accounts hold no bearer credentials (A17.1) and connect to `/ws` via login
 * sessions or dashboard JWTs. Conversely, parented non-legacy identities
 * (Connectors/Agents) never derive scopes from role defaults (`AUTHZ 4d961e37`
 * §5.2) and fail closed here (`null`).
 */
export async function resolveWebSocketPrincipalActor(
  principalId: string,
  sessionRole: string | null = null,
  lookupPrincipal: (id: string) => Promise<Principal | undefined> = (id) => principalService.getPrincipalByIdStrict(id),
): Promise<AuthorizationActor | null> {
  if (!principalId) return null;
  let principal: Principal | undefined;
  try {
    principal = await lookupPrincipal(principalId);
  } catch (error) {
    logCaughtFailure('[WebSocket] principal lookup failed for task delivery', error);
    return null;
  }
  if (!principal || principal.status !== 'active') {
    return null;
  }
  // Non-legacy principals on `/ws` must be parentless Account identities with an
  // explicit Account role (`principals_group_shape` pins Group principals to
  // `role IS NULL` and `handle LIKE 'group:%'`; parented Connectors/Agents never
  // derive scopes from role defaults per AUTHZ 4d961e37 §5.2).
  if (
    !principal.legacyIdentity &&
    (principal.parentPrincipalId || !principal.role || principal.handle.startsWith('group:'))
  ) {
    return null;
  }
  const role = resolveActorRole({
    handle: principal.handle,
    principalRole: principal.role,
    sessionRole,
  });
  return {
    principalId: principal.id,
    handle: principal.handle,
    role,
    scopes: scopesForRole(role),
    authenticated: true,
    delegation: null,
  };
}

export interface TaskWebSocketSink {
  connectedPrincipalIds(): string[];
  sendToPrincipal(principalId: string, data: unknown): void;
  liveSocketsForPrincipal?(principalId: string): Promise<LivePrincipalSocket[]>;
  sendToSocket?(socket: WebSocket, data: unknown): void;
}

export interface TaskWebSocketEventSource {
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  isTaskBlocked(taskId: string): Promise<boolean>;
  getBlockingTasks(taskId: string): Promise<Array<{ id: string; title: string }>>;
  getDependentTasks(taskId: string): Promise<any[]>;
  getTask(taskId: string): Promise<any>;
  setPreDeleteReadersResolver?(
    resolver: ((taskId: string, client: PoolClient) => Promise<ReadonlyArray<string>>) | null,
  ): void;
}

export interface PreDeletePrincipalCandidate {
  id: string;
  handle: string;
  role: string | null;
  status: string;
  kind: string;
  parentPrincipalId: string | null;
  legacyIdentity: boolean;
}

export interface WireTaskWebSocketOptions {
  wsService: TaskWebSocketSink;
  taskManager: TaskWebSocketEventSource;
  realtimeTransport?: RealtimeTransport;
  resolveActor?: (principalId: string, sessionRole: string | null) => Promise<AuthorizationActor | null>;
  authorizeRoute?: (actor: AuthorizationActor, requiredScope: RequiredScope) => AuthorizationDecision;
  requiredScopeFor?: (method: string, mountedPath: string) => RequiredScope;
  authorizedIds?: (
    actor: AuthorizationActor,
    type: 'task',
    ids: string[],
    action: 'read',
    queryable?: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> },
  ) => Promise<Set<string>>;
  preDeletePrincipalQuery?: (client: PoolClient) => Promise<ReadonlyArray<PreDeletePrincipalCandidate>>;
}

export interface TaskWebSocketWiringHandle {
  flush(): Promise<void>;
  detach(): void;
  publishProjectAuthorityChanged(recipientIds: ReadonlyArray<string | null>): void;
}

interface AuthorizedRecipient {
  principalId: string;
  actor: AuthorizationActor;
  deliver: (payload: unknown) => void;
}

function normalizeTaskId(id: unknown): string {
  return String(id ?? '').trim().toLowerCase();
}

function uniqueNormalizedIds(ids: ReadonlyArray<unknown>): string[] {
  const out = new Set<string>();
  for (const raw of ids) {
    const normalized = normalizeTaskId(raw);
    if (normalized) out.add(normalized);
  }
  return [...out];
}

function sanitizeTaskDependencies(task: any, readableIds: ReadonlySet<string>): any {
  const readable = new Set([...readableIds].map((id) => normalizeTaskId(id)));
  const sanitized: any = { ...task };
  if ('blocked' in task) {
    sanitized.blocked = Boolean(task.blocked);
  }
  if (Array.isArray(task.blockingTasks)) {
    sanitized.blockingTasks = task.blockingTasks
      .filter((dep: any) => dep && readable.has(normalizeTaskId(dep.id)))
      .map((dep: any) => ({ id: dep.id, title: dep.title }));
  }
  if (Array.isArray(task.dependentTasks)) {
    sanitized.dependentTasks = task.dependentTasks
      .filter((dep: any) => dep && readable.has(normalizeTaskId(dep.id)))
      .map((dep: any) => ({ id: dep.id, title: dep.title }));
  }
  if (Array.isArray(task.dependsOn)) {
    sanitized.dependsOn = task.dependsOn.filter((depId: unknown) => readable.has(normalizeTaskId(depId)));
  }
  if (Array.isArray(task.blockedBy)) {
    sanitized.blockedBy = task.blockedBy.filter((depId: unknown) => readable.has(normalizeTaskId(depId)));
  }
  return sanitized;
}

function extractTaskIdsFromTasksUpdatedArg(arg: unknown): string[] | null {
  if (arg === undefined || arg === null) return null;
  if (Array.isArray(arg)) {
    return uniqueNormalizedIds(arg.map((item) => (typeof item === 'string' ? item : item?.id)));
  }
  if (typeof arg === 'object' && Array.isArray((arg as { taskIds?: unknown }).taskIds)) {
    return uniqueNormalizedIds((arg as { taskIds: unknown[] }).taskIds);
  }
  return null;
}

export async function queryDefaultPreDeleteCandidates(client: PoolClient): Promise<PreDeletePrincipalCandidate[]> {
  const res = await client.query(
    `SELECT id::text AS id, handle, role, status, kind, parent_principal_id, legacy_identity
       FROM principals
      WHERE status = 'active'
        AND kind IN ('human', 'service', 'agent')
        AND handle NOT LIKE 'group:%'
        AND (parent_principal_id IS NULL OR legacy_identity = TRUE)`,
  );
  return res.rows.map((row: any) => ({
    id: String(row.id),
    handle: String(row.handle),
    role: row.role ? String(row.role) : null,
    status: String(row.status),
    kind: String(row.kind),
    parentPrincipalId: row.parent_principal_id ? String(row.parent_principal_id) : null,
    legacyIdentity: Boolean(row.legacy_identity),
  }));
}

/**
 * Wire `taskManager` lifecycle events (`tasks.updated`, `task.created`,
 * `task.updated` + dependent/blocker cascades, `task.deleted`, `task.archived`)
 * and `project.authority_changed` through `realtimeTransport` (`memory` or PG
 * `LISTEN/NOTIFY`) to `wsService` with per-principal `tasks:read` route ceiling
 * enforcement, once-per-taskId hydration, batched `authorizedIds` per distinct
 * connected principal (`R2-N4`), pre-delete reader capture, payload-free
 * `tasks.updated`, and cross-project dependency stripping.
 */
export function wireTaskWebSocketEvents(options: WireTaskWebSocketOptions): TaskWebSocketWiringHandle {
  const { wsService, taskManager } = options;
  const transport = options.realtimeTransport ?? getRealtimeTransport();
  const resolveActor = options.resolveActor ?? ((id, sessionRole) => resolveWebSocketPrincipalActor(id, sessionRole));
  const checkRoute = options.authorizeRoute ?? ((actor, scope) => authorizationService.authorizeRoute(actor, scope));
  const scopeFor = options.requiredScopeFor ?? requiredScopeFor;
  const resolveReadableTaskIds = options.authorizedIds ?? ((actor, type, ids, action, queryable) =>
    authorizationRepository.authorizedIds(actor, type, ids, action, queryable));
  const queryPreDeleteCandidates = options.preDeletePrincipalQuery ?? queryDefaultPreDeleteCandidates;

  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<void>): void => {
    const guarded = work.catch((err) => {
      logCaughtFailure('[WebSocket] task event delivery failed', err);
    });
    inFlight.add(guarded);
    void guarded.finally(() => {
      inFlight.delete(guarded);
    });
  };

  async function resolveAuthorizedRecipients(
    requiredScope: RequiredScope = scopeFor('GET', TASK_STREAM_MIRRORED_PATH),
    targetPrincipalIds?: ReadonlySet<string>,
  ): Promise<AuthorizedRecipient[]> {
    const principalIds = wsService.connectedPrincipalIds();
    if (principalIds.length === 0) return [];
    const recipients: AuthorizedRecipient[] = [];

    for (const principalId of principalIds) {
      if (!principalId) continue;
      if (targetPrincipalIds && !targetPrincipalIds.has(principalId)) continue;
      if (typeof wsService.liveSocketsForPrincipal === 'function') {
        const liveSockets = await wsService.liveSocketsForPrincipal(principalId);
        if (liveSockets.length === 0) continue;
        const distinctRoles = [...new Set(liveSockets.map((entry) => entry.sessionRole))];
        for (const roleSnapshot of distinctRoles) {
          const actor = await resolveActor(principalId, roleSnapshot);
          if (!actor || !checkRoute(actor, requiredScope).allowed) continue;
          const roleSockets = liveSockets
            .filter((entry) => entry.sessionRole === roleSnapshot)
            .map((entry) => entry.socket);
          recipients.push({
            principalId,
            actor,
            deliver: (payload) => {
              if (typeof wsService.sendToSocket === 'function') {
                for (const sock of roleSockets) wsService.sendToSocket(sock, payload);
              } else {
                wsService.sendToPrincipal(principalId, payload);
              }
            },
          });
        }
      } else {
        const actor = await resolveActor(principalId, null);
        if (!actor || !checkRoute(actor, requiredScope).allowed) continue;
        recipients.push({
          principalId,
          actor,
          deliver: (payload) => wsService.sendToPrincipal(principalId, payload),
        });
      }
    }

    return recipients;
  }

  /**
   * Batch `authorizedIds` once per distinct connected principal (and actor role)
   * per invalidation envelope (`R2-N4`).
   */
  async function batchReadableByRecipient(
    recipients: ReadonlyArray<AuthorizedRecipient>,
    candidateIds: ReadonlyArray<string>,
  ): Promise<Map<AuthorizedRecipient, Set<string>>> {
    const out = new Map<AuthorizedRecipient, Set<string>>();
    const normalizedIds = uniqueNormalizedIds(candidateIds);
    if (normalizedIds.length === 0 || recipients.length === 0) return out;

    const perActorKey = new Map<string, Promise<Set<string>>>();
    await Promise.all(
      recipients.map(async (recipient) => {
        const key = `${recipient.principalId}:${recipient.actor.role}`;
        let lookup = perActorKey.get(key);
        if (!lookup) {
          lookup = resolveReadableTaskIds(recipient.actor, 'task', normalizedIds, 'read')
            .then((ids) => new Set([...ids].map((id) => normalizeTaskId(id))))
            .catch((err) => {
              logCaughtFailure('[WebSocket] batch authorizedIds failed for principal', err);
              return new Set<string>();
            });
          perActorKey.set(key, lookup);
        }
        out.set(recipient, await lookup);
      }),
    );
    return out;
  }

  async function enrichTaskWithDeps(task: any): Promise<{ enriched: any; relatedIds: string[] }> {
    try {
      const [blocked, blockingTasks, dependentTasks] = await Promise.all([
        taskManager.isTaskBlocked(task.id),
        taskManager.getBlockingTasks(task.id),
        taskManager.getDependentTasks(task.id),
      ]);
      const blockingSummaries = blockingTasks.map((t: any) => ({ id: t.id, title: t.title }));
      const dependentSummaries = dependentTasks.map((t: any) => ({ id: t.id, title: t.title }));
      const relatedIds = uniqueNormalizedIds([
        ...blockingSummaries.map((t) => t.id),
        ...dependentSummaries.map((t) => t.id),
        ...(Array.isArray(task.dependsOn) ? task.dependsOn : []),
        ...(Array.isArray(task.blockedBy) ? task.blockedBy : []),
      ]);
      return {
        enriched: {
          ...task,
          blocked: Boolean(blocked),
          blockingTasks: blockingSummaries,
          dependentTasks: dependentSummaries,
        },
        relatedIds,
      };
    } catch (err) {
      logCaughtFailure('[WebSocket] task dependency enrichment failed', err);
      const relatedIds = uniqueNormalizedIds([
        ...(Array.isArray(task.blockingTasks) ? task.blockingTasks.map((t: any) => t?.id) : []),
        ...(Array.isArray(task.dependentTasks) ? task.dependentTasks.map((t: any) => t?.id) : []),
        ...(Array.isArray(task.dependsOn) ? task.dependsOn : []),
        ...(Array.isArray(task.blockedBy) ? task.blockedBy : []),
      ]);
      return { enriched: task, relatedIds };
    }
  }

  async function deliverHydratedTaskEnvelope(
    type: 'task.created' | 'task.updated',
    taskIds: ReadonlyArray<string>,
  ): Promise<void> {
    if (taskIds.length === 0 || wsService.connectedPrincipalIds().length === 0) return;
    const recipients = await resolveAuthorizedRecipients();
    if (recipients.length === 0) return;

    const hydrated: Array<{ primaryId: string; enriched: any; relatedIds: string[] }> = [];
    for (const id of uniqueNormalizedIds(taskIds)) {
      const rawTask = await taskManager.getTask(id);
      if (!rawTask?.id) continue;
      const { enriched, relatedIds } = await enrichTaskWithDeps(rawTask);
      hydrated.push({
        primaryId: normalizeTaskId(enriched.id),
        enriched,
        relatedIds,
      });
    }
    if (hydrated.length === 0) return;

    const allCandidateIds = uniqueNormalizedIds(
      hydrated.flatMap((entry) => [entry.primaryId, ...entry.relatedIds]),
    );
    const readableByRecipient = await batchReadableByRecipient(recipients, allCandidateIds);

    for (const entry of hydrated) {
      for (const recipient of recipients) {
        const readable = readableByRecipient.get(recipient);
        if (!readable || !readable.has(entry.primaryId)) continue;
        recipient.deliver({
          type,
          task: sanitizeTaskDependencies(entry.enriched, readable),
        });
      }
    }
  }

  async function deliverTaskIdInvalidationEnvelope(
    type: 'task.deleted' | 'task.archived',
    envelope: Extract<RealtimeEnvelope, { kind: 'task.deleted' | 'task.archived' }>,
  ): Promise<void> {
    if (wsService.connectedPrincipalIds().length === 0) return;
    const recipients = await resolveAuthorizedRecipients();
    if (recipients.length === 0) return;

    if (envelope.principals === null) {
      // Id-less board refetch when pre-mutation principal list exceeded envelope budget.
      if (!transport.isDistributed) {
        // Single-replica memory path: unchanged.
        for (const recipient of recipients) {
          recipient.deliver({ type });
        }
        return;
      }
      // Multi-replica (owner ruling E988, W135 = B): only principals who can read
      // the deleted Task's Project get the refetch. The Project read is the shared
      // predicate, `authorizedIds(actor, 'project', …, 'read')`, never a copy. An
      // envelope without a Project id (a Task with no Project, or an older pod)
      // reaches nobody rather than every tasks:read socket.
      const projectId = typeof envelope.projectId === 'string' ? envelope.projectId.trim().toLowerCase() : '';
      if (!projectId) return;
      const perActorKey = new Map<string, Promise<boolean>>();
      const readsProject = (recipient: AuthorizedRecipient): Promise<boolean> => {
        const key = `${recipient.principalId}:${recipient.actor.role}`;
        let lookup = perActorKey.get(key);
        if (!lookup) {
          lookup = authorizationRepository.authorizedIds(recipient.actor, 'project', [projectId], 'read')
            .then((ids) => [...ids].some((id) => normalizeTaskId(id) === projectId))
            .catch((err) => {
              logCaughtFailure('[WebSocket] over-budget refetch Project read check failed', err);
              return false;
            });
          perActorKey.set(key, lookup);
        }
        return lookup;
      };
      const allowed = await Promise.all(recipients.map((recipient) => readsProject(recipient)));
      recipients.forEach((recipient, index) => {
        if (allowed[index]) recipient.deliver({ type });
      });
      return;
    }

    const id = envelope.taskId;
    const normalizedId = normalizeTaskId(id);
    if (!normalizedId) return;

    if (Array.isArray(envelope.principals)) {
      const preAuthorized = new Set(envelope.principals.filter(Boolean));
      if (preAuthorized.size === 0) return;
      for (const recipient of recipients) {
        if (!preAuthorized.has(recipient.principalId)) continue;
        recipient.deliver({ type, id });
      }
      return;
    }

    const readableByRecipient = await batchReadableByRecipient(recipients, [normalizedId]);
    for (const recipient of recipients) {
      const readable = readableByRecipient.get(recipient);
      if (!readable || !readable.has(normalizedId)) continue;
      recipient.deliver({ type, id });
    }
  }

  async function deliverTasksUpdatedEnvelope(
    envelope: Extract<RealtimeEnvelope, { kind: 'tasks.updated' }>,
  ): Promise<void> {
    if (wsService.connectedPrincipalIds().length === 0) return;
    const recipients = await resolveAuthorizedRecipients();
    if (recipients.length === 0) return;

    if (Array.isArray(envelope.taskIds)) {
      if (envelope.taskIds.length === 0) return;
      const readableByRecipient = await batchReadableByRecipient(recipients, envelope.taskIds);
      for (const recipient of recipients) {
        const readable = readableByRecipient.get(recipient);
        if (!readable || readable.size === 0) continue;
        recipient.deliver({ type: 'tasks.updated' });
      }
      return;
    }

    if (Array.isArray(envelope.principals)) {
      const allowedPrincipals = new Set(envelope.principals.filter(Boolean));
      for (const recipient of recipients) {
        if (!allowedPrincipals.has(recipient.principalId)) continue;
        recipient.deliver({ type: 'tasks.updated' });
      }
      return;
    }

    // Payload-free refetch signal (e.g. PG reconnect reconciliation).
    for (const recipient of recipients) {
      recipient.deliver({ type: 'tasks.updated' });
    }
  }

  async function deliverProjectAuthorityChanged(principals: string[] | null): Promise<void> {
    if (wsService.connectedPrincipalIds().length === 0) return;
    const targetPrincipalIds = principals === null
      ? undefined
      : new Set(principals.filter((id): id is string => typeof id === 'string' && id.length > 0));
    if (targetPrincipalIds && targetPrincipalIds.size === 0) return;
    const recipients = await resolveAuthorizedRecipients(scopeFor('GET', '/projects'), targetPrincipalIds);
    for (const recipient of recipients) {
      recipient.deliver({ type: 'project.authority_changed' });
    }
  }

  const handleRealtimeEnvelope = async (envelope: RealtimeEnvelope): Promise<void> => {
    switch (envelope.kind) {
      case 'task.created':
      case 'task.updated':
        await deliverHydratedTaskEnvelope(envelope.kind, envelope.taskIds);
        break;
      case 'task.deleted':
      case 'task.archived':
        await deliverTaskIdInvalidationEnvelope(envelope.kind, envelope);
        break;
      case 'tasks.updated':
        await deliverTasksUpdatedEnvelope(envelope);
        break;
      case 'project.authority_changed':
        await deliverProjectAuthorityChanged(envelope.principals);
        break;
    }
  };

  const handleTransportReconnect = async (): Promise<void> => {
    if (wsService.connectedPrincipalIds().length === 0) return;
    await deliverTasksUpdatedEnvelope({
      v: 1,
      pod: transport.podId,
      kind: 'tasks.updated',
      principals: null,
    });
    await deliverProjectAuthorityChanged(null);
  };

  const unsubscribeEnvelope = transport.subscribe(REALTIME_CHANNEL, (envelope) => {
    // Only dispatch inside `track` when invoked asynchronously (e.g. PG NOTIFY),
    // and return the promise so MemoryRealtimeTransport awaits completion cleanly.
    const work = handleRealtimeEnvelope(envelope);
    track(work);
    return work;
  });
  const unsubscribeReconnect = transport.onReconnect(() => {
    const work = handleTransportReconnect();
    track(work);
    return work;
  });

  const onTasksUpdated = (arg?: unknown) => {
    track((async () => {
      if (!transport.isDistributed && wsService.connectedPrincipalIds().length === 0) return;
      const extracted = extractTaskIdsFromTasksUpdatedArg(arg);
      if (extracted !== null) {
        if (extracted.length === 0) return;
        const chunks = chunkTaskIdsForEnvelope(transport.podId, 'tasks.updated', extracted);
        for (const envelope of chunks) {
          await transport.publish(REALTIME_CHANNEL, envelope);
        }
        return;
      }
      await transport.publish(REALTIME_CHANNEL, {
        v: 1,
        pod: transport.podId,
        kind: 'tasks.updated',
        principals: null,
      });
    })());
  };

  const onTaskCreated = (task: any) => {
    track((async () => {
      const id = normalizeTaskId(task?.id);
      if (!id) return;
      if (!transport.isDistributed && wsService.connectedPrincipalIds().length === 0) return;
      await transport.publish(REALTIME_CHANNEL, {
        v: 1,
        pod: transport.podId,
        kind: 'task.created',
        taskIds: [task.id],
      });
    })());
  };

  const onTaskUpdated = (task: any) => {
    track((async () => {
      const primaryId = task?.id;
      if (!primaryId) return;
      if (!transport.isDistributed && wsService.connectedPrincipalIds().length === 0) return;

      const cascadeIds: string[] = [String(primaryId)];
      try {
        const dependentTasks = await taskManager.getDependentTasks(primaryId);
        for (const depTask of dependentTasks) {
          if (depTask?.id) cascadeIds.push(String(depTask.id));
        }
      } catch (err) {
        logCaughtFailure('[WebSocket] dependent-task cascade lookup failed', err);
      }

      if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
        for (const blockerId of task.dependsOn) {
          if (blockerId) cascadeIds.push(String(blockerId));
        }
      }

      const uniqueIds = uniqueNormalizedIds(cascadeIds);
      const chunks = chunkTaskIdsForEnvelope(transport.podId, 'task.updated', uniqueIds);
      for (const envelope of chunks) {
        await transport.publish(REALTIME_CHANNEL, envelope);
      }
    })());
  };

  const resolvePreDeleteReaders = async (taskId: string, client: PoolClient): Promise<ReadonlyArray<string>> => {
    const normalizedId = normalizeTaskId(taskId);
    if (!normalizedId) return [];
    const requiredScope = scopeFor('GET', TASK_STREAM_MIRRORED_PATH);

    if (!transport.isDistributed) {
      if (wsService.connectedPrincipalIds().length === 0) return [];
      const recipients = await resolveAuthorizedRecipients();
      if (recipients.length === 0) return [];

      const authorizedPrincipals = new Set<string>();
      for (const recipient of recipients) {
        try {
          const readableIds = await resolveReadableTaskIds(recipient.actor, 'task', [normalizedId], 'read', client);
          const normalizedReadable = new Set([...readableIds].map((id) => normalizeTaskId(id)));
          if (normalizedReadable.has(normalizedId)) {
            authorizedPrincipals.add(recipient.principalId);
          }
        } catch (err) {
          logCaughtFailure('[WebSocket] pre-delete reader authorization check failed', err);
        }
      }
      return [...authorizedPrincipals];
    }

    const candidates = await queryPreDeleteCandidates(client);
    const seenIds = new Set<string>();
    const actors: Array<{ principalId: string; actor: AuthorizationActor }> = [];

    for (const candidate of candidates) {
      if (!candidate.id || seenIds.has(candidate.id)) continue;
      seenIds.add(candidate.id);
      const actor = options.resolveActor
        ? await resolveActor(candidate.id, null)
        : await resolveWebSocketPrincipalActor(candidate.id, null, async () => ({
            id: candidate.id,
            kind: candidate.kind as Principal['kind'],
            handle: candidate.handle,
            displayName: candidate.handle,
            status: candidate.status as Principal['status'],
            role: candidate.role,
            boundTaskId: null,
            purpose: null,
            legacyIdentity: candidate.legacyIdentity,
            ownExpression: null,
            sourceTag: null,
            harness: null,
            personalityId: null,
            parentPrincipalId: candidate.parentPrincipalId,
            lastSeenAt: null,
            metadata: {},
          }));
      if (actor && checkRoute(actor, requiredScope).allowed) {
        actors.push({ principalId: candidate.id, actor });
      }
    }

    for (const connectedId of wsService.connectedPrincipalIds()) {
      if (!connectedId || seenIds.has(connectedId)) continue;
      seenIds.add(connectedId);
      const actor = await resolveActor(connectedId, null);
      if (actor && checkRoute(actor, requiredScope).allowed) {
        actors.push({ principalId: connectedId, actor });
      }
    }

    const authorizedPrincipals = new Set<string>();
    for (const entry of actors) {
      try {
        const readableIds = await resolveReadableTaskIds(entry.actor, 'task', [normalizedId], 'read', client);
        const normalizedReadable = new Set([...readableIds].map((id) => normalizeTaskId(id)));
        if (normalizedReadable.has(normalizedId)) {
          authorizedPrincipals.add(entry.principalId);
        }
      } catch (err) {
        logCaughtFailure('[WebSocket] pre-delete reader authorization check failed', err);
      }
    }
    return [...authorizedPrincipals];
  };

  taskManager.setPreDeleteReadersResolver?.(resolvePreDeleteReaders);

  const onTaskDeleted = (
    idOrPayload: string | { id?: string; authorizedPrincipalIds?: ReadonlyArray<string>; projectId?: string | null },
    maybeAuthorizedPrincipalIds?: ReadonlyArray<string>,
    maybeProjectId?: string | null,
  ) => {
    track((async () => {
      const id = typeof idOrPayload === 'string' ? idOrPayload : idOrPayload?.id;
      const preDeletePrincipalIds = typeof idOrPayload === 'string'
        ? maybeAuthorizedPrincipalIds
        : idOrPayload?.authorizedPrincipalIds ?? maybeAuthorizedPrincipalIds;
      const rawProjectId = typeof idOrPayload === 'string'
        ? maybeProjectId
        : idOrPayload?.projectId ?? maybeProjectId;
      const projectId = typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId.trim() : null;
      const normalizedId = normalizeTaskId(id);
      if (!normalizedId || !id) return;
      if (!transport.isDistributed && wsService.connectedPrincipalIds().length === 0) return;

      if (preDeletePrincipalIds !== undefined) {
        const validPrincipals = [...new Set(preDeletePrincipalIds.filter(Boolean))];
        if (validPrincipals.length === 0) return;
        if (validPrincipals.length > 100) {
          await transport.publish(REALTIME_CHANNEL, {
            v: 1,
            pod: transport.podId,
            kind: 'task.deleted',
            principals: null,
            // E988: multi-replica only; the memory envelope is unchanged.
            ...(transport.isDistributed && projectId ? { projectId } : {}),
          });
          return;
        }
        const chunks = chunkPrincipalsForEnvelope(transport.podId, 'task.deleted', validPrincipals, id);
        for (const envelope of chunks) {
          await transport.publish(REALTIME_CHANNEL, envelope);
        }
        return;
      }

      await transport.publish(REALTIME_CHANNEL, {
        v: 1,
        pod: transport.podId,
        kind: 'task.deleted',
        taskId: id,
      });
    })());
  };

  const onTaskArchived = (id: string) => {
    track((async () => {
      const normalizedId = normalizeTaskId(id);
      if (!normalizedId) return;
      if (!transport.isDistributed && wsService.connectedPrincipalIds().length === 0) return;
      await transport.publish(REALTIME_CHANNEL, {
        v: 1,
        pod: transport.podId,
        kind: 'task.archived',
        taskId: id,
      });
    })());
  };

  taskManager.on('tasks.updated', onTasksUpdated);
  taskManager.on('task.created', onTaskCreated);
  taskManager.on('task.updated', onTaskUpdated);
  taskManager.on('task.deleted', onTaskDeleted);
  taskManager.on('task.archived', onTaskArchived);

  return {
    async flush(): Promise<void> {
      while (inFlight.size > 0) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all([...inFlight]);
      }
    },
    detach(): void {
      unsubscribeEnvelope();
      unsubscribeReconnect();
      taskManager.setPreDeleteReadersResolver?.(null);
      taskManager.removeListener?.('tasks.updated', onTasksUpdated);
      taskManager.removeListener?.('task.created', onTaskCreated);
      taskManager.removeListener?.('task.updated', onTaskUpdated);
      taskManager.removeListener?.('task.deleted', onTaskDeleted);
      taskManager.removeListener?.('task.archived', onTaskArchived);
    },
    publishProjectAuthorityChanged(recipientIds: ReadonlyArray<string | null>): void {
      track((async () => {
        if (!transport.isDistributed && wsService.connectedPrincipalIds().length === 0) return;
        await publishProjectAuthorityChanged(transport, recipientIds, REALTIME_CHANNEL);
      })());
    },
  };
}
