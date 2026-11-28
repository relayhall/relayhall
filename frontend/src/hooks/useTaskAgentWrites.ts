import { useEffect, useMemo, useRef, useState } from 'react';
import { authenticatedFetch } from '../utils/auth';
import { CLOCK_SKEW_TOLERANCE_MS } from './useTaskActivity';

/**
 * When an agent last wrote to a Task (task activity contract v2,
 * `docs/contracts/task-activity-v2.md`). This is the board's own record of
 * MCP writes, not a heartbeat: the words a surface builds from it say
 * "wrote", never that anything is running.
 */
export type AgentWriteState = 'active' | 'stale' | 'none';
export type AgentWriteByKind = 'connector' | 'agent' | 'hidden';
export interface AgentWriteBy { kind: AgentWriteByKind; label: string | null }
export interface TaskAgentWrite {
  state: AgentWriteState;
  /** The API clock when the write settled; null for `none`. */
  at: string | null;
  by: AgentWriteBy | null;
  /** How old the write was when the read was sent, on the API clock (skew within the tolerance is age zero). */
  ageAtRead?: number;
  /** performance.now() when the read was sent: a monotonic clock, so a wall-clock change cannot age or renew a row. */
  readAt?: number;
  /** performance.now() at which an `active` row turns `stale` with no refresh. */
  freshUntil?: number;
}

const API = import.meta.env.VITE_API_BASE_URL || '/api';
/** One read per surface every thirty seconds. */
export const AGENT_WRITES_REFRESH_MS = 30_000;
/** A read that has not answered in twenty seconds is abandoned. */
export const AGENT_WRITES_DEADLINE_MS = 20_000;
/** The route reads at most this many ids at once. */
export const AGENT_WRITES_BATCH = 100;
/** Nine minutes: the contract's staleAfterMs. A response naming another value is refused. */
export const AGENT_WRITE_STALE_MS = 540_000;

const STATES: readonly string[] = ['active', 'stale', 'none'];
const KINDS: readonly string[] = ['connector', 'agent', 'hidden'];

/** How old the write is now, on the monotonic clock; null for `none`. */
export function agentWriteAge(write: TaskAgentWrite, now = performance.now()): number | null {
  if (write.ageAtRead === undefined || write.readAt === undefined) return null;
  return write.ageAtRead + Math.max(0, now - write.readAt);
}

/** Scope = the viewer and the id set, nothing else: a board update to a card
 * (its title, its status, its Assignee) cannot restart the read or drop a row. */
export function agentWritesScope(ids: string[], viewer: string | null): string {
  return JSON.stringify([viewer, [...new Set(ids.map(id => id.toLowerCase()))].sort()]);
}

function validBy(by: unknown): by is AgentWriteBy {
  if (!by || typeof by !== 'object') return false;
  const { kind, label } = by as Record<string, unknown>;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return false;
  if (kind === 'hidden') return label === null;
  return label === null || typeof label === 'string';
}

export async function readTaskAgentWrites(ids: string[], signal: AbortSignal): Promise<Map<string, TaskAgentWrite>> {
  const result = new Map<string, TaskAgentWrite>();
  for (let offset = 0; offset < ids.length; offset += AGENT_WRITES_BATCH) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const batch = ids.slice(offset, offset + AGENT_WRITES_BATCH);
    const requestedAt = performance.now();
    const response = await authenticatedFetch(`${API}/tasks/agent-writes?ids=${batch.join(',')}`, { signal });
    if (!response.ok) throw new Error('Agent writes unavailable');
    const body = await response.json();
    const observedAt = Date.parse(body?.observedAt);
    if (!body?.success || !Array.isArray(body.writes) || body.writes.length > batch.length
      || !Number.isFinite(observedAt) || body.staleAfterMs !== AGENT_WRITE_STALE_MS) {
      throw new Error('Invalid agent writes response');
    }
    const allowed = new Set(batch); const seen = new Set<string>();
    for (const row of body.writes) {
      const at = typeof row?.at === 'string' ? Date.parse(row.at) : NaN;
      const bad = !row || !allowed.has(row.taskId) || seen.has(row.taskId) || !STATES.includes(row.state)
        || (row.state === 'none'
          ? row.at !== null || row.by !== null
          : !Number.isFinite(at) || at > observedAt + CLOCK_SKEW_TOLERANCE_MS || !validBy(row.by));
      if (bad) throw new Error('Invalid agent writes row');
      seen.add(row.taskId);
      if (row.state === 'none') { result.set(row.taskId, { state: 'none', at: null, by: null }); continue; }
      // Skew within the tolerance is age zero: it never adds lifetime.
      const ageAtRead = Math.max(0, observedAt - at);
      const by: AgentWriteBy = { kind: row.by.kind, label: row.by.label };
      // The server's word decides the state; the client only ever moves an
      // active row to stale when its own deadline passes, never the reverse.
      result.set(row.taskId, { state: row.state, at: row.at, by, ageAtRead, readAt: requestedAt,
        ...(row.state === 'active' ? { freshUntil: requestedAt + AGENT_WRITE_STALE_MS - ageAtRead } : {}) });
    }
    // An omitted id is unreadable or absent. It gets no row at all: never
    // "none", and never a value an earlier read returned.
  }
  return expireAgentWrites(result);
}

