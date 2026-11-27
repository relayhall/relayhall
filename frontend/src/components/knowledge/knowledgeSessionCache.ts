import type { BrowseFilters } from './KnowledgeBrowse';
import type { BrowsePage } from './knowledgeBrowse';
import type { KnowledgeAnswer } from './knowledgeModel';

export const KNOWLEDGE_CACHE_KEY_PREFIX = 'rh_kn_cache_v1:';
export const KNOWLEDGE_OPENED_KEY_PREFIX = 'rh_kn_opened_v1:';
export const KNOWLEDGE_CACHE_TTL_MS = 15 * 60 * 1000;
export const KNOWLEDGE_CACHE_MAX_ENTRIES = 10;
export const KNOWLEDGE_CACHE_MAX_BYTES = 256 * 1024;
export const KNOWLEDGE_OPENED_MAX_HANDLES = 200;

export interface CachedSearchPayload {
  kind: 'search';
  scrollY: number;
  query: string;
  askedQuery: string;
  answer: KnowledgeAnswer;
  selected: string[];
  allSources: boolean;
  kinds: string[];
  categories: string[];
  allCategories: boolean;
  includeArchive: boolean;
  includeSuperseded: boolean;
}

export interface CachedBrowsePayload {
  kind: 'browse';
  scrollY: number;
  filters: BrowseFilters;
  page: BrowsePage;
  seenCursors: string[];
  autoReads: number;
  blocked: boolean;
  stalled?: boolean;
}

export type KnowledgeSessionCachePayload = CachedSearchPayload | CachedBrowsePayload;

export type KnowledgeSessionCacheEntry = KnowledgeSessionCachePayload & {
  version: 1;
  savedAt: number;
  lastAccessedAt: number;
};

/**
 * KV-UX2 security invariant: sessionStorage must NEVER be read or written
 * before GET /principals/me resolves a non-empty principal id.
 */
export function isValidPrincipalId(principalId: string | null | undefined): principalId is string {
  return typeof principalId === 'string' && principalId.trim().length > 0;
}

export function normalizeParamsKey(paramsKey: string): string {
  const trimmed = paramsKey.trim();
  const raw = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed;
  const params = new URLSearchParams(raw);
  params.sort();
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function knowledgeCacheStorageKey(principalId: string, paramsKey: string): string {
  return `${KNOWLEDGE_CACHE_KEY_PREFIX}${String(principalId ?? "").trim()}:${normalizeParamsKey(paramsKey)}`;
}

export function knowledgeOpenedStorageKey(principalId: string): string {
  return `${KNOWLEDGE_OPENED_KEY_PREFIX}${String(principalId ?? "").trim()}`;
}

export function formatRestoredTime(savedAt: number): string {
  const date = new Date(savedAt);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function listPrincipalCacheKeys(principalId: string): string[] {
  const prefix = `${KNOWLEDGE_CACHE_KEY_PREFIX}${principalId.trim()}:`;
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    if (key && key.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

export function readKnowledgeSessionCache(
  principalId: string | null | undefined,
  paramsKey: string,
  now: number = Date.now(),
): KnowledgeSessionCacheEntry | null {
  if (!isValidPrincipalId(principalId)) return null;
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const key = knowledgeCacheStorageKey(principalId, paramsKey);
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<KnowledgeSessionCacheEntry> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      typeof parsed.savedAt !== 'number' ||
      (parsed.kind !== 'search' && parsed.kind !== 'browse')
    ) {
      sessionStorage.removeItem(key);
      return null;
    }
    if (now - parsed.savedAt > KNOWLEDGE_CACHE_TTL_MS) {
      sessionStorage.removeItem(key);
      return null;
    }
    const updated: KnowledgeSessionCacheEntry = {
      ...(parsed as KnowledgeSessionCacheEntry),
      lastAccessedAt: now,
    };
    const serialized = JSON.stringify(updated);
    if (utf8ByteLength(serialized) <= KNOWLEDGE_CACHE_MAX_BYTES) {
      sessionStorage.setItem(key, serialized);
    }
    return updated;
  } catch {
    return null;
  }
}

export function writeKnowledgeSessionCache(
  principalId: string | null | undefined,
  paramsKey: string,
  payload: KnowledgeSessionCachePayload,
  now: number = Date.now(),
): boolean {
  if (!isValidPrincipalId(principalId)) return false;
  try {
    if (typeof sessionStorage === 'undefined') return false;
    const targetKey = knowledgeCacheStorageKey(principalId, paramsKey);
    const entry: KnowledgeSessionCacheEntry = {
      ...payload,
      version: 1,
      savedAt: now,
      lastAccessedAt: now,
    };
    const serialized = JSON.stringify(entry);
    if (utf8ByteLength(serialized) > KNOWLEDGE_CACHE_MAX_BYTES) {
      sessionStorage.removeItem(targetKey);
      return false;
    }

    const existingKeys = listPrincipalCacheKeys(principalId);
    const survivors: Array<{ key: string; lastAccessedAt: number; savedAt: number }> = [];
    for (const key of existingKeys) {
      if (key === targetKey) continue;
      const raw = sessionStorage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<KnowledgeSessionCacheEntry> | null;
        if (!parsed || typeof parsed.savedAt !== 'number' || now - parsed.savedAt > KNOWLEDGE_CACHE_TTL_MS) {
          sessionStorage.removeItem(key);
          continue;
        }
        survivors.push({
          key,
          lastAccessedAt: typeof parsed.lastAccessedAt === 'number' ? parsed.lastAccessedAt : parsed.savedAt,
          savedAt: parsed.savedAt,
        });
      } catch {
        sessionStorage.removeItem(key);
      }
    }

    survivors.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.savedAt - b.savedAt || a.key.localeCompare(b.key));
    while (survivors.length >= KNOWLEDGE_CACHE_MAX_ENTRIES) {
      const oldest = survivors.shift();
      if (oldest) sessionStorage.removeItem(oldest.key);
    }

    sessionStorage.setItem(targetKey, serialized);
    return true;
  } catch {
    return false;
  }
}

