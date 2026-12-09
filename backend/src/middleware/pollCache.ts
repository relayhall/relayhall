/**
 * SHORT-TTL SINGLE-FLIGHT READ CACHE FOR POLLED ROUTES (Item 25).
 *
 * Fifty people and twenty agents keep the dashboard open at once. Every open
 * page polls the same handful of reads (the plugin bridge, notifications,
 * the event feed, task activity, the telemetry projections), and several
 * surfaces of one page often ask for the same read in the same second. This
 * middleware answers those duplicates from one computation:
 *
 *   - SINGLE-FLIGHT: while a read is being computed, an identical request
 *     waits for it instead of starting a second database round trip;
 *   - SHORT TTL: a completed 200 answer is reused for a few seconds.
 *
 * ACCOUNT- AND SCOPE-SAFE. The cache key is the route namespace, the exact
 * URL (path + query) and a digest of EVERYTHING authorization reads from the
 * request: the principal, its kind and role, the Account it acts in, the
 * credential, the login session, the authentication method, the effective
 * scopes, the delegation chain and the session role. Two requests share an
 * answer only when the server would have computed it for the same identity
 * under the same authority. A request with no resolved principal is never
 * cached. Only `200` JSON answers are stored or shared; an error is never
 * replayed to anyone, and a waiter whose leader failed computes its own.
 *
 * INVALIDATION ON WRITES. Every state-changing request (any method other
 * than GET/HEAD/OPTIONS) bumps the generation of the cache groups it can
 * affect, both when it starts and when it finishes. An entry is served only
 * while every group it depends on is still at the generation it was computed
 * under, and an answer computed while a write was in flight is never stored —
 * so a reader never sees a pre-write answer after the write has returned.
 * Telemetry ingest (`/telemetry/*` writes) bumps only the telemetry group, so
 * a fleet of agents reporting presence does not flush the board's caches;
 * every other write bumps every group. Writes that do not pass through HTTP
 * (background workers) are bounded by the TTL, which is seconds.
 *
 * Bounded memory: a hard entry ceiling with expiry sweeps; per process only.
 */
import { createHash } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

export type PollCacheGroup = 'board' | 'telemetry';

export const POLL_CACHE_DEFAULT_TTL_MS = 2_000;
export const POLL_CACHE_MAX_TTL_MS = 10_000;
const MAX_ENTRIES = 5_000;
/** A waiter never waits longer than this for a leader; it computes its own answer. */
const MAX_WAIT_MS = 15_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const NEVER_REPLAYED_HEADERS = new Set(['set-cookie', 'date', 'content-length', 'etag', 'x-request-id', 'connection']);

interface StoredAnswer {
  body: string;
  headers: Record<string, string | string[] | number>;
}

interface Entry {
  answer: StoredAnswer;
  expiresAt: number;
  generations: number[];
}

interface Flight {
  promise: Promise<StoredAnswer | null>;
}

export interface PollCacheCounters { hit: number; coalesced: number; miss: number; bypass: number; stored: number }

const entries = new Map<string, Entry>();
const flights = new Map<string, Flight>();
const generations: Record<PollCacheGroup, number> = { board: 0, telemetry: 0 };
const counters = new Map<string, PollCacheCounters>();
let now: () => number = () => Date.now();

/**
 * The process-wide TTL ceiling: `RELAYHALL_POLL_CACHE_TTL_MS` (0 disables the
 * cache; at most 10 s). In `NODE_ENV=test`, an unset variable disables the
 * cache so tests that mutate PostgreSQL directly between HTTP reads never
 * observe stale cached answers; cache tests set `RELAYHALL_POLL_CACHE_TTL_MS`
 * explicitly. Outside tests, unset = the 10 s ceiling, under which each
 * namespace uses its own TTL (default 2 s).
 */
export function pollCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RELAYHALL_POLL_CACHE_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const value = Number(raw.trim());
    if (Number.isInteger(value) && value >= 0) return Math.min(POLL_CACHE_MAX_TTL_MS, value);
  }
  if (env.NODE_ENV === 'test') return 0;
  return POLL_CACHE_MAX_TTL_MS;
}

function counterFor(namespace: string): PollCacheCounters {
  let c = counters.get(namespace);
  if (!c) { c = { hit: 0, coalesced: 0, miss: 0, bypass: 0, stored: 0 }; counters.set(namespace, c); }
  return c;
}

