import { useEffect, useMemo, useRef, useState } from 'react';
import { authenticatedFetch } from '../utils/auth';
import type { Task } from '../types/task';
import { CLOCK_SKEW_TOLERANCE_MS } from './useTaskActivity';

/**
 * Which agent SESSIONS are on a Task (telemetry design v3 section 4.3, plane 4;
 * `GET /tasks/session-activity`). A session is linked to a Task by the board's
 * own record — an MCP call that named the Task, or a verified envelope
 * correlation — never by a guess. Without `services:read` the server hides who,
 * which models and how much spend (`by.kind = 'hidden'`, null tokens); another
 * Account's sessions on a shared Task are omitted entirely (TQ5 A).
 */
export type TaskSessionState = 'active' | 'idle' | 'stale' | 'finished';
export type TaskSessionActivityState = TaskSessionState | 'none';
export type TaskSessionByKind = 'connector' | 'agent' | 'hidden';
export interface TaskSessionBy { kind: TaskSessionByKind; label: string | null }
/** Money stays a string end to end, as on Stats; the basis is always shown. */
export interface TaskSessionCost { currency: string | null; basis: string; amount: string; events: number }

/** TRM Shepherd execution delta v2 section 6: the Task role a run's Agent was minted for. */
export type TaskSessionAgentRole = 'implementer' | 'verifier' | 'shepherd';
const AGENT_ROLES: readonly string[] = ['implementer', 'verifier', 'shepherd'];

export interface TaskConnectedNativePeer {
  linkId: string;
  connectorId: string;
  sourceProduct: string;
  sessionRef: string;
  bindingSource: string;
  state: TaskSessionState;
  models: string[];
  efforts: string[];
  allTokens: number;
  allTokensUnknownConvention: number;
  cost: TaskSessionCost[];
  sharedTaskCount: number;
}

export interface TaskConnectedNativeTotals {
  sessionCount: number;
  allTokens: number;
  allTokensUnknownConvention: number;
  models: string[];
  efforts: string[];
  cost: TaskSessionCost[];
  sharedWithOtherTasks: boolean;
}

export interface TaskLinkedSession {
  sessionRef: string | null;
  connectorId: string | null;
  sourceProduct: string;
  state: TaskSessionState;
  by: TaskSessionBy;
  /** Absent from an older board's answer; null for a Connector's own session or a read without detail. */
  agentRole?: TaskSessionAgentRole | null;
  linkSource: string;
  startedAt: string;
  lastSeenAt: string;
  lastWriteAt: string | null;
  /** Task-local last event timestamp (ISO-8601); omitted on older boards. */
  lastTaskActivityAt?: string;
  /** False once a focused session moves to another Task >3s later; omitted on older boards. */
  isFocusedTask?: boolean;
  durationMs: number;
  models: string[];
  efforts: string[];
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  cost: TaskSessionCost[];
  /** Verified cross-channel native peers linked to this session (detail view only; separate from totals). */
  connectedPeers?: TaskConnectedNativePeer[];
  /** performance.now() at which a live (active or idle) session turns stale with no refresh. */
  freshUntil?: number;
}

export interface TaskSessionTotals {
  wallClockMs: number;
  sessionRunMs: number;
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  models: string[];
  efforts: string[];
  cost: TaskSessionCost[];
}

export interface TaskSessionActivity {
  taskId: string;
  activeCount: number;
  idleCount: number;
  staleCount: number;
  finishedCount: number;
  state: TaskSessionActivityState;
  needsAttention: boolean;
  /** At most five recent sessions (the activity read) or one page (the Task read). */
  sessions: TaskLinkedSession[];
  totals: TaskSessionTotals;
  /** Separate aggregate of verified connected native peers (never folded into `totals` or split per Task). */
  connectedNativeTotals?: TaskConnectedNativeTotals;
  truncated: boolean;
  /** performance.now() at which every live session of the row turns stale with no refresh. */
  freshUntil?: number;
}

/** One Task's full list (`GET /tasks/{id}/sessions`). */
export interface TaskSessionList extends TaskSessionActivity {
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
}

const API = import.meta.env.VITE_API_BASE_URL || '/api';
/** One read per surface every thirty seconds. */
export const SESSION_ACTIVITY_REFRESH_MS = 30_000;
/** A read that has not answered in twenty seconds is abandoned. */
export const SESSION_ACTIVITY_DEADLINE_MS = 20_000;
/** The route reads at most this many ids at once. */
export const SESSION_ACTIVITY_BATCH = 100;
/** Nine minutes: the route's staleAfterMs (TELEMETRY_STALE_MS). A response naming another value is refused. */
export const SESSION_ACTIVITY_STALE_MS = 540_000;

