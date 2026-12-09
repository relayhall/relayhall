import crypto from 'crypto';
import type { ExplorerViewer } from './AccessExplorerService';
import type { MapNodeKind } from './AccessMapService';

export const ACCESS_MAP_CACHE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_MAP_CACHE_MAX_ENTRIES = 5000;

interface CacheEntry<T> {
  value: T;
  storedAt: number;
}

/**
 * Bounded per-process LRU cache with fixed TTL (AM2-2, §4.2 / E1268).
 * Cache keys always include viewer identity, auth plane, scopes digest,
 * root/manage flags, feature flags, and the internal DB `authority_epoch`
 * (never exposed outside the server), so entries are never shared across
 * viewers and authority mutations invalidate immediately.
 */
export class AccessMapLruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();

  constructor(
    private readonly maxEntries: number = ACCESS_MAP_CACHE_MAX_ENTRIES,
    private readonly ttlMs: number = ACCESS_MAP_CACHE_TTL_MS,
  ) {}

  get(key: string, now: number = Date.now()): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (now - entry.storedAt > this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, now: number = Date.now()): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, storedAt: now });
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

export interface AccessMapCacheKeyInput {
  endpoint: 'categories' | 'neighbours' | 'person-card';
  epoch: string;
  viewer: ExplorerViewer;
  flags: string;
  seedNodeId: string;
  seedKind: MapNodeKind;
  queryPart: string;
}

export function buildViewerCacheDigest(viewer: ExplorerViewer): string {
  const actor = viewer.actor;
  const scopes = actor.scopes ? [...actor.scopes].sort() : null;
  const delegation = actor.delegation?.links
    ? actor.delegation.links.map((l) => ({
      id: l.principalId,
      r: l.role ?? null,
      bt: l.boundTaskId ?? null,
      br: l.boundTaskRole ?? null,
      own: l.ownExpression ?? null,
      v: l.venueProjectFilterIds ?? null,
    }))
    : null;
  const payload = JSON.stringify({
    pid: actor.principalId ?? null,
    role: actor.role ?? null,
    ls: Boolean(viewer.loginSession),
    root: viewer.loginSession === true && viewer.root === true,
    manage: viewer.manage === true,
    auth: actor.authMethod ?? null,
    sup: Boolean(actor.suppressAdministratorArm),
    scopes,
    delegation,
  });
  return crypto.createHash('sha256').update(payload).digest('base64url').slice(0, 32);
}

export function buildAccessMapCacheKey(input: AccessMapCacheKeyInput): string {
  const viewerDigest = buildViewerCacheDigest(input.viewer);
  return `${input.endpoint}|e=${input.epoch}|v=${viewerDigest}|f=${input.flags}|s=${input.seedKind}:${input.seedNodeId}|q=${input.queryPart}`;
}

/**
 * Computes a strong ETag over the admitted response body alone (RFC 7232).
 * Ephemeral timestamps (`evaluatedAt`, `lastSeenAt`) are normalized so two
 * unchanged reads yield the same ETag without ever embedding `authority_epoch`.
 */
export function computeAccessMapEtag(body: unknown): string {
  const canonical = JSON.stringify(body, (key, value) => {
    if (key === 'evaluatedAt' || key === 'lastSeenAt') return '<t>';
    return value;
  });
  const digest = crypto.createHash('sha256').update(canonical).digest('base64url').slice(0, 32);
  return `"${digest}"`;
}

export function etagMatchesIfNoneMatch(headerValue: string | string[] | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const stripWeak = (v: string): string => v.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (candidate === '*' || stripWeak(candidate) === target) return true;
  }
  return false;
}
