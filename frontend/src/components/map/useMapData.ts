import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useWebSocket } from '../../hooks/useWebSocket';
import type { Task } from '../../types/task';
import { fetchMapGraph, type MapGraphQuery, type MapGraphResponse } from './mapGraphApi';
import { uniqueMapEdges, type MapGraph, type MapTaskProgress } from './mapGraphModel';
import { countSubtaskStatuses, subtasksDone } from '../tasks/SubtaskProgressBar';

/**
 * The Map's data lifecycle (design 77950a97 §8): ONE read, WS patch-in-place,
 * and a debounced delta reconcile — kept apart from view state and from DOM
 * interaction so the three cannot interfere. Every late round of the
 * abandoned attempt was an interference bug BETWEEN interleaved lifecycles,
 * not a bug within one (diagnosis 7fa7e605 §C).
 */

/**
 * THE LOD TABLE — one pure function, no branching anywhere else.
 *
 * §5 AMENDMENT (design 77950a97): the summary row loads for the full filtered
 * scope at EVERY zoom, and tiles never unmount. Level of detail therefore
 * governs RENDERING ONLY; it has no say over fetching. That single decision
 * removes the entire class of defects the old tier matrix produced — the
 * tier-1 full fetch (review eac02957 B2), the aggregate/task race, and
 * gating on the wrong query (round-11 findings).
 */
export type DetailBand = 'far' | 'overview' | 'mid' | 'close';

export const DETAIL_THRESHOLDS = {
  /** below → far: status-tinted shapes, agent dots, edges. */
  overview: 0.34,
  /** ≥ → mid: + title */
  mid: 0.6,
  /** ≥ → close: + report pills, goal lines, agent names (§5) */
  close: 1.1,
} as const;

export function detailBandFor(scale: number): DetailBand {
  if (scale < DETAIL_THRESHOLDS.overview) return 'far';
  if (scale < DETAIL_THRESHOLDS.mid) return 'overview';
  if (scale < DETAIL_THRESHOLDS.close) return 'mid';
  return 'close';
}

/** What each band draws. A pure table so the contract is readable and testable. */
export const DETAIL_MATRIX: Readonly<Record<DetailBand, {
  title: boolean; meta: boolean; progress: boolean; reports: boolean; goalLine: boolean; agentName: boolean;
}>> = {
  far: { title: false, meta: false, progress: false, reports: false, goalLine: false, agentName: false },
  overview: { title: true, meta: false, progress: false, reports: false, goalLine: false, agentName: false },
  mid: { title: true, meta: true, progress: true, reports: false, goalLine: false, agentName: false },
  close: { title: true, meta: true, progress: true, reports: true, goalLine: true, agentName: true },
};

/**
 * The agent's NAME only. The WS payload carries the whole active-agent object
 * (session key, pid, log path); the map shows and stores nothing but the name,
 * matching what the server projects into the graph read.
 */


/**
 * Subtask counts in the shape the tile bar consumes, as the graph read sends
 * them (done = completed or skipped, plus a count per state, E795); null when
 * there is nothing to show.
 */
function progressOf(subtasks: Task['subtasks']): MapTaskProgress | null {
  const total = subtasks.length;
  if (total === 0) return null;
  const byStatus = countSubtaskStatuses(subtasks);
  return { done: subtasksDone(byStatus), total, byStatus };
}

const PULSE_MS = 1400;
const DELTA_DEBOUNCE_MS = 300;
const MAX_ADMISSION_READS = 3;

export interface UseMapDataResult {
  graph: MapGraph;
  /** Invalidates supplementary layout membership even before its first response. */
  authorityEpoch: number;
  /** A whole read has succeeded for this mount, scope and authority epoch. */
  authorityReady: boolean;
  generatedAt: string | null;
  fullCount: number;
  isLoading: boolean;
  error: Error | null;
  /** Ids pulsing from a live change (§6: motion means something happened). */
  pulsed: ReadonlySet<string>;
  /** Bumped on live `task.updated` events so Map session activity clears glow without waiting for the 30s poll. */
  activityRefreshEpoch: number;
  refetch: () => void;
}