const SESSION_STATES: readonly string[] = ['active', 'idle', 'stale', 'finished'];
const ROW_STATES: readonly string[] = [...SESSION_STATES, 'none'];
const KINDS: readonly string[] = ['connector', 'agent', 'hidden'];

/**
 * The statuses whose cards read session activity: In Progress always, and
 * Review and Stuck because a session may still be running on them (the card
 * then shows the line only while a session is active).
 */
export function sessionActivityApplies(task: { status: Task['status'] | string }): boolean {
  return task.status === 'in-progress' || task.status === 'review' || task.status === 'stuck';
}

/** Number of linked sessions actively focused on and writing to this Task over MCP (`mcp_write`). */
export function activeWorkSessionCount(activity: TaskSessionActivity | undefined | null): number {
  if (!activity) return 0;
  return activity.sessions.filter(
    session => session.state === 'active'
      && session.linkSource === 'mcp_write'
      && session.isFocusedTask !== false,
  ).length;
}

/** True when a globally active linked session has moved focus to another Task. */
export function isSessionActiveElsewhere(session: Pick<TaskLinkedSession, 'state' | 'isFocusedTask'>): boolean {
  return session.state === 'active' && session.isFocusedTask === false;
}

/** True only when at least one active session wrote directly to this Task (`linkSource === 'mcp_write'`). */
export function hasActiveWorkSession(activity: TaskSessionActivity | undefined | null): boolean {
  return activeWorkSessionCount(activity) > 0;
}

/** Whether a card of this status shows the session line for this row (otherwise the agent-write line). */
export function sessionLineApplies(status: string, activity: TaskSessionActivity | undefined | null): activity is TaskSessionActivity {
  if (!activity || activity.sessions.length === 0) return false;
  if (status === 'in-progress') return true;
  return (status === 'review' || status === 'stuck') && hasActiveWorkSession(activity);
}