/** Which cache groups a state-changing request can affect. */
export function groupsAffectedBy(path: string): PollCacheGroup[] {
  const p = path.toLowerCase();
  if (p === '/telemetry' || p.startsWith('/telemetry/')) return ['telemetry'];
  return ['board', 'telemetry'];
}

export function bumpPollCacheGenerations(groups: readonly PollCacheGroup[]): void {
  for (const g of groups) generations[g] += 1;
}

function currentGenerations(groups: readonly PollCacheGroup[]): number[] {
  return groups.map((g) => generations[g]);
}

function sameGenerations(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * App-level middleware: every state-changing request bumps the generations
 * of the groups it can affect when it starts and again when it ends.
 */
export function pollCacheInvalidation(req: Request, res: Response, next: NextFunction): void {
  if (!SAFE_METHODS.has(req.method.toUpperCase())) {
    const groups = groupsAffectedBy(req.path);
    bumpPollCacheGenerations(groups);
    let bumped = false;
    const after = () => { if (!bumped) { bumped = true; bumpPollCacheGenerations(groups); } };
    res.on('finish', after);
    res.on('close', after);
  }
  next();
}

interface AuthorityView {
  userId?: unknown;
  principal?: { id?: unknown; kind?: unknown; role?: unknown; parentPrincipalId?: unknown } | null;
  scopes?: unknown;
  credentialId?: unknown;
  sessionId?: unknown;
  sessionRole?: unknown;
  authMethod?: unknown;
  delegationLinks?: unknown;
  mainAccountRole?: unknown;
  credentialAuthority?: unknown;
  isGatewayService?: unknown;
  gatewayServiceId?: unknown;
  authorizationActor?: unknown;
}

/**
 * Digest of every request fact authorization reads. `null` = no resolved
 * principal: never cached.
 */
export function authorityKey(req: Request): string | null {
  const view = req as unknown as AuthorityView;
  const principalId = view.principal?.id;
  if (typeof principalId !== 'string' || principalId === '') return null;
  const scopes = Array.isArray(view.scopes) ? [...view.scopes].map(String).sort() : view.scopes ?? null;
  const facts = {
    u: view.userId ?? null,
    p: principalId,
    k: view.principal?.kind ?? null,
    r: view.principal?.role ?? null,
    pp: view.principal?.parentPrincipalId ?? null,
    s: scopes,
    c: view.credentialId ?? null,
    ss: view.sessionId ?? null,
    sr: view.sessionRole ?? null,
    m: view.authMethod ?? null,
    d: view.delegationLinks ?? null,
    mr: view.mainAccountRole ?? null,
    ca: view.credentialAuthority ?? null,
    g: view.isGatewayService ?? null,
    gs: view.gatewayServiceId ?? null,
    a: view.authorizationActor ?? null,
  };
  try {
    return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  } catch {
    // An authority fact that cannot be serialized cannot be compared: never cache.
    return null;
  }
}

function sweep(at: number): void {
  if (entries.size < MAX_ENTRIES) return;
  for (const [key, entry] of entries) if (entry.expiresAt <= at) entries.delete(key);
  if (entries.size >= MAX_ENTRIES) {
    let excess = entries.size - MAX_ENTRIES + Math.ceil(MAX_ENTRIES / 10);
    for (const key of entries.keys()) { entries.delete(key); excess -= 1; if (excess <= 0) break; }
  }
}

function replay(res: Response, answer: StoredAnswer, outcome: 'hit' | 'coalesced'): void {
  for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
  res.setHeader('X-RelayHall-Read-Cache', outcome);
  res.status(200).type('application/json').send(answer.body);
}

export interface PollCacheOptions {
  /** Cache groups whose writes invalidate this read. Default: both. */
  groups?: readonly PollCacheGroup[];
  /** TTL for this namespace; still capped by `RELAYHALL_POLL_CACHE_TTL_MS`. */
  ttlMs?: number;
}

/**
 * Route-level middleware for one polled GET read. Place it AFTER
 * authentication and authorization (inside a protected router).
 */
export function pollReadCache(namespace: string, options: PollCacheOptions = {}) {
  const groups: readonly PollCacheGroup[] = options.groups ?? ['board', 'telemetry'];
  return function pollReadCacheMiddleware(req: Request, res: Response, next: NextFunction): void {
    const ttl = Math.min(pollCacheTtlMs(), options.ttlMs ?? POLL_CACHE_DEFAULT_TTL_MS);
    const stats = counterFor(namespace);
    if (ttl <= 0 || req.method !== 'GET') { stats.bypass += 1; next(); return; }
    const authority = authorityKey(req);
    if (!authority) { stats.bypass += 1; next(); return; }
    const key = `${namespace}\u0000${authority}\u0000${req.originalUrl}`;
    const at = now();
    const startGenerations = currentGenerations(groups);

    const cached = entries.get(key);
    if (cached) {
      if (cached.expiresAt > at && sameGenerations(cached.generations, startGenerations)) {
        stats.hit += 1;
        replay(res, cached.answer, 'hit');
        return;
      }
      entries.delete(key);
    }

    const flight = flights.get(key);
    if (flight) {
      stats.coalesced += 1;
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; next(); } }, MAX_WAIT_MS);
      flight.promise.then((answer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // A leader that failed, or whose answer a write overtook, shares nothing.
        if (answer && sameGenerations(currentGenerations(groups), startGenerations) && !res.headersSent) {
          replay(res, answer, 'coalesced');
        } else {
          next();
        }
      }, () => { if (!settled) { settled = true; clearTimeout(timer); next(); } });
      return;
    }

    stats.miss += 1;
    let resolveFlight: (answer: StoredAnswer | null) => void = () => undefined;
    const promise = new Promise<StoredAnswer | null>((resolve) => { resolveFlight = resolve; });
    flights.set(key, { promise });
    let finished = false;
    const finish = (answer: StoredAnswer | null) => {
      if (finished) return;
      finished = true;
      if (flights.get(key)?.promise === promise) flights.delete(key);
      resolveFlight(answer);
    };

    const headersBefore = new Map(Object.entries(res.getHeaders()).map(([k, v]) => [k.toLowerCase(), JSON.stringify(v)]));
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      let answer: StoredAnswer | null = null;
      if (res.statusCode === 200) {
        try {
          const text = JSON.stringify(body);
          if (typeof text === 'string') {
            const headers: StoredAnswer['headers'] = {};
            for (const [name, value] of Object.entries(res.getHeaders())) {
              const lower = name.toLowerCase();
              if (NEVER_REPLAYED_HEADERS.has(lower) || value === undefined) continue;
              if (headersBefore.get(lower) === JSON.stringify(value)) continue;
              headers[lower] = value as string | string[] | number;
            }
            answer = { body: text, headers };
          }
        } catch {
          answer = null;
        }
      }
      if (answer && sameGenerations(currentGenerations(groups), startGenerations)) {
        sweep(now());
        entries.set(key, { answer, expiresAt: now() + ttl, generations: startGenerations });
        stats.stored += 1;
        finish(answer);
      } else {
        finish(null);
      }
      return originalJson(body);
    }) as Response['json'];
    res.on('finish', () => finish(null));
    res.on('close', () => finish(null));
    next();
  };
}

