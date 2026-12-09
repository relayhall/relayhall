import { randomUUID } from 'crypto';
import { Client, type ClientConfig, type Notification } from 'pg';
import { assertDatabaseTargetAllowed, pool } from '../db/connection';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';

export const REALTIME_CHANNEL = 'relayhall_realtime';
export const MAX_REALTIME_ENVELOPE_BYTES = 1024;
export const DEFAULT_LIVENESS_INTERVAL_MS = 15_000;
export const DEFAULT_LIVENESS_TIMEOUT_MS = 5_000;
export const DEFAULT_RECONNECT_DELAY_MS = 1_000;

export type RealtimeTransportMode = 'memory' | 'postgres';

export const REALTIME_ENVELOPE_KINDS = [
  'task.created',
  'task.updated',
  'task.deleted',
  'task.archived',
  'tasks.updated',
  'project.authority_changed',
] as const;

export type RealtimeEnvelopeKind = (typeof REALTIME_ENVELOPE_KINDS)[number];

export type RealtimeEnvelope =
  | {
      v: 1;
      pod: string;
      kind: 'task.created' | 'task.updated';
      taskIds: string[];
    }
  | {
      v: 1;
      pod: string;
      kind: 'task.deleted' | 'task.archived';
      taskId?: string;
      principals?: string[] | null;
      /**
       * Only with `principals: null` (the id-less over-budget refetch): the
       * deleted Task's Project, so receiving pods send the refetch only to its
       * readers (owner ruling E988, W135 = B). Never a Task id.
       */
      projectId?: string;
    }
  | {
      v: 1;
      pod: string;
      kind: 'tasks.updated';
      taskIds?: string[];
      principals?: string[] | null;
    }
  | {
      v: 1;
      pod: string;
      kind: 'project.authority_changed';
      principals: string[] | null;
    };

export type RealtimeEnvelopeHandler = (envelope: RealtimeEnvelope) => void | Promise<void>;
export type RealtimeReconnectHandler = () => void | Promise<void>;

export interface RealtimeTransport {
  readonly mode: RealtimeTransportMode;
  readonly isDistributed: boolean;
  readonly podId: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  publish(channel: string, envelope: RealtimeEnvelope): Promise<void>;
  subscribe(channel: string, handler: RealtimeEnvelopeHandler): () => void;
  onReconnect(handler: RealtimeReconnectHandler): () => void;
}

export interface PgQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface PgListenClientLike {
  connect(): Promise<void>;
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  end(): Promise<void>;
  on(event: 'notification', listener: (msg: Notification) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface PgListenNotifyTransportOptions {
  channel?: string;
  podId?: string;
  publisher?: PgQueryable;
  directConfig?: ClientConfig;
  env?: NodeJS.ProcessEnv;
  clientFactory?: (config: ClientConfig) => PgListenClientLike;
  livenessIntervalMs?: number;
  livenessTimeoutMs?: number;
  reconnectDelayMs?: number;
}

export class RealtimeEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RealtimeEnvelopeError';
  }
}

const CHANNEL_NAME_RE = /^[a-z_][a-z0-9_]*$/;
const ALLOWED_KIND_SET = new Set<string>(REALTIME_ENVELOPE_KINDS);

/** Validate and resolve `RELAYHALL_REALTIME_TRANSPORT` (`memory` default, or `postgres`). */
export function resolveRealtimeTransportMode(env: NodeJS.ProcessEnv = process.env): RealtimeTransportMode {
  const raw = (env.RELAYHALL_REALTIME_TRANSPORT ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'memory') return 'memory';
  if (raw === 'postgres') return 'postgres';
  throw new Error(
    `Invalid RELAYHALL_REALTIME_TRANSPORT=${raw!}: expected 'memory' or 'postgres'`,
  );
}

/**
 * Resolve direct-PostgreSQL connection config for `LISTEN/NOTIFY`, bypassing
 * transaction-mode poolers (`DB_DIRECT_HOST`/`DB_DIRECT_PORT` with fallback to
 * `DB_HOST`/`DB_PORT`).
 */