/** Scope = the viewer and the id set, nothing else (as for agent writes). */
export function sessionActivityScope(ids: string[], viewer: string | null): string {
  return JSON.stringify([viewer, [...new Set(ids.map(id => id.toLowerCase()))].sort()]);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isTokens = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

function validBy(by: unknown): by is TaskSessionBy {
  if (!by || typeof by !== 'object') return false;
  const { kind, label } = by as Record<string, unknown>;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return false;
  if (kind === 'hidden') return label === null;
  return label === null || typeof label === 'string';
}

function validCost(value: unknown): value is TaskSessionCost[] {
  return Array.isArray(value) && value.every(row => Boolean(row) && typeof row === 'object'
    && (row.currency === null || typeof row.currency === 'string')
    && typeof row.basis === 'string' && typeof row.amount === 'string' && isCount(row.events));
}

function withoutDeadline<T extends { freshUntil?: number }>(value: T): T {
  const copy = { ...value };
  delete copy.freshUntil;
  return copy;
}

function parseSession(raw: unknown, observedAt: number, requestedAt: number): TaskLinkedSession {
  const row = raw as Record<string, unknown> | null;
  if (!row || typeof row !== 'object'
    || !(row.sessionRef === null || typeof row.sessionRef === 'string')
    || !(row.connectorId === null || typeof row.connectorId === 'string')
    || typeof row.sourceProduct !== 'string' || typeof row.state !== 'string' || !SESSION_STATES.includes(row.state)
    || !validBy(row.by) || typeof row.linkSource !== 'string'
    || !isTime(row.startedAt) || !isTime(row.lastSeenAt) || !(row.lastWriteAt === null || isTime(row.lastWriteAt))
    || !(row.lastTaskActivityAt === undefined || isTime(row.lastTaskActivityAt))
    || !(row.isFocusedTask === undefined || typeof row.isFocusedTask === 'boolean')
    || !(typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0)
    || !isStrings(row.models) || !isStrings(row.efforts)
    || !isTokens(row.allTokens) || !isTokens(row.allTokensUnknownConvention) || !validCost(row.cost)
    || Date.parse(row.lastSeenAt) > observedAt + CLOCK_SKEW_TOLERANCE_MS) {
    throw new Error('Invalid session activity session');
  }
  const state = row.state as TaskSessionState;
  const by = row.by as TaskSessionBy;
  const session: TaskLinkedSession = {
    sessionRef: row.sessionRef as string | null,
    connectorId: row.connectorId as string | null,
    sourceProduct: row.sourceProduct,
    state,
    by: { kind: by.kind, label: by.label },
    agentRole: typeof row.agentRole === 'string' && AGENT_ROLES.includes(row.agentRole)
      ? row.agentRole as TaskSessionAgentRole : null,
    linkSource: row.linkSource,
    startedAt: row.startedAt,
    lastSeenAt: row.lastSeenAt,
    lastWriteAt: row.lastWriteAt as string | null,
    ...(typeof row.lastTaskActivityAt === 'string' ? { lastTaskActivityAt: row.lastTaskActivityAt } : {}),
    ...(typeof row.isFocusedTask === 'boolean' ? { isFocusedTask: row.isFocusedTask } : {}),
    durationMs: row.durationMs as number,
    models: [...row.models],
    efforts: [...row.efforts],
    allTokens: row.allTokens,
    allTokensUnknownConvention: row.allTokensUnknownConvention,
    cost: (row.cost as TaskSessionCost[]).map(cost => ({ ...cost })),
    ...(Array.isArray(row.connectedPeers)
      ? {
          connectedPeers: row.connectedPeers.flatMap((rawPeer) => {
            if (!rawPeer || typeof rawPeer !== 'object') return [];
            const peer = rawPeer as Record<string, unknown>;
            if (typeof peer.linkId !== 'string' || typeof peer.connectorId !== 'string'
              || typeof peer.sourceProduct !== 'string' || typeof peer.sessionRef !== 'string'
              || typeof peer.bindingSource !== 'string'
              || typeof peer.state !== 'string' || !SESSION_STATES.includes(peer.state)
              || !isStrings(peer.models) || !isStrings(peer.efforts)
              || typeof peer.allTokens !== 'number' || typeof peer.allTokensUnknownConvention !== 'number'
              || !validCost(peer.cost) || !isCount(peer.sharedTaskCount)) {
              return [];
            }
            return [{
              linkId: peer.linkId,
              connectorId: peer.connectorId,
              sourceProduct: peer.sourceProduct,
              sessionRef: peer.sessionRef,
              bindingSource: peer.bindingSource,
              state: peer.state as TaskSessionState,
              models: [...peer.models],
              efforts: [...peer.efforts],
              allTokens: peer.allTokens,
              allTokensUnknownConvention: peer.allTokensUnknownConvention,
              cost: (peer.cost as TaskSessionCost[]).map(c => ({ ...c })),
              sharedTaskCount: peer.sharedTaskCount,
            }];
          }),
        }
      : {}),
  };
  if (state === 'active' || state === 'idle') {
    // Skew within the tolerance is age zero: it never adds lifetime.
    const ageAtRead = Math.max(0, observedAt - Date.parse(row.lastSeenAt));
    session.freshUntil = requestedAt + SESSION_ACTIVITY_STALE_MS - ageAtRead;
  }
  return session;
}

function parseTotals(raw: unknown): TaskSessionTotals {
  const totals = raw as Record<string, unknown> | null;
  if (!totals || typeof totals !== 'object'
    || !isCount(totals.wallClockMs) || !isCount(totals.sessionRunMs)
    || !isTokens(totals.allTokens) || !isTokens(totals.allTokensUnknownConvention)
    || !isStrings(totals.models) || !isStrings(totals.efforts) || !validCost(totals.cost)) {
    throw new Error('Invalid session activity totals');
  }
  return {
    wallClockMs: totals.wallClockMs, sessionRunMs: totals.sessionRunMs,
    allTokens: totals.allTokens, allTokensUnknownConvention: totals.allTokensUnknownConvention,
    models: [...totals.models], efforts: [...totals.efforts],
    cost: (totals.cost as TaskSessionCost[]).map(cost => ({ ...cost })),
  };
}

/** One row as the server sent it, checked field by field; a malformed row refuses the whole answer. */
export function parseTaskSessionActivity(raw: unknown, observedAt: number, requestedAt: number): TaskSessionActivity {
  const row = raw as Record<string, unknown> | null;
  if (!row || typeof row !== 'object' || typeof row.taskId !== 'string'
    || !isCount(row.activeCount) || !isCount(row.idleCount) || !isCount(row.staleCount) || !isCount(row.finishedCount)
    || typeof row.state !== 'string' || !ROW_STATES.includes(row.state)
    || typeof row.needsAttention !== 'boolean' || !Array.isArray(row.sessions) || typeof row.truncated !== 'boolean') {
    throw new Error('Invalid session activity row');
  }
  const sessions = row.sessions.map(session => parseSession(session, observedAt, requestedAt));
  const live = sessions.flatMap(session => (session.freshUntil === undefined ? [] : [session.freshUntil]));
  const rawConnectedTotals = row.connectedNativeTotals as Record<string, unknown> | undefined;
  const connectedNativeTotals: TaskConnectedNativeTotals | undefined = rawConnectedTotals
    && typeof rawConnectedTotals === 'object'
    && isCount(rawConnectedTotals.sessionCount)
    && typeof rawConnectedTotals.allTokens === 'number'
    && typeof rawConnectedTotals.allTokensUnknownConvention === 'number'
    && isStrings(rawConnectedTotals.models)
    && isStrings(rawConnectedTotals.efforts)
    && validCost(rawConnectedTotals.cost)
    && typeof rawConnectedTotals.sharedWithOtherTasks === 'boolean'
    ? {
        sessionCount: rawConnectedTotals.sessionCount,
        allTokens: rawConnectedTotals.allTokens,
        allTokensUnknownConvention: rawConnectedTotals.allTokensUnknownConvention,
        models: [...rawConnectedTotals.models],
        efforts: [...rawConnectedTotals.efforts],
        cost: (rawConnectedTotals.cost as TaskSessionCost[]).map(c => ({ ...c })),
        sharedWithOtherTasks: rawConnectedTotals.sharedWithOtherTasks,
      }
    : undefined;
  return {
    taskId: row.taskId.toLowerCase(),
    activeCount: row.activeCount,
    idleCount: row.idleCount,
    staleCount: row.staleCount,
    finishedCount: row.finishedCount,
    state: row.state as TaskSessionActivityState,
    needsAttention: row.needsAttention,
    sessions,
    totals: parseTotals(row.totals),
    ...(connectedNativeTotals ? { connectedNativeTotals } : {}),
    truncated: row.truncated,
    // The newest live session listed bounds every live session of the row:
    // the listed sessions are the most recent ones.
    ...(live.length > 0 ? { freshUntil: Math.max(...live) } : {}),
  };
}

function stateOf(row: Pick<TaskSessionActivity, 'activeCount' | 'idleCount' | 'staleCount' | 'finishedCount'>): TaskSessionActivityState {
  return row.activeCount > 0 ? 'active' : row.idleCount > 0 ? 'idle' : row.staleCount > 0 ? 'stale'
    : row.finishedCount > 0 ? 'finished' : 'none';
}

/**
 * Monotonic expiry against the nine-minute staleness window: a listed live
 * session past its own deadline turns stale, and once the row's deadline (its
 * newest live session's) passes, every live session counted on it is stale.
 * The client only ever moves a session from live to stale, never the reverse.
 */
export function expireTaskSessionActivity<T extends TaskSessionActivity>(row: T, now = performance.now()): T {
  let { activeCount, idleCount, staleCount } = row;
  let changed = false;
  const sessions = row.sessions.map((session) => {
    if (session.freshUntil === undefined || session.freshUntil > now) return session;
    changed = true;
    if (session.state === 'active') activeCount = Math.max(0, activeCount - 1);
    if (session.state === 'idle') idleCount = Math.max(0, idleCount - 1);
    staleCount += 1;
    return { ...withoutDeadline(session), state: 'stale' as const };
  });
  const rowExpired = row.freshUntil !== undefined && row.freshUntil <= now;
  if (rowExpired) {
    changed = true;
    staleCount += activeCount + idleCount;
    activeCount = 0; idleCount = 0;
  }
  if (!changed) return row;
  const counts = { activeCount, idleCount, staleCount, finishedCount: row.finishedCount };
  const base = rowExpired ? withoutDeadline(row) : row;
  return { ...base, ...counts, sessions, state: stateOf(counts), needsAttention: activeCount === 0 && staleCount > 0 };
}

export function expireSessionActivityRows(rows: Map<string, TaskSessionActivity>, now = performance.now()): Map<string, TaskSessionActivity> {
  return new Map([...rows].map(([id, row]) => [id, expireTaskSessionActivity(row, now)]));
}

/** The earliest moment any shown row changes on its own; null when none will. */
export function nextSessionDeadline(rows: Iterable<TaskSessionActivity>): number | null {
  let next: number | null = null;
  for (const row of rows) {
    for (const value of [row.freshUntil, ...row.sessions.map(session => session.freshUntil)]) {
      if (value !== undefined && (next === null || value < next)) next = value;
    }
  }
  return next;
}

const sessionKey = (session: TaskLinkedSession): string =>
  JSON.stringify([session.sessionRef, session.connectorId, session.sourceProduct, session.startedAt, session.lastSeenAt]);

/**
 * A fresh read of a row already shown: a session read again with the same
 * last-seen time keeps the earlier (sooner) deadline, and the row's deadline
 * is the newest of its sessions' deadlines after that.
 */
export function keepDeadlines(row: TaskSessionActivity, old: TaskSessionActivity): TaskSessionActivity {
  const earlier = new Map(old.sessions.flatMap(session => (session.freshUntil === undefined ? [] : [[sessionKey(session), session.freshUntil] as const])));
  const sessions = row.sessions.map((session) => {
    const before = earlier.get(sessionKey(session));
    return before !== undefined && session.freshUntil !== undefined && before < session.freshUntil
      ? { ...session, freshUntil: before } : session;
  });
  const live = sessions.flatMap(session => (session.freshUntil === undefined ? [] : [session.freshUntil]));
  const base = withoutDeadline(row);
  return { ...base, sessions, ...(live.length > 0 ? { freshUntil: Math.max(...live) } : {}) };
}

async function readBody(response: Response): Promise<Record<string, unknown> & { observedAtMs: number }> {
  const body = await response.json();
  const observedAt = Date.parse(body?.observedAt);
  if (!body?.success || !Number.isFinite(observedAt) || body.staleAfterMs !== SESSION_ACTIVITY_STALE_MS) {
    throw new Error('Invalid session activity response');
  }
  return { ...body, observedAtMs: observedAt };
}

export async function readTaskSessionActivity(ids: string[], signal: AbortSignal): Promise<Map<string, TaskSessionActivity>> {
  const result = new Map<string, TaskSessionActivity>();
  for (let offset = 0; offset < ids.length; offset += SESSION_ACTIVITY_BATCH) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const batch = ids.slice(offset, offset + SESSION_ACTIVITY_BATCH);
    const requestedAt = performance.now();
    const response = await authenticatedFetch(`${API}/tasks/session-activity?ids=${batch.join(',')}`, { signal });
    if (!response.ok) throw new Error('Session activity unavailable');
    const body = await readBody(response);
    if (!Array.isArray(body.activity) || body.activity.length > batch.length) throw new Error('Invalid session activity response');
    const allowed = new Set(batch); const seen = new Set<string>();
    for (const raw of body.activity) {
      const row = parseTaskSessionActivity(raw, body.observedAtMs, requestedAt);
      if (!allowed.has(row.taskId) || seen.has(row.taskId)) throw new Error('Invalid session activity row');
      seen.add(row.taskId);
      result.set(row.taskId, row);
    }
    // An omitted id is unreadable or absent: it gets no row at all, never an
    // empty one and never a value an earlier read returned.
  }
  return expireSessionActivityRows(result);
}