export function updateKnowledgeSessionScrollY(
  principalId: string | null | undefined,
  paramsKey: string,
  scrollY: number,
  now: number = Date.now(),
): void {
  if (!isValidPrincipalId(principalId)) return;
  try {
    if (typeof sessionStorage === 'undefined') return;
    const key = knowledgeCacheStorageKey(principalId, paramsKey);
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<KnowledgeSessionCacheEntry> | null;
    if (!parsed || typeof parsed.savedAt !== 'number' || now - parsed.savedAt > KNOWLEDGE_CACHE_TTL_MS) {
      sessionStorage.removeItem(key);
      return;
    }
    const updated: KnowledgeSessionCacheEntry = {
      ...(parsed as KnowledgeSessionCacheEntry),
      scrollY,
      lastAccessedAt: now,
    };
    const serialized = JSON.stringify(updated);
    if (utf8ByteLength(serialized) <= KNOWLEDGE_CACHE_MAX_BYTES) {
      sessionStorage.setItem(key, serialized);
    }
  } catch {
    // Ignore storage errors in private mode.
  }
}

export function clearKnowledgeSessionCacheEntry(
  principalId: string | null | undefined,
  paramsKey: string,
): void {
  if (!isValidPrincipalId(principalId)) return;
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(knowledgeCacheStorageKey(principalId, paramsKey));
  } catch {
    // Ignore storage errors.
  }
}

export function readOpenedKnowledgeHandles(principalId: string | null | undefined): Set<string> {
  if (!isValidPrincipalId(principalId)) return new Set();
  try {
    if (typeof sessionStorage === 'undefined') return new Set();
    const raw = sessionStorage.getItem(knowledgeOpenedStorageKey(principalId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

export function markKnowledgeHandleOpened(
  principalId: string | null | undefined,
  handle: string,
): Set<string> {
  if (!isValidPrincipalId(principalId) || !handle) return new Set();
  try {
    if (typeof sessionStorage === 'undefined') return new Set();
    const current = [...readOpenedKnowledgeHandles(principalId)].filter((entry) => entry !== handle);
    current.push(handle);
    const bounded = current.slice(-KNOWLEDGE_OPENED_MAX_HANDLES);
    sessionStorage.setItem(knowledgeOpenedStorageKey(principalId), JSON.stringify(bounded));
    return new Set(bounded);
  } catch {
    return new Set([handle]);
  }
}

export function clearAllKnowledgeSessionStorage(): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    const keysToRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key && (key.startsWith(KNOWLEDGE_CACHE_KEY_PREFIX) || key.startsWith(KNOWLEDGE_OPENED_KEY_PREFIX))) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors when sessionStorage is unavailable.
  }
}
