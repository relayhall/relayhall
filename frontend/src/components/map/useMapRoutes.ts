import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { computeMapRoutes, mapRoutesSignature, pendingMapRoute, snapshotMapRoutes,
  type MapRoutesInput } from './computeMapRoutes';
import { MapRoutesWorkerClient } from './mapRoutesWorkerClient';
import { MapRouteCache, ROUTE_COALESCE_MAX_MS, ROUTE_COALESCE_MS, routeContextKey,
  type CachedRoute, type RoutePlan } from './mapRouteCache';
import type { EdgeRoute } from './mapGraphModel';

export type MapRouteRow = EdgeRoute & { pending: boolean };

/**
 * The Map's connections, routed off the main thread and held in a cache
 * (owner ruling E804). A live update never blanks or flashes them:
 * - a route is reused while its edge and both endpoints' geometry are
 *   unchanged, and only the edges that changed are routed again;
 * - while those are routed, the path already drawn for the same relationship
 *   stays drawn, and the routing waits for a burst of updates to settle
 *   (ROUTE_COALESCE_MS) so the burst costs one recompute;
 * - "pending" (the toolbar's "Calculating connections…") belongs to the first
 *   routing of a view, never to a live update.
 * Authority scope still governs everything: a scope change empties the cache
 * and every drawn path, and an input of null draws nothing.
 */
export function useMapRoutes(raw: MapRoutesInput | null, scope: string) {
  const signature = raw ? mapRoutesSignature(raw) : null;
  const input = useMemo(() => raw ? snapshotMapRoutes(raw) : null, [signature]);
  const [supportsWorker] = useState(() => typeof Worker !== 'undefined');
  const [retryVersion, setRetryVersion] = useState(0);
  const enabled = Boolean(input?.requests.length);
  const generation = useMemo(() => ({}), [enabled, scope, retryVersion]);
  const [fault, setFault] = useState<{ generation: object; error: Error } | null>(null);
  const [cacheVersion, setCacheVersion] = useState(0);
  const cacheRef = useRef<MapRouteCache | null>(null);
  if (!cacheRef.current) cacheRef.current = new MapRouteCache();
  const cache = cacheRef.current;
  const clientRef = useRef<MapRoutesWorkerClient | null>(null);
  /** The context whose first routing has been accepted: later changes are live updates. */
  const settledRef = useRef<string | null>(null);
  /** The route last drawn for each relationship, kept on screen while it is re-routed. */
  const shownRef = useRef<{ context: string | null; routes: Map<string, CachedRoute> }>({ context: null, routes: new Map() });
  const pendingSinceRef = useRef<number | null>(null);
  const current = useRef({ generation, scope });
  current.current = { generation, scope };

  const context = input ? routeContextKey(input, scope) : null;
  const plan = useMemo<RoutePlan | null>(() => {
    if (!input) { cache.clear(); return null; }
    return cache.plan(input, scope);
  }, [cache, input, scope, cacheVersion]);

  useEffect(() => {
    if (!supportsWorker || !enabled) return;
    let live = true;
    const client = new MapRoutesWorkerClient(undefined, error => {
      if (live && current.current.generation === generation && error.name !== 'AbortError') setFault({ generation, error });
    });
    clientRef.current = client;
    return () => { live = false; client.dispose(); if (clientRef.current === client) clientRef.current = null; };
  }, [supportsWorker, enabled, generation]);

  useEffect(() => {
    if (!supportsWorker || !enabled || !plan || !clientRef.current) return;
    if (!plan.misses.length) { pendingSinceRef.current = null; return; }
    const client = clientRef.current;
    const planContext = routeContextKey(plan.input, scope);
    const now = Date.now();
    if (pendingSinceRef.current === null) pendingSinceRef.current = now;
    // The first routing of a view runs at once; a live update waits for its burst.
    const delay = settledRef.current === planContext
      ? Math.max(0, Math.min(ROUTE_COALESCE_MS, pendingSinceRef.current + ROUTE_COALESCE_MAX_MS - now)) : 0;
    const submit = () => {
      pendingSinceRef.current = null;
      const job = client.submit(MapRouteCache.batch(plan));
      // A newer batch supersedes this one: the client rejects it with an
      // AbortError and its result is discarded (the newer batch routes the
      // current geometry). A new client (scope, retry, authority loss) does
      // the same. The drawn paths stay on screen meanwhile.
      job.result.then(rows => {
        if (clientRef.current !== client || current.current.generation !== generation) return;
        cache.store(plan, current.current.scope, rows);
        settledRef.current = planContext;
        setFault(null);
        setCacheVersion(value => value + 1);
      }, error => {
        if (clientRef.current === client && current.current.generation === generation && error?.name !== 'AbortError') {
          setFault({ generation, error: error instanceof Error ? error : new Error('Map connections failed') });
        }
      });
    };
    if (delay === 0) { submit(); return; }
    const timer = window.setTimeout(submit, delay);
    return () => window.clearTimeout(timer);
  }, [supportsWorker, enabled, plan, scope, generation, cache]);

  // Compatibility only (no Worker). Actual worker failures never run routing on the UI thread.
  const view = useMemo<RoutePlan | null>(() => {
    if (supportsWorker || !plan || !plan.misses.length) return plan;
    cache.store(plan, scope, computeMapRoutes(MapRouteCache.batch(plan)));
    if (context) settledRef.current = context;
    return cache.plan(plan.input, scope);
  }, [supportsWorker, plan, cache, scope, context]);

  const error = fault?.generation === generation ? fault.error : null;
  const rows = useMemo<Map<string, MapRouteRow>>(() => {
    const shown = shownRef.current;
    if (!input || !view) { shown.context = null; shown.routes = new Map(); return new Map(); }
    // Paths are only carried across a live update, never across a scope,
    // organization or zoom-band change.
    if (shown.context !== context) { shown.context = context; shown.routes = new Map(); }
    const next = new Map<string, CachedRoute>();
    const result = new Map<string, MapRouteRow>();
    input.requests.forEach((request, i) => {
      const route = view.held[i] ?? shown.routes.get(request.key);
      if (route) { next.set(request.key, route); result.set(request.key, route); }
      else result.set(request.key, { ...pendingMapRoute(request.source, request.target), pending: true });
    });
    shown.routes = next;
    return result;
  }, [input, view, context]);
  const misses = view?.misses.length ?? 0;
  const complete = !enabled || (!error && misses === 0);
  const retry = useCallback(() => { setFault(null); setRetryVersion(value => value + 1); }, []);
  return {
    rows,
    /** True only while a view's FIRST routing runs; live updates never set it. */
    pending: enabled && !error && misses > 0 && settledRef.current !== context,
    error,
    retry,
    complete,
  };
}