export function expireAgentWrites(rows: Map<string, TaskAgentWrite>, now = performance.now()): Map<string, TaskAgentWrite> {
  return new Map([...rows].map(([id, row]) => [id,
    row.state === 'active' && row.freshUntil !== undefined && row.freshUntil <= now ? { ...row, state: 'stale' as const } : row]));
}

interface Snapshot { scope: string; viewer: string | null; rows: Map<string, TaskAgentWrite> }
const EMPTY: Snapshot = { scope: '', viewer: null, rows: new Map() };

/**
 * One sequential refresh loop per surface (never one per card), every thirty
 * seconds, for the viewer and the id set. Batches of at most 100 ids; a
 * twenty-second deadline; an active row turns stale nine minutes after the
 * write on the monotonic clock even when no refresh lands; a hidden page
 * aborts the read, clears what is shown and pauses until it is visible again;
 * unmount and a scope change abort, and an obsolete answer cannot publish. A
 * failed read (the fixed 503, a timeout, a malformed answer) shows nothing
 * rather than an earlier answer, and the loop carries on.
 */
export function useTaskAgentWrites(ids: string[], viewer: string | null): Map<string, TaskAgentWrite> {
  const scope = agentWritesScope(ids, viewer);
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY);
  const latest = useRef<Snapshot>(EMPTY);
  useEffect(() => {
    const [scopeViewer, scopeIds] = JSON.parse(scope) as [string | null, string[]];
    let disposed = false; let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let shown = new Map<string, TaskAgentWrite>();
    const stop = () => { generation++; controller?.abort(); clearTimeout(timer); clearTimeout(expiryTimer); };
    const commit = (rows: Map<string, TaskAgentWrite>) => {
      latest.current = { scope, viewer: scopeViewer, rows };
      setSnapshot(latest.current);
    };
    const publish = (rows: Map<string, TaskAgentWrite>) => {
      clearTimeout(expiryTimer);
      // Reading the same write again cannot renew its display lifetime.
      for (const [id, row] of rows) {
        const old = shown.get(id);
        if (row.at && row.at === old?.at && row.freshUntil !== undefined && old.freshUntil !== undefined) {
          rows.set(id, { ...row, freshUntil: Math.min(row.freshUntil, old.freshUntil) });
        }
      }
      shown = expireAgentWrites(rows);
      commit(shown);
      const deadlines = [...shown.values()].filter(row => row.state === 'active')
        .flatMap(row => (row.freshUntil === undefined ? [] : [row.freshUntil]));
      if (deadlines.length) {
        expiryTimer = setTimeout(() => {
          if (!disposed && !document.hidden) publish(new Map(shown));
        }, Math.max(1, Math.min(...deadlines) - performance.now()));
      }
    };
    const refresh = async () => {
      if (disposed || document.hidden || scopeIds.length === 0) return;
      const current = ++generation; controller = new AbortController();
      const requestController = controller;
      const deadline = setTimeout(() => requestController.abort(), AGENT_WRITES_DEADLINE_MS);
      let abortListener: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        abortListener = () => reject(new DOMException('Aborted', 'AbortError'));
        requestController.signal.addEventListener('abort', abortListener, { once: true });
      });
      try {
        const rows = await Promise.race([readTaskAgentWrites(scopeIds, requestController.signal), aborted]);
        if (!disposed && !document.hidden && current === generation) publish(rows);
      } catch {
        if (!disposed && !document.hidden && current === generation) publish(new Map());
      } finally {
        clearTimeout(deadline);
        if (abortListener) requestController.signal.removeEventListener('abort', abortListener);
        if (!disposed && !document.hidden && current === generation) timer = setTimeout(refresh, AGENT_WRITES_REFRESH_MS);
      }
    };
    const visibility = () => {
      stop(); shown = new Map(); commit(shown);
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', visibility);
    // Rows read for the same viewer stay shown, each with its own deadline,
    // while a changed id set is read; a Task that joined the set starts empty.
    if (latest.current.scope !== '' && latest.current.viewer === scopeViewer && !document.hidden) {
      const wanted = new Set(scopeIds);
      const kept = new Map([...latest.current.rows].filter(([id]) => wanted.has(id)));
      if (kept.size > 0) publish(kept);
    }
    void refresh();
    return () => { disposed = true; stop(); document.removeEventListener('visibilitychange', visibility); };
  }, [scope]);
  return useMemo(() => {
    if (snapshot.scope === scope) return snapshot.rows;
    // Before the effect for a new scope commits: only rows of the same viewer
    // for ids still in the set, so another viewer's answer is never returned.
    const [scopeViewer, scopeIds] = JSON.parse(scope) as [string | null, string[]];
    if (snapshot.scope === '' || snapshot.viewer !== scopeViewer) return new Map<string, TaskAgentWrite>();
    const wanted = new Set(scopeIds);
    return new Map([...snapshot.rows].filter(([id]) => wanted.has(id)));
  }, [snapshot, scope]);
}