export function useMapData(query: MapGraphQuery): UseMapDataResult {
  const queryClient = useQueryClient();
  const [authorityEpoch, setAuthorityEpoch] = useState(0);
  const [activityRefreshEpoch, setActivityRefreshEpoch] = useState(0);
  const [observerId] = useState(() => crypto.randomUUID());
  const queryScope = JSON.stringify(query);
  const graphKey = useMemo(() => ['map-graph', queryScope, observerId, authorityEpoch] as const,
    [queryScope, observerId, authorityEpoch]);
  // Cache writes from socket events are not evidence of a successful read.
  const admission = useMemo(() => ({ ready: false, revision: 0, exhausted: false, wholeRead: null as object | null }), [graphKey]);
  const admissionRef = useRef(admission);
  admissionRef.current = admission;

  // Manual delta reads are outside React Query's cancellation lifecycle.
  // Abort for efficiency AND reject late completions, including transports
  // that finish despite cancellation, before they can restore old authority.
  const reconcileGenerationRef = useRef(0);
  const reconcileAbortRef = useRef<AbortController | null>(null);
  const deltaTimerRef = useRef<number | null>(null);
  const cancelReconcile = useCallback(() => {
    reconcileGenerationRef.current += 1;
    reconcileAbortRef.current?.abort();
    reconcileAbortRef.current = null;
    if (deltaTimerRef.current !== null) window.clearTimeout(deltaTimerRef.current);
    deltaTimerRef.current = null;
  }, []);
  useEffect(() => cancelReconcile, [graphKey, cancelReconcile]);

  const graphQuery = useQuery({
    queryKey: graphKey,
    queryFn: async ({ signal }) => {
      cancelReconcile();
      // A background whole read within this mount/scope/authority epoch may
      // replace an already admitted snapshot. Keep that snapshot qualified
      // while it loads so parent renders do not unmount moving members.
      // Explicit refresh, scope changes, reconnect/focus and authority events
      // create a fresh admission object; failures below revoke this one.
      const readOwner = {};
      admission.wholeRead = readOwner;
      try {
        // A socket event during the read may postdate its database snapshot.
        // Finish with one uncontested whole read rather than drop that event
        // or run a competing manual whole read against the same cache key.
        for (let attempt = 0; attempt < MAX_ADMISSION_READS; attempt += 1) {
          const revision = admission.revision;
          const whole = await fetchMapGraph(query, undefined, signal);
          if (signal.aborted) return whole;
          if (revision !== admission.revision) continue;
          admission.ready = true;
          return whole;
        }
        admission.exhausted = true;
        throw new Error('Map changed during loading. Retry when updates settle.');
      } catch (error) {
        if (!signal.aborted) admission.ready = false;
        throw error;
      } finally {
        if (admission.wholeRead === readOwner) admission.wholeRead = null;
      }
    },
    staleTime: 15_000,
    retry: false,
    // Old scopes and epochs must not accumulate or survive a remount.
    gcTime: 0,
  });

  const [pulsed, setPulsed] = useState<ReadonlySet<string>>(() => new Set());
  const pulseTimers = useRef(new Map<string, number>());
  const pulse = useCallback((id: string) => {
    setPulsed(previous => new Set(previous).add(id));
    const existing = pulseTimers.current.get(id);
    if (existing !== undefined) window.clearTimeout(existing);
    pulseTimers.current.set(id, window.setTimeout(() => {
      pulseTimers.current.delete(id);
      setPulsed(previous => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }, PULSE_MS));
  }, []);
  useEffect(() => () => {
    pulseTimers.current.forEach(timer => window.clearTimeout(timer));
    pulseTimers.current.clear();
  }, []);

  // The sync anchor is a REF, read at fire time. Reading it from render state
  // is what let a stale value schedule a full refetch.
  // The anchor belongs to ONE scope: reusing scope A's generatedAt as the
  // delta anchor for scope B asks the server "what changed since then"
  // about a different question entirely.
  const lastSyncRef = useRef<string | null>(null);
  const anchorKeyRef = useRef<string>('');
  useEffect(() => {
    const key = JSON.stringify(graphKey);
    if (anchorKeyRef.current !== key) {
      anchorKeyRef.current = key;
      lastSyncRef.current = null;
    }
  }, [graphKey]);
  useEffect(() => {
    if (graphQuery.data?.generatedAt) lastSyncRef.current = graphQuery.data.generatedAt;
  }, [graphQuery.data]);

  const queryRef = useRef(query);
  queryRef.current = query;
  const graphKeyRef = useRef(graphKey);
  graphKeyRef.current = graphKey;

  const scheduleDeltaReconcile = useCallback(() => {
    admissionRef.current.revision += 1;
    cancelReconcile();
    deltaTimerRef.current = window.setTimeout(async () => {
      deltaTimerRef.current = null;
      const currentAdmission = admissionRef.current;
      // Display qualification and read ownership are separate. The active
      // whole read observes revision changes and serializes its replacement;
      // a debounce must not start a competing delta against that snapshot.
      if (currentAdmission.wholeRead) return;
      if (!currentAdmission.ready) {
        // The in-flight query owns whole reads and incorporates intervening
        // events. A failed query is retried under a fresh authority identity.
        if (!currentAdmission.exhausted
          && queryClient.getQueryState(graphKeyRef.current)?.fetchStatus !== 'fetching') {
          setAuthorityEpoch(value => value + 1);
        }
        return;
      }
      const since = currentAdmission.ready ? lastSyncRef.current : null;
      const key = graphKeyRef.current;
      const scope = queryRef.current;
      const generation = reconcileGenerationRef.current;
      const controller = new AbortController();
      reconcileAbortRef.current = controller;
      const isCurrent = () => !controller.signal.aborted
        && generation === reconcileGenerationRef.current
        && key === graphKeyRef.current;
      try {
        const delta = await fetchMapGraph(scope, since ?? undefined, controller.signal);
        if (!isCurrent()) return;
        if (!since) {
          currentAdmission.ready = true;
          queryClient.setQueryData<MapGraphResponse>(key, delta);
          lastSyncRef.current = delta.generatedAt;
          return;
        }
        const existing = queryClient.getQueryData<MapGraphResponse>(key);
        // A PARTIAL read may not define a scope it never saw whole. With no
        // cache to merge into, "everything changed since T" would install a
        // one-or-two-task map as the entire estate.
        if (!existing && since) {
          const whole = await fetchMapGraph(scope, undefined, controller.signal);
          if (!isCurrent()) return;
          queryClient.setQueryData<MapGraphResponse>(key, whole);
          lastSyncRef.current = whole.generatedAt;
          return;
        }
        let merged: MapGraphResponse | undefined;
        queryClient.setQueryData<MapGraphResponse>(key, previous => {
          if (!previous) { merged = delta; return delta; }
          const byId = new Map(previous.nodes.map(node => [node.id, node]));
          for (const node of delta.nodes) byId.set(node.id, node);
          // Progress for tasks whose subtasks moved without their row moving.
          // This is the only path by which a progress-only change reaches the
          // screen; Task metadata changes ride on their own updated node.
          const taxonomyById = new Map((delta.taxonomy ?? []).map(row => [row.id, row]));
          const nodes = [...byId.values()].map(node => {
            const taxonomy = taxonomyById.get(node.id);
            return taxonomy ? { ...node, progress: taxonomy.progress } : node;
          });
          merged = {
            ...previous,
            nodes,
            // Edges, phases and reports arrive whole for the scope, so they
            // replace — a rename, a removed dependency or an unlinked Report
            // must not linger.
            edges: delta.edges,
            phases: delta.phases,
            reports: delta.reports,
            ...(delta.archivedFinished !== undefined
              ? { archivedFinished: delta.archivedFinished }
              : !scope.includeArchived && previous.archivedFinished
                ? { archivedFinished: previous.archivedFinished }
                : { archivedFinished: undefined }),
            generatedAt: delta.generatedAt,
            fullCount: delta.fullCount,
          };
          return merged;
        });
        lastSyncRef.current = delta.generatedAt;
        // The route documents fullCount as the deletion signal: v1 emits no
        // tombstones, so a merged graph holding MORE nodes than the server
        // counts is carrying ghosts. Fall back to a whole read.
        if (merged && merged.nodes.length > delta.fullCount) {
          const whole = await fetchMapGraph(scope, undefined, controller.signal);
          if (!isCurrent()) return;
          queryClient.setQueryData<MapGraphResponse>(key, whole);
          lastSyncRef.current = whole.generatedAt;
        }
      } catch {
        // The next event retries; a failed reconcile must never blank the map.
      } finally {
        if (reconcileAbortRef.current === controller) reconcileAbortRef.current = null;
      }
    }, DELTA_DEBOUNCE_MS);
  }, [queryClient, cancelReconcile]);

  const invalidateGraph = useCallback(() => {
    admissionRef.current.ready = false;
    setAuthorityEpoch(value => value + 1);
    cancelReconcile();
    lastSyncRef.current = null;
    void queryClient.invalidateQueries({ queryKey: ['map-graph'], refetchType: 'none' });
  }, [queryClient, cancelReconcile]);

  const patchNode = useCallback((task: Task) => {
    if (!admissionRef.current.ready) { scheduleDeltaReconcile(); return; }
    if (admissionRef.current.wholeRead) admissionRef.current.revision += 1;
    let known = false;
    let mayHaveLeftScope = false;
    queryClient.setQueryData<MapGraphResponse>(graphKeyRef.current, previous => {
      if (!previous) return previous;
      const current = previous.nodes.find(node => node.id === task.id);
      known = Boolean(current);
      if (!current) return previous;
      // Membership is the SERVER's decision. A patch that changes a field
      // the filter selects on (project, phase, status, priority) may have
      // moved the task out of scope entirely — patching it in place would
      // render it in a lane the current filter excludes.
      mayHaveLeftScope =
        (task.project ?? null) !== current.project ||
        (task.phaseId ?? null) !== current.phaseId ||
        task.status !== current.status ||
        task.priority !== current.priority;
      return {
        ...previous,
        nodes: previous.nodes.map(node => node.id === task.id ? {
          ...node,
          title: task.title,
          status: task.status,
          priority: task.priority,
          project: task.project ?? null,
          phaseId: task.phaseId ?? null,
          updated: (task as { updated?: string }).updated ?? node.updated,
          // §3 liveness and progress patch in place too. An agent pickup is
          // an ordinary event on a task already in scope: it changes no
          // membership field, so it would otherwise schedule no reconcile and
          // the every-zoom badge would sit stale until something else moved.
          // A payload that OMITS the field must not clear it, so each is
          // applied only when the key is actually present.
          agent: null, // Retired Task JSON is never a working-agent signal.
          ...(Array.isArray(task.subtasks) ? { progress: progressOf(task.subtasks) } : {}),
        } : node),
      };
    });
    if (known) {
      pulse(task.id);
      // A scope-relevant field moved: let the server re-decide membership.
      if (mayHaveLeftScope) scheduleDeltaReconcile();
    } else {
      // Unknown membership — created, or newly matching the filter. Only
      // the server can decide whether it belongs in scope.
      scheduleDeltaReconcile();
    }
  }, [queryClient, pulse, scheduleDeltaReconcile]);

  const removeNode = useCallback((taskId: string) => {
    if (!admissionRef.current.ready) { scheduleDeltaReconcile(); return; }
    if (admissionRef.current.wholeRead) admissionRef.current.revision += 1;
    queryClient.setQueryData<MapGraphResponse>(graphKeyRef.current, previous => previous ? {
      ...previous,
      nodes: previous.nodes.filter(node => node.id !== taskId),
      edges: previous.edges.filter(edge => edge.from !== taskId && edge.to !== taskId),
    } : previous);
  }, [queryClient, scheduleDeltaReconcile]);

  const { subscribe, connected } = useWebSocket();
  useEffect(() => {
    const onUpsert = (msg: { task?: Task }) => {
      if (msg?.task?.id) {
        patchNode(msg.task);
        setActivityRefreshEpoch(value => value + 1);
      } else {
        scheduleDeltaReconcile();
      }
    };
    const onRemove = (msg: { task?: { id?: string }; taskId?: string; id?: string }) => {
      // The production broadcaster emits `{ id }` for deletion and archival
      // (review eac02957 B1 — the client used to read task.id and prune
      // nothing). Older shapes stay tolerated.
      const id = msg?.task?.id ?? msg?.taskId ?? msg?.id;
      if (id) removeNode(id);
      else scheduleDeltaReconcile();
    };
    const subs = [
      subscribe('task.updated', onUpsert),
      subscribe('task.created', onUpsert),
      subscribe('task.deleted', onRemove),
      subscribe('task.archived', event => {
        if (queryRef.current.includeArchived) scheduleDeltaReconcile();
        else { onRemove(event); scheduleDeltaReconcile(); }
      }),
      subscribe('tasks.updated', scheduleDeltaReconcile),
      subscribe('project.authority_changed', invalidateGraph),
    ];
    return () => subs.forEach(unsubscribe => unsubscribe?.());
  }, [subscribe, patchNode, removeNode, scheduleDeltaReconcile, invalidateGraph]);

  // Whole reads reset outstanding manual deltas as well as React Query reads.
  useEffect(() => {
    if (connected) invalidateGraph();
  }, [connected, invalidateGraph]);
  useEffect(() => {
    const onFocus = invalidateGraph;
    if (typeof window === 'undefined') return;
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [invalidateGraph]);

  const authorityReady = admission.ready && graphQuery.isSuccess && !graphQuery.error;
  const data = authorityReady ? graphQuery.data : undefined;
  const graph = useMemo<MapGraph>(() => ({
    nodes: data?.nodes ?? [],
    // One edge per relationship identity, for every consumer at once: the
    // read can list a relationship twice (card cae8dfe1, absorbed 01282f30).
    edges: uniqueMapEdges(data?.edges ?? []),
    phases: data?.phases ?? [],
    reports: data?.reports ?? [],
    ...(data?.archivedFinished ? { archivedFinished: data.archivedFinished } : {}),
  }), [data]);

  return {
    graph,
    authorityEpoch,
    authorityReady,
    generatedAt: data?.generatedAt ?? null,
    fullCount: data?.fullCount ?? 0,
    isLoading: graphQuery.isLoading,
    error: (graphQuery.error as Error | null) ?? null,
    pulsed,
    activityRefreshEpoch,
    refetch: invalidateGraph,
  };
}