/** One Task's linked sessions, one page (`GET /tasks/{id}/sessions`). */
export async function readTaskSessions(
  taskId: string,
  options: { includeFinished?: boolean; limit?: number; offset?: number },
  signal?: AbortSignal,
): Promise<TaskSessionList> {
  const query = new URLSearchParams();
  if (options.includeFinished !== undefined) query.set('includeFinished', String(options.includeFinished));
  if (options.limit !== undefined) query.set('limit', String(options.limit));
  if (options.offset !== undefined) query.set('offset', String(options.offset));
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const requestedAt = performance.now();
  const response = await authenticatedFetch(`${API}/tasks/${encodeURIComponent(taskId)}/sessions${suffix}`, { signal });
  if (response.status === 404) throw new Error('Task not found');
  if (!response.ok) throw new Error('Agent sessions could not be read');
  const body = await readBody(response);
  const row = parseTaskSessionActivity(body, body.observedAtMs, requestedAt);
  if (row.taskId !== taskId.toLowerCase() || !isCount(body.total) || !isCount(body.offset) || !isCount(body.limit)
    || !(body.nextOffset === null || isCount(body.nextOffset))) {
    throw new Error('Invalid agent sessions response');
  }
  return expireTaskSessionActivity({
    ...row, total: body.total, offset: body.offset, limit: body.limit, nextOffset: body.nextOffset as number | null,
  });
}