export function resolveDirectPgConfig(env: NodeJS.ProcessEnv = process.env): ClientConfig {
  const host = (env.DB_DIRECT_HOST || env.DB_HOST || 'localhost').trim();
  const portRaw = (env.DB_DIRECT_PORT || env.DB_PORT || '5432').trim();
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid direct PostgreSQL port for LISTEN/NOTIFY: ${portRaw}`);
  }
  const database = (env.DB_NAME ?? '').trim() || 'relayhall_dev';
  // Apply D11 containment to direct LISTEN/NOTIFY host/database overrides too so
  // DB_DIRECT_HOST or DB_NAME cannot target a refused foreign database server.
  // Guarded on function presence because pure unit tests may mock `../db/connection`
  // with `{ pool }` only.
  if (typeof assertDatabaseTargetAllowed === 'function') {
    assertDatabaseTargetAllowed({
      ...env,
      DB_HOST: host,
      DB_NAME: database,
    });
  }
  return {
    host,
    port,
    database,
    user: env.DB_USER || 'relayhall_dev',
    password: env.DB_PASSWORD || 'dev_password_change_me',
  };
}

function assertValidChannelName(channel: string): string {
  if (!CHANNEL_NAME_RE.test(channel)) {
    throw new RealtimeEnvelopeError(`Invalid realtime channel name: ${channel}`);
  }
  return channel;
}

function assertCompactEnvelopeShape(candidate: unknown): asserts candidate is RealtimeEnvelope {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new RealtimeEnvelopeError('Realtime envelope must be an object');
  }
  const obj = candidate as Record<string, unknown>;
  if ('task' in obj || 'tasks' in obj) {
    throw new RealtimeEnvelopeError('Realtime envelope must never carry full task objects');
  }
  if (obj.v !== 1) {
    throw new RealtimeEnvelopeError('Realtime envelope version must be 1');
  }
  if (typeof obj.pod !== 'string' || obj.pod.length === 0) {
    throw new RealtimeEnvelopeError('Realtime envelope requires a non-empty pod identifier');
  }
  if (typeof obj.kind !== 'string' || !ALLOWED_KIND_SET.has(obj.kind)) {
    throw new RealtimeEnvelopeError(`Unsupported realtime envelope kind: ${String(obj.kind)}`);
  }
  const isValidPrincipalsOrNull = (val: unknown): boolean =>
    val === null || (Array.isArray(val) && val.every((id) => typeof id === 'string' && id.length > 0));

  if (obj.kind === 'task.created' || obj.kind === 'task.updated') {
    if (!Array.isArray(obj.taskIds) || obj.taskIds.length === 0 || obj.taskIds.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} requires non-empty string[] taskIds`);
    }
  }
  if (obj.kind === 'task.deleted' || obj.kind === 'task.archived') {
    const hasProjectId = 'projectId' in obj && obj.projectId !== undefined;
    if (obj.principals === null) {
      if ('taskId' in obj && obj.taskId !== undefined) {
        throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} with principals: null must omit taskId`);
      }
      if (hasProjectId && (typeof obj.projectId !== 'string' || obj.projectId.length === 0)) {
        throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} projectId must be a non-empty string`);
      }
    } else {
      if (hasProjectId) {
        throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} carries projectId only with principals: null`);
      }
      if (typeof obj.taskId !== 'string' || obj.taskId.length === 0) {
        throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} requires non-empty string taskId`);
      }
      if ('principals' in obj && obj.principals !== undefined && !Array.isArray(obj.principals)) {
        throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} requires string[] | null principals`);
      }
      if (Array.isArray(obj.principals) && obj.principals.some((id) => typeof id !== 'string' || id.length === 0)) {
        throw new RealtimeEnvelopeError(`Realtime envelope ${obj.kind} requires non-empty string[] principals`);
      }
    }
  }
  if (obj.kind === 'tasks.updated') {
    if ('taskIds' in obj && obj.taskIds !== undefined) {
      if (!Array.isArray(obj.taskIds) || obj.taskIds.length === 0 || obj.taskIds.some((id) => typeof id !== 'string' || id.length === 0)) {
        throw new RealtimeEnvelopeError('Realtime envelope tasks.updated taskIds must be a non-empty string[]');
      }
    }
    if ('principals' in obj && obj.principals !== undefined && !isValidPrincipalsOrNull(obj.principals)) {
      throw new RealtimeEnvelopeError('Realtime envelope tasks.updated requires string[] | null principals');
    }
  }
  if (obj.kind === 'project.authority_changed') {
    if (!isValidPrincipalsOrNull(obj.principals)) {
      throw new RealtimeEnvelopeError('Realtime envelope project.authority_changed requires string[] | null principals');
    }
  }
}

/**
 * Validate compactness and hard byte ceiling (`<= 1,024 B`) BEFORE `pg_notify`
 * or in-memory dispatch.
 */
export function serializeAndValidateEnvelope(
  envelope: RealtimeEnvelope,
  maxBytes: number = MAX_REALTIME_ENVELOPE_BYTES,
): string {
  assertCompactEnvelopeShape(envelope);
  const serialized = JSON.stringify(envelope);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > maxBytes) {
    throw new RealtimeEnvelopeError(
      `Realtime envelope exceeds ${maxBytes}-byte budget (${byteLength} bytes) for kind ${envelope.kind}`,
    );
  }
  return serialized;
}

/** Parse and validate an incoming `NOTIFY` payload, returning `null` if invalid. */
export function parseRealtimeEnvelope(raw: string): RealtimeEnvelope | null {
  try {
    const byteLength = Buffer.byteLength(raw, 'utf8');
    if (byteLength > MAX_REALTIME_ENVELOPE_BYTES) {
      throw new RealtimeEnvelopeError(
        `Incoming realtime envelope exceeds ${MAX_REALTIME_ENVELOPE_BYTES}-byte budget (${byteLength} bytes)`,
      );
    }
    const parsed: unknown = JSON.parse(raw);
    assertCompactEnvelopeShape(parsed);
    return parsed;
  } catch (err) {
    logCaughtWarning('[RealtimeTransport] ignored invalid realtime envelope', err);
    return null;
  }
}

function chunkStringArray(
  items: ReadonlyArray<string>,
  buildEnvelope: (chunk: string[]) => RealtimeEnvelope,
  maxBytes: number = MAX_REALTIME_ENVELOPE_BYTES,
): RealtimeEnvelope[] {
  const unique = [...new Set(items.filter((v) => typeof v === 'string' && v.length > 0))];
  if (unique.length === 0) return [];
  const envelopes: RealtimeEnvelope[] = [];
  let current: string[] = [];

  for (const item of unique) {
    const next = [...current, item];
    const encoded = JSON.stringify(buildEnvelope(next));
    if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) {
      current = next;
      continue;
    }
    if (current.length > 0) {
      const finalized = buildEnvelope(current);
      serializeAndValidateEnvelope(finalized, maxBytes);
      envelopes.push(finalized);
    }
    const single = buildEnvelope([item]);
    serializeAndValidateEnvelope(single, maxBytes);
    current = [item];
  }

  if (current.length > 0) {
    const finalized = buildEnvelope(current);
    serializeAndValidateEnvelope(finalized, maxBytes);
    envelopes.push(finalized);
  }
  return envelopes;
}

/** Split a `task.created` / `task.updated` / `tasks.updated` taskId list into `<= 1,024 B` envelopes. */
export function chunkTaskIdsForEnvelope(
  pod: string,
  kind: 'task.created' | 'task.updated' | 'tasks.updated',
  taskIds: ReadonlyArray<string>,
  maxBytes: number = MAX_REALTIME_ENVELOPE_BYTES,
): RealtimeEnvelope[] {
  return chunkStringArray(
    taskIds,
    (chunk) => ({ v: 1, pod, kind, taskIds: chunk }),
    maxBytes,
  );
}

/** Split a `principals` recipient list into `<= 1,024 B` envelopes. */
export function chunkPrincipalsForEnvelope(
  pod: string,
  kind: 'task.deleted' | 'task.archived' | 'project.authority_changed',
  principals: ReadonlyArray<string>,
  taskId?: string,
  maxBytes: number = MAX_REALTIME_ENVELOPE_BYTES,
): RealtimeEnvelope[] {
  return chunkStringArray(
    principals,
    (chunk) =>
      kind === 'project.authority_changed'
        ? { v: 1, pod, kind, principals: chunk }
        : { v: 1, pod, kind, ...(taskId ? { taskId } : {}), principals: chunk },
    maxBytes,
  );
}

/** Publish `project.authority_changed` in `<= 1,024 B` envelopes via the given transport. */
export async function publishProjectAuthorityChanged(
  transport: RealtimeTransport,
  recipientIds: ReadonlyArray<string | null>,
  channel: string = REALTIME_CHANNEL,
): Promise<void> {
  const validIds = [...new Set(recipientIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (validIds.length === 0) return;
  const chunks = chunkPrincipalsForEnvelope(transport.podId, 'project.authority_changed', validIds);
  for (const envelope of chunks) {
    await transport.publish(channel, envelope);
  }
}

/**
 * Single-pod in-memory `RealtimeTransport`. Preserves the exact compact envelope
 * contract without requiring PostgreSQL.
 */
export class MemoryRealtimeTransport implements RealtimeTransport {
  public readonly mode: RealtimeTransportMode = 'memory';
  public readonly isDistributed = false;
  public readonly podId: string;
  private readonly handlersByChannel = new Map<string, Set<RealtimeEnvelopeHandler>>();
  private readonly reconnectHandlers = new Set<RealtimeReconnectHandler>();

  constructor(podId: string = randomUUID()) {
    this.podId = podId;
  }

  async start(): Promise<void> {
    // In-memory transport has no external connection to open.
  }

  async stop(): Promise<void> {
    this.handlersByChannel.clear();
    this.reconnectHandlers.clear();
  }

  async publish(channel: string, envelope: RealtimeEnvelope): Promise<void> {
    assertValidChannelName(channel);
    const serialized = serializeAndValidateEnvelope(envelope);
    const parsed = parseRealtimeEnvelope(serialized);
    if (!parsed) return;
    const handlers = this.handlersByChannel.get(channel);
    if (!handlers || handlers.size === 0) return;
    for (const handler of [...handlers]) {
      await handler(parsed);
    }
  }

  subscribe(channel: string, handler: RealtimeEnvelopeHandler): () => void {
    assertValidChannelName(channel);
    let set = this.handlersByChannel.get(channel);
    if (!set) {
      set = new Set();
      this.handlersByChannel.set(channel, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.handlersByChannel.delete(channel);
    };
  }

  onReconnect(handler: RealtimeReconnectHandler): () => void {
    this.reconnectHandlers.add(handler);
    return () => {
      this.reconnectHandlers.delete(handler);
    };
  }
}

/**
 * Multi-pod PostgreSQL `LISTEN/NOTIFY` transport using a dedicated non-pooled
 * `pg.Client` (`DB_DIRECT_HOST`/`DB_DIRECT_PORT` defaulting to `DB_HOST`/`DB_PORT`),
 * 15s `SELECT 1` liveness checks, and auto-reconnect with catch-up invalidation.
 */
export class PgListenNotifyTransport implements RealtimeTransport {
  public readonly mode: RealtimeTransportMode = 'postgres';
  public readonly isDistributed = true;
  public readonly podId: string;

  private readonly channel: string;
  private readonly publisher: PgQueryable;
  private readonly directConfig: ClientConfig;
  private readonly clientFactory: (config: ClientConfig) => PgListenClientLike;
  private readonly livenessIntervalMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly reconnectDelayMs: number;

  private readonly handlersByChannel = new Map<string, Set<RealtimeEnvelopeHandler>>();
  private readonly reconnectHandlers = new Set<RealtimeReconnectHandler>();

  private client: PgListenClientLike | null = null;
  private livenessTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectInFlight: Promise<void> | null = null;
  private livenessInFlight: Promise<boolean> | null = null;
  private stopped = false;
  private hasConnectedOnce = false;

  constructor(options: PgListenNotifyTransportOptions = {}) {
    this.channel = assertValidChannelName(options.channel ?? REALTIME_CHANNEL);
    this.podId = options.podId ?? randomUUID();
    this.publisher = options.publisher ?? pool;
    this.directConfig = options.directConfig ?? resolveDirectPgConfig(options.env);
    this.clientFactory = options.clientFactory ?? ((cfg) => new Client(cfg) as unknown as PgListenClientLike);
    this.livenessIntervalMs = options.livenessIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS;
    this.reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  }

  public isConnected(): boolean {
    return this.client !== null && !this.stopped;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connectAndListen(false);
    this.startLivenessTimer();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    while (this.connectInFlight) {
      await this.connectInFlight.catch(() => undefined);
    }
    await this.teardownClient();
  }

  async publish(channel: string, envelope: RealtimeEnvelope): Promise<void> {
    assertValidChannelName(channel);
    const payload = serializeAndValidateEnvelope(envelope);
    await this.publisher.query('SELECT pg_notify($1, $2)', [channel, payload]);
  }

  subscribe(channel: string, handler: RealtimeEnvelopeHandler): () => void {
    assertValidChannelName(channel);
    let set = this.handlersByChannel.get(channel);
    if (!set) {
      set = new Set();
      this.handlersByChannel.set(channel, set);
    }
    set.add(handler);
    if (this.client && !this.stopped && channel !== this.channel) {
      void this.client.query(`LISTEN ${channel}`).catch((err) => {
        logCaughtWarning('[RealtimeTransport] secondary LISTEN failed', err);
      });
    }
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.handlersByChannel.delete(channel);
    };
  }

  onReconnect(handler: RealtimeReconnectHandler): () => void {
    this.reconnectHandlers.add(handler);
    return () => {
      this.reconnectHandlers.delete(handler);
    };
  }

  /** Run one `SELECT 1` liveness probe against the dedicated `pg.Client`. */
  public async runLivenessCheck(): Promise<boolean> {
    if (this.stopped) return false;
    if (this.livenessInFlight) return this.livenessInFlight;
    const activeClient = this.client;
    if (!activeClient) {
      this.scheduleReconnect();
      return false;
    }

    const probe = (async (): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          activeClient.query('SELECT 1'),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('PG LISTEN liveness check timed out')), this.livenessTimeoutMs);
            timer.unref?.();
          }),
        ]);
        return true;
      } catch (err) {
        logCaughtWarning('[RealtimeTransport] PG LISTEN liveness check failed', err);
        await this.handleConnectionDrop(activeClient);
        return false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();

    this.livenessInFlight = probe;
    try {
      return await probe;
    } finally {
      this.livenessInFlight = null;
    }
  }

  private startLivenessTimer(): void {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    if (this.livenessIntervalMs <= 0) return;
    this.livenessTimer = setInterval(() => {
      void this.runLivenessCheck();
    }, this.livenessIntervalMs);
    this.livenessTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async teardownClient(target?: PgListenClientLike): Promise<void> {
    const client = target ?? this.client;
    if (!client) return;
    if (!target || this.client === target) {
      this.client = null;
    }
    try {
      client.removeAllListeners?.('notification');
      client.removeAllListeners?.('error');
      client.removeAllListeners?.('end');
      await client.end();
    } catch {
      // Best-effort cleanup of a failed/ended listener socket.
    }
  }

  private async connectAndListen(isReconnect: boolean): Promise<void> {
    if (this.stopped) return;
    if (this.connectInFlight) return this.connectInFlight;

    const work = (async () => {
      const nextClient = this.clientFactory(this.directConfig);
      const onNotification = (msg: Notification) => {
        if (!msg.payload) return;
        const envelope = parseRealtimeEnvelope(msg.payload);
        if (!envelope) return;
        const handlers = this.handlersByChannel.get(msg.channel);
        if (!handlers || handlers.size === 0) return;
        for (const handler of [...handlers]) {
          Promise.resolve(handler(envelope)).catch((err) => {
            logCaughtFailure('[RealtimeTransport] subscriber handler failed', err);
          });
        }
      };
      const onError = (err: Error) => {
        logCaughtWarning('[RealtimeTransport] PG LISTEN client error', err);
        void this.handleConnectionDrop(nextClient);
      };
      const onEnd = () => {
        if (!this.stopped) {
          void this.handleConnectionDrop(nextClient);
        }
      };

      nextClient.on('notification', onNotification);
      nextClient.on('error', onError);
      nextClient.on('end', onEnd);

      try {
        await nextClient.connect();
        const channels = new Set<string>([this.channel, ...this.handlersByChannel.keys()]);
        for (const ch of channels) {
          assertValidChannelName(ch);
          await nextClient.query(`LISTEN ${ch}`);
        }
        if (this.stopped) {
          await this.teardownClient(nextClient);
          return;
        }
        this.client = nextClient;
        const shouldEmitReconnect = isReconnect || this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        if (shouldEmitReconnect) {
          for (const handler of [...this.reconnectHandlers]) {
            try {
              await handler();
            } catch (err) {
              logCaughtFailure('[RealtimeTransport] reconnect handler failed', err);
            }
          }
        }
      } catch (err) {
        await this.teardownClient(nextClient);
        throw err;
      }
    })();

    this.connectInFlight = work;
    try {
      await work;
    } finally {
      this.connectInFlight = null;
    }
  }

  private async handleConnectionDrop(droppedClient: PgListenClientLike): Promise<void> {
    if (this.stopped) return;
    if (this.client === droppedClient) {
      await this.teardownClient(droppedClient);
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.connectAndListen(true).catch((err) => {
        logCaughtWarning('[RealtimeTransport] PG LISTEN reconnect failed', err);
        this.scheduleReconnect();
      });
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref?.();
  }
}

export function createRealtimeTransportFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: PgListenNotifyTransportOptions = {},
): RealtimeTransport {
  const mode = resolveRealtimeTransportMode(env);
  if (mode === 'postgres') {
    return new PgListenNotifyTransport({ ...options, env });
  }
  return new MemoryRealtimeTransport(options.podId);
}

let defaultRealtimeTransport: RealtimeTransport = new MemoryRealtimeTransport();

export function getRealtimeTransport(): RealtimeTransport {
  return defaultRealtimeTransport;
}

export function setRealtimeTransport(transport: RealtimeTransport): void {
  defaultRealtimeTransport = transport;
}
