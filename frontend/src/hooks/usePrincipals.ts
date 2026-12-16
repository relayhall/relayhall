import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authenticatedFetch } from '../utils/auth';
import type { Principal } from '../types/task';
import type { SettingsSurfaceVisibility } from '../config/settingsNavigation';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

interface PrincipalsPagination {
  limit?: number;
  offset?: number;
  returned?: number;
  total?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
}

interface PrincipalsResponse {
  success?: boolean;
  principals?: Principal[];
  pagination?: PrincipalsPagination;
}

/** The default page size the Identities page reads `GET /principals` in. */
export const PRINCIPALS_PAGE_LIMIT = 50;

export type PrincipalSortKey = 'kind' | 'handle' | 'role' | 'harness' | 'status' | 'last-seen';
export type PrincipalSortDir = 'asc' | 'desc';

export interface UsePrincipalsOptions {
  paged?: boolean;
  enabled?: boolean;
  limit?: number;
  q?: string;
  kind?: string;
  status?: 'all' | 'active' | 'non-active';
  sort?: PrincipalSortKey;
  sortDir?: PrincipalSortDir;
}

function buildPrincipalsPageParams(
  options: {
    limit: number;
    q?: string;
    kind?: string;
    status?: 'all' | 'active' | 'non-active';
    sort?: PrincipalSortKey;
    sortDir?: PrincipalSortDir;
  },
  position?: { cursor: string | null; offset: number },
): URLSearchParams {
  const params = new URLSearchParams({ limit: String(options.limit) });
  const trimmedQ = options.q?.trim();
  if (trimmedQ) params.set('q', trimmedQ);
  if (options.kind && options.kind !== 'all') params.set('kind', options.kind);
  if (options.status && options.status !== 'all') params.set('status', options.status);
  if (options.sort) params.set('sort', options.sort);
  if (options.sortDir) params.set('sortDir', options.sortDir);
  if (position) {
    if (position.cursor) params.set('cursor', position.cursor);
    else if (position.offset > 0) params.set('offset', String(position.offset));
  }
  return params;
}

/**
 * Principal directory for attribution and Identities views.
 *
 * When `paged: true`, fetches ONE page at a time (`limit` defaults to 50) with
 * optional server-side `q`, `kind`, `status`, and `sort`, exposing `loadMore()`
 * for subsequent pages via `nextCursor` or `offset`. Without `paged: true`,
 * keeps the single unpaged read used by attribution lookups. Every consumer
 * tolerates 503 (identity substrate pre-migration) without showing an error.
 */