interface Snapshot { scope: string; viewer: string | null; rows: Map<string, TaskSessionActivity> }
const EMPTY: Snapshot = { scope: '', viewer: null, rows: new Map() };

/**
 * One sequential refresh loop per surface (never one per card), every thirty
 * seconds, for the viewer and the id set. Batches of at most 100 ids; a
 * twenty-second deadline; a live session turns stale nine minutes after it was
 * last seen on the monotonic clock even when no refresh lands; a hidden page
 * aborts the read, clears what is shown and pauses until it is visible again;
 * unmount and a scope change abort, and an obsolete answer cannot publish. A
 * failed read (the fixed 503, a timeout, a malformed answer) shows nothing
 * rather than an earlier answer, and the loop carries on.
 */
export function useTaskSessionActivity(
  ids: string[],
  viewer: string | null,
  refreshEpoch = 0,
): Map<string, TaskSessionActivity> {
  const scope = sessionActivityScope(ids, viewer);
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY);
  const latest = useRef<Snapshot>(EMPTY);
  const refreshRef = useRef<() => void>(() => {});
  const lastRefreshEpochRef = useRef(refreshEpoch);
  useEffect(() => {
    const [scopeViewer, scopeIds] = JSON.parse(scope) as [string | null, string[]];
    let disposed = false; let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let shown = new Map<string, TaskSessionActivity>();
    const stop = () => { generation++; controller?.abort(); clearTimeout(timer); clearTimeout(expiryTimer); };
    const commit = (rows: Map<string, TaskSessionActivity>) => {
      latest.current = { scope, viewer: scopeViewer, rows };
      setSnapshot(latest.current);
    };
    const publish = (rows: Map<string, TaskSessionActivity>) => {
      clearTimeout(expiryTimer);
      // Reading the same session again (same last-seen time) cannot renew its
      // display lifetime, and neither can the row's own deadline.
      for (const [id, row] of rows) {
        const old = shown.get(id);
        if (old) rows.set(id, keepDeadlines(row, old));
      }
      shown = expireSessionActivityRows(rows);
      commit(shown);
      const deadline = nextSessionDeadline(shown.values());
      if (deadline !== null) {
        expiryTimer = setTimeout(() => {
          if (!disposed && !document.hidden) publish(new Map(shown));
        }, Math.max(1, deadline - performance.now()));
      }
    };
    const refresh = async () => {
      if (disposed || document.hidden || scopeIds.length === 0) return;
      clearTimeout(timer);
      controller?.abort();
      const current = ++generation; controller = new AbortController();
      const requestController = controller;
      const deadline = setTimeout(() => requestController.abort(), SESSION_ACTIVITY_DEADLINE_MS);
      let abortListener: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        abortListener = () => reject(new DOMException('Aborted', 'AbortError'));
        requestController.signal.addEventListener('abort', abortListener, { once: true });
      });
      try {
        const rows = await Promise.race([readTaskSessionActivity(scopeIds, requestController.signal), aborted]);
        if (!disposed && !document.hidden && current === generation) publish(rows);
      } catch {
        if (!disposed && !document.hidden && current === generation) publish(new Map());
      } finally {
        clearTimeout(deadline);
        if (abortListener) requestController.signal.removeEventListener('abort', abortListener);
        if (!disposed && !document.hidden && current === generation) timer = setTimeout(refresh, SESSION_ACTIVITY_REFRESH_MS);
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
    refreshRef.current = () => { void refresh(); };
    void refresh();
    return () => {
      disposed = true;
      refreshRef.current = () => {};
      stop();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [scope]);
  useEffect(() => {
    if (refreshEpoch !== lastRefreshEpochRef.current) {
      lastRefreshEpochRef.current = refreshEpoch;
      if (refreshEpoch > 0) refreshRef.current();
    }
  }, [refreshEpoch]);
  return useMemo(() => {
    if (snapshot.scope === scope) return snapshot.rows;
    // Before the effect for a new scope commits: only rows of the same viewer
    // for ids still in the set, so another viewer's answer is never returned.
    const [scopeViewer, scopeIds] = JSON.parse(scope) as [string | null, string[]];
    if (snapshot.scope === '' || snapshot.viewer !== scopeViewer) return new Map<string, TaskSessionActivity>();
    const wanted = new Set(scopeIds);
    return new Map([...snapshot.rows].filter(([id]) => wanted.has(id)));
  }, [snapshot, scope]);
}