/** Prometheus text exposition of the cache's own counters. */
export function renderPollCacheMetrics(): string {
  const lines = [
    '# HELP relayhall_poll_cache_requests_total Polled-read requests by cache outcome.',
    '# TYPE relayhall_poll_cache_requests_total counter',
  ];
  for (const namespace of [...counters.keys()].sort()) {
    const c = counters.get(namespace)!;
    for (const outcome of ['hit', 'coalesced', 'miss', 'bypass'] as const) {
      lines.push(`relayhall_poll_cache_requests_total{namespace="${namespace}",outcome="${outcome}"} ${c[outcome]}`);
    }
  }
  lines.push('# HELP relayhall_poll_cache_entries Cached polled-read answers held in memory.',
    '# TYPE relayhall_poll_cache_entries gauge', `relayhall_poll_cache_entries ${entries.size}`);
  return `${lines.join('\n')}\n`;
}

export function pollCacheCounters(namespace: string): PollCacheCounters {
  return { ...counterFor(namespace) };
}

export function pollCacheGroupGeneration(group: PollCacheGroup): number {
  return generations[group];
}

/** Test seam. */
export function resetPollCacheForTests(clock?: () => number): void {
  entries.clear();
  flights.clear();
  counters.clear();
  generations.board = 0;
  generations.telemetry = 0;
  now = clock ?? (() => Date.now());
}