export function usePrincipals(options: UsePrincipalsOptions = {}) {
  const paged = options.paged === true;
  const enabled = options.enabled !== false;
  const limit = options.limit ?? PRINCIPALS_PAGE_LIMIT;
  const q = options.q ?? '';
  const kind = options.kind ?? 'all';
  const status = options.status ?? 'all';
  const sort = options.sort;
  const sortDir = options.sortDir;

  const [principals, setPrincipals] = useState<Principal[]>([]);
  /** The server's count of principals matching the active filters; null when
   *  unpaged or not yet resolved. */
  const [total, setTotal] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [loadingMore, setLoadingMore] = useState(false);
  /** True when the substrate is not available (pre-migration) — not an error. */
  const [unavailable, setUnavailable] = useState(false);
  /** True when the lookup failed. Distinct from "the directory is empty". */
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  const hasSettledRef = useRef(false);
  /** Generation counter: only the newest request may write state, so a slow
   *  response landing after a filter change cannot overwrite newer results. */
  const requestSeq = useRef(0);
  const nextCursorRef = useRef<string | null>(null);
  const offsetRef = useRef(0);
  const hasMoreRef = useRef(false);
  const loadingMoreRef = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    if (!enabled) {
      loadingMoreRef.current = false;
      if (mounted.current) {
        setLoading(false);
        setLoadingMore(false);
      }
      return;
    }
    if (!hasSettledRef.current && mounted.current) setLoading(true);
    const seq = ++requestSeq.current;
    loadingMoreRef.current = false;
    if (mounted.current) setLoadingMore(false);

    // Each outcome sets ALL three flags. Leaving one stale is how `unavailable`
    // (which renders a "not migrated" message with no retry) ended up masking a
    // later ordinary failure.
    const settle = (next: {
      principals?: Principal[];
      unavailable: boolean;
      failed: boolean;
      total?: number | null;
      hasMore?: boolean;
      nextCursor?: string | null;
    }) => {
      if (!mounted.current || seq !== requestSeq.current) return false;
      if (next.principals) {
        setPrincipals(next.principals);
        offsetRef.current = next.principals.length;
      }
      if (next.total !== undefined) setTotal(next.total);
      if (next.hasMore !== undefined) {
        hasMoreRef.current = next.hasMore;
        setHasMore(next.hasMore);
      }
      if (next.nextCursor !== undefined) nextCursorRef.current = next.nextCursor;
      setUnavailable(next.unavailable);
      setFailed(next.failed);
      return true;
    };

    try {
      const url = paged
        ? `${API_BASE}/principals?${buildPrincipalsPageParams({ limit, q, kind, status, sort, sortDir }).toString()}`
        : `${API_BASE}/principals`;
      const res = await authenticatedFetch(url);
      if (res.status === 503) {
        settle({ principals: [], total: null, hasMore: false, nextCursor: null, unavailable: true, failed: false });
        return;
      }
      if (!res.ok) {
        settle({ unavailable: false, failed: true });
        return;
      }
      const data: PrincipalsResponse = await res.json();
      const rows = Array.isArray(data.principals) ? data.principals : [];
      const page = data.pagination;
      settle({
        principals: rows,
        total: page && typeof page.total === 'number' ? page.total : null,
        hasMore: Boolean(page?.hasMore),
        nextCursor: page?.nextCursor ?? null,
        unavailable: false,
        failed: false,
      });
    } catch {
      // Attribution is decoration: a failed lookup must never break the board.
      // But it must not masquerade as an empty directory either.
      settle({ principals: [], total: null, hasMore: false, nextCursor: null, unavailable: false, failed: true });
    } finally {
      if (mounted.current && seq === requestSeq.current) {
        hasSettledRef.current = true;
        setLoading(false);
      }
    }
  }, [paged, enabled, limit, q, kind, status, sort, sortDir]);

  const loadMore = useCallback(async () => {
    if (!paged || !hasMoreRef.current || loadingMoreRef.current) return;
    const seq = requestSeq.current;
    loadingMoreRef.current = true;
    if (mounted.current) setLoadingMore(true);
    try {
      const params = buildPrincipalsPageParams(
        { limit, q, kind, status, sort, sortDir },
        { cursor: nextCursorRef.current, offset: offsetRef.current },
      );
      const res = await authenticatedFetch(`${API_BASE}/principals?${params.toString()}`);
      if (!mounted.current || seq !== requestSeq.current) return;
      if (!res.ok) {
        setFailed(true);
        return;
      }
      const data: PrincipalsResponse = await res.json();
      if (!mounted.current || seq !== requestSeq.current) return;
      const incoming = Array.isArray(data.principals) ? data.principals : [];
      setPrincipals((prev) => {
        const seen = new Set(prev.map((row) => row.id));
        const merged = [...prev];
        for (const row of incoming) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            merged.push(row);
          }
        }
        offsetRef.current = merged.length;
        return merged;
      });
      const page = data.pagination;
      if (page && typeof page.total === 'number') setTotal(page.total);
      const nextMore = Boolean(page?.hasMore && (page.nextCursor || incoming.length > 0));
      hasMoreRef.current = nextMore;
      setHasMore(nextMore);
      nextCursorRef.current = page?.nextCursor ?? null;
    } catch {
      if (mounted.current && seq === requestSeq.current) setFailed(true);
    } finally {
      if (seq === requestSeq.current) {
        loadingMoreRef.current = false;
        if (mounted.current) setLoadingMore(false);
      }
    }
  }, [paged, limit, q, kind, status, sort, sortDir]);

  useEffect(() => {
    load();
  }, [load]);

  const byId = useMemo(() => {
    const map = new Map<string, Principal>();
    for (const p of principals) map.set(p.id, p);
    return map;
  }, [principals]);

  const byHandle = useMemo(() => {
    const map = new Map<string, Principal>();
    for (const p of principals) map.set(p.handle, p);
    return map;
  }, [principals]);

  return {
    principals,
    total,
    hasMore,
    loading,
    loadingMore,
    loadMore,
    byId,
    byHandle,
    unavailable,
    failed,
    reload: load,
  };
}

/**
 * A response's `Retry-After`, in milliseconds, or null when it has none that
 * parses: delay-seconds, or an HTTP date (counted from now, never negative).
 */
export function retryAfterMsOf(res: { headers?: { get?: (name: string) => string | null } } | null | undefined): number | null {
  const raw = res?.headers?.get?.('Retry-After');
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = raw.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // An HTTP date names its weekday or month; a bare or signed number is not one.
  if (!/[A-Za-z]/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** The caller's own principal, or null while unresolved / pre-migration. */
export function useMyPrincipal() {
  const [me, setMe] = useState<Principal | null>(null);
  const [scopes, setScopes] = useState<string[] | null | undefined>(undefined);
  /**
   * What this session may hand to a bearer credential — the server's answer
   * (`GET /principals/me` -> `delegableScopes`, card 6e25ae48), never derived
   * here. `undefined` means the field has not been read yet; `null` means the
   * board answered without one, which is the shape an older board returns and
   * which every caller must handle rather than treating as an empty set.
   */
  const [delegable, setDelegable] = useState<string[] | null | undefined>(undefined);
  /**
   * WHICH SETTINGS NAVIGATION ENTRIES THIS SESSION MAY SEE — the server's
   * answer (`GET /principals/me` -> `settingsSurfaces`, card d0f030a9),
   * computed by the Access-surface arm itself and never derived here. Same
   * contract as `delegableScopes` above: `undefined` until read, `null` when
   * the board answered without one, which is what an older board and a board
   * whose catalogue read failed both return — and which the shell must handle
   * by falling back rather than by treating as an empty set.
   */
  const [settingsSurfaces, setSettingsSurfaces] = useState<SettingsSurfaceVisibility[] | null | undefined>(undefined);
  /**
   * Does this session administer plugins? The server's answer
   * (`GET /principals/me` -> `pluginAdministrator`, E1191), the same predicate
   * `GET /plugin-admin` applies. `undefined` until read; `null` when the board
   * answered without it (an older board), and the shell then asks
   * `GET /plugin-admin` as before (`hooks/useAdminAudience`).
   */
  const [pluginAdministrator, setPluginAdministrator] = useState<boolean | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);

  const [failed, setFailed] = useState(false);
  /** The failed read's `Retry-After` (milliseconds), when it carried one. */
  const [retryAfterMs, setRetryAfterMs] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef(true);
  const reload = useCallback(() => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setFailed(false);
    setRetryAfterMs(null);
    setMe(null);
    setScopes(undefined);
    setDelegable(undefined);
    setSettingsSurfaces(undefined);
    setPluginAdministrator(undefined);
    setAttempt(value => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE}/principals/me`);
        // 404 is the documented answer for an identity with no principal row
        // (legacy JWT, or pre-migration) — a valid state, not a failure.
        if (res.status === 404) return;
        if (!res.ok && !cancelled) setRetryAfterMs(retryAfterMsOf(res));
        if (!res.ok) throw new Error('Principal lookup failed');
        const data = await res.json();
        if (!cancelled && data?.principal) {
          setMe(data.principal);
          setScopes(Array.isArray(data.scopes) ? data.scopes : null);
          setDelegable(Array.isArray(data.delegableScopes) ? data.delegableScopes : null);
          setSettingsSurfaces(
            Array.isArray(data.settingsSurfaces)
              ? (data.settingsSurfaces as SettingsSurfaceVisibility[])
              : null,
          );
          setPluginAdministrator(typeof data.pluginAdministrator === 'boolean' ? data.pluginAdministrator : null);
        }
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) {
          pending.current = false;
          setLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [attempt]);

  return { me, scopes, delegableScopes: delegable, settingsSurfaces, pluginAdministrator, loading, failed, retryAfterMs, reload };
}
