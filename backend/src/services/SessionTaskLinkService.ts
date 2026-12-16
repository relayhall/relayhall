/**
 * SessionTaskLinkService — the session-to-Task linkage (telemetry design v3
 * section 4, owner ruling E961 with TQ2 A and TQ5 A; migration 201).
 *
 * TABLE-ONLY (R2-N1). This module reads and writes `session_task_links` and
 * nothing else: it never reads the envelope store. Every model, effort, token,
 * duration and cost figure for a linked session comes from
 * `TelemetryProjectionService.linkedSessionSummaries`, the one module that
 * reads envelopes, and is combined here by the pure `composeTaskSessions`.
 *
 * TWO WRITE DOORS, both server-side:
 *  - `linkMcp`: an admitted, successful MCP `tools/call` whose allowlisted
 *    target is a Task (`McpSessionTelemetry`), as `mcp_read`, or `mcp_write`
 *    when the call made a real board write;
 *  - `linkEnvelope`: an envelope's `correlation.task_ids` AFTER the attribution
 *    gate admitted them (`TelemetryEnvelopeStore`), as `envelope_correlation`.
 * Identity is the writer's binding (Account, Connector, Agent), never a payload
 * value. The upsert keeps the earliest first link and the newest times, and
 * upgrades `link_source` mcp_read < envelope_correlation < mcp_write, never down.
 *
 * TWO READ GATES (TQ5 A), applied by every read here:
 *  - the TASK gate is the caller's: Task ids arrive already narrowed to the
 *    Tasks the viewer may read (`filterAuthorizedResources`);
 *  - the TELEMETRY gate is `viewerScope` (`telemetryReadScopeFor`), applied to
 *    `l.account_id` FIRST in every statement, whether or not the viewer holds
 *    `services:read`. A foreign Account's sessions on a shared Task are omitted
 *    entirely — no count, no time — which is deliberately tighter than the
 *    agent-writes read. Within the viewer's own Account, `services:read`
 *    decides only whether identifiers, labels and spend are DISCLOSED.
 */
import { pool as defaultPool, telemetryReadPool } from '../db/connection';
import { TELEMETRY_STALE_MS } from './TelemetryService';
import { renderTelemetryScopeSql, type TelemetryReadScope } from './TelemetryReadScope';
import type { TelemetryPrincipalBinding, TelemetryReasoningEffort } from '../types/TelemetryEnvelope';
import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';
import { isTelemetryPseudonym } from '../utils/telemetryPepper';
import { CANONICAL_TASK_ID_RE } from '../utils/telemetryEnvelopeValidator';
import {
  deriveSessionState,
  telemetrySessionKeyString,
  type TelemetryCostRow,
  type TelemetryLinkedSessionSummary,
  type TelemetrySessionKey,
  type TelemetrySessionState,
} from './TelemetryProjectionService';

export const SESSION_TASK_LINK_SOURCES = ['mcp_read', 'mcp_write', 'envelope_correlation'] as const;
export type SessionTaskLinkSource = (typeof SESSION_TASK_LINK_SOURCES)[number];

/** The product grammar migration 201's CHECK holds; a product outside it is never linked. */
export const SESSION_TASK_LINK_PRODUCT_RE = /^[a-z][a-z0-9._-]{0,63}$/;
/** The most Task ids one activity read takes (the bound of /tasks/activity). */
export const TASK_SESSION_ACTIVITY_MAX_IDS = 100;
/** Sessions per Task an activity read considers (newest first); more is reported as truncated. */
export const TASK_SESSION_ACTIVITY_SESSIONS_PER_TASK = 50;
/** Recent sessions an activity row lists. */
export const TASK_SESSION_ACTIVITY_RECENT = 5;
/** Sessions one Task's list read considers in total; its page is cut from these. */
export const TASK_SESSIONS_MAX = 500;
export const TASK_SESSIONS_DEFAULT_LIMIT = 50;
export const TASK_SESSIONS_MAX_LIMIT = 200;
/** Window within which a session touching multiple Tasks keeps parallel focus. */
export const TASK_SESSION_FOCUS_WINDOW_MS = 3_000;

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * THE UPSERT, one statement. Only Tasks that still exist are linked (the join
 * on `tasks`), so a Task deleted between the gate and the write is skipped
 * rather than failing the statement.
 */
export const SESSION_TASK_LINK_UPSERT_SQL = `INSERT INTO session_task_links (
    task_id, account_id, connector_id, agent_id, source_product, session_ref,
    link_source, first_linked_at, last_linked_at, last_write_at, last_event_at)
  SELECT t.id, $2, $3, $4, $5, $6, $7, $8, $8, $9, $8
    FROM tasks t
   WHERE t.id = ANY($1::uuid[])
  ON CONFLICT ON CONSTRAINT session_task_links_unique DO UPDATE SET
    agent_id = COALESCE(session_task_links.agent_id, EXCLUDED.agent_id),
    link_source = CASE
      WHEN (CASE EXCLUDED.link_source WHEN 'mcp_write' THEN 3 WHEN 'envelope_correlation' THEN 2 ELSE 1 END)
         > (CASE session_task_links.link_source WHEN 'mcp_write' THEN 3 WHEN 'envelope_correlation' THEN 2 ELSE 1 END)
      THEN EXCLUDED.link_source ELSE session_task_links.link_source END,
    first_linked_at = LEAST(session_task_links.first_linked_at, EXCLUDED.first_linked_at),
    last_linked_at = GREATEST(session_task_links.last_linked_at, EXCLUDED.last_linked_at),
    last_write_at = GREATEST(session_task_links.last_write_at, EXCLUDED.last_write_at),
    last_event_at = GREATEST(session_task_links.last_event_at, EXCLUDED.last_event_at)`;

/** One linked session as `session_task_links` holds it, merged across Account segments the viewer may read. */
export interface SessionTaskLinkRow {
  taskId: string;
  accountId: string;
  connectorId: string;
  agentId: string | null;
  /** TRM Shepherd execution delta v2 section 6: the linked Agent's `bound_task_role`, when the link names an Agent. */
  agentRole?: TaskSessionAgentRole | null;
  sourceProduct: string;
  sessionRef: string;
  linkSource: SessionTaskLinkSource;
  firstLinkedAt: string;
  lastLinkedAt: string;
  lastWriteAt: string | null;
  lastEventAt: string;
  /** Viewer-scoped newest last_event_at across all Tasks for this session tuple. */
  globalLastEventAt?: string | null;
  /** Optional explicit override for pure unit composition tests. */
  isFocusedTask?: boolean;
}

export type TaskSessionState = TelemetrySessionState;
export type TaskSessionActivityState = 'active' | 'idle' | 'stale' | 'finished' | 'none';

export interface TaskSessionBy {
  kind: 'connector' | 'agent' | 'hidden';
  label: string | null;
}

/** One linked session as a Task read shows it. Identifiers and spend are null without `services:read`. */
/** The Task role a run's Agent was minted for (principals.bound_task_role). */
export type TaskSessionAgentRole = 'implementer' | 'verifier' | 'shepherd';
const TASK_SESSION_AGENT_ROLES: readonly string[] = ['implementer', 'verifier', 'shepherd'];

export interface SessionTaskLinkDetail {
  taskId: string;
  linkSource: SessionTaskLinkSource;
  firstLinkedAt: string;
  lastLinkedAt: string;
  lastWriteAt: string | null;
}

export interface TaskConnectedNativeTotals {
  sessionCount: number;
  allTokens: number;
  allTokensUnknownConvention: number;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  cost: TelemetryCostRow[];
  sharedWithOtherTasks: boolean;
}

export interface TaskConnectedPeerBrief {
  linkId: string;
  connectorId: string;
  sourceProduct: string;
  sessionRef: string;
  bindingSource: string;
  state: TaskSessionState;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  allTokens: number;
  allTokensUnknownConvention: number;
  cost: TelemetryCostRow[];
  sharedTaskCount: number;
}

export interface TaskLinkedSession {
  sessionRef: string | null;
  connectorId: string | null;
  sourceProduct: string;
  state: TaskSessionState;
  by: TaskSessionBy;
  /**
   * TRM Shepherd execution delta v2 section 6: the role the session's Agent
   * was minted for (`shepherd` for a Shepherd run), on a detailed read only
   * (null otherwise, and for a session by the Connector itself).
   */
  agentRole: TaskSessionAgentRole | null;
  linkSource: SessionTaskLinkSource;
  startedAt: string;
  lastSeenAt: string;
  lastWriteAt: string | null;
  lastTaskActivityAt: string;
  isFocusedTask: boolean;
  durationMs: number;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  cost: TelemetryCostRow[];
  connectedPeers?: TaskConnectedPeerBrief[];
}

export interface TaskSessionTotals {
  /** First session start to last activity, across the considered sessions. */
  wallClockMs: number;
  /** Each session's own span (start to last activity), summed — concurrent sessions add up. */
  sessionRunMs: number;
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  cost: TelemetryCostRow[];
}

export interface TaskSessionActivity {
  taskId: string;
  activeCount: number;
  idleCount: number;
  staleCount: number;
  finishedCount: number;
  state: TaskSessionActivityState;
  needsAttention: boolean;
  sessions: TaskLinkedSession[];
  totals: TaskSessionTotals;
  connectedNativeTotals?: TaskConnectedNativeTotals;
  /** True when more linked sessions exist than this read considered. */
  truncated: boolean;
}

function iso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return iso(value);
}

function linkSourceOf(value: unknown): SessionTaskLinkSource {
  return (SESSION_TASK_LINK_SOURCES as readonly unknown[]).includes(value) ? value as SessionTaskLinkSource : 'mcp_read';
}

function toLinkRow(row: Record<string, unknown>): SessionTaskLinkRow {
  return {
    taskId: String(row.task_id),
    accountId: String(row.account_id),
    connectorId: String(row.connector_id),
    agentId: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    agentRole: TASK_SESSION_AGENT_ROLES.includes(String(row.agent_role)) ? String(row.agent_role) as TaskSessionAgentRole : null,
    sourceProduct: String(row.source_product),
    sessionRef: String(row.session_ref),
    linkSource: linkSourceOf(row.link_source),
    firstLinkedAt: iso(row.first_linked_at),
    lastLinkedAt: iso(row.last_linked_at),
    lastWriteAt: isoOrNull(row.last_write_at),
    lastEventAt: iso(row.last_event_at),
    ...(row.global_last_event_at !== undefined ? { globalLastEventAt: isoOrNull(row.global_last_event_at) } : {}),
  };
}

/**
 * The link read, merged per (task, session triple) across the Account segments
 * the viewer may read, newest first, at most `perTask` per Task (window
 * function, so the bound is per Task, not over the whole set). The viewer's
 * narrowing is the FIRST conjunct; the Account is never in the group key.
 */
function linksForTasksSql(narrowingSql: string, globalNarrowingSql: string, perTaskParam: string): string {
  return `WITH merged AS (
      SELECT l.task_id, l.connector_id, l.source_product, l.session_ref,
             (ARRAY_AGG(l.account_id ORDER BY l.last_event_at DESC, l.id DESC))[1]       AS account_id,
             (ARRAY_AGG(l.agent_id ORDER BY l.last_event_at DESC, l.id DESC)
                FILTER (WHERE l.agent_id IS NOT NULL))[1]                                  AS agent_id,
             MAX(CASE l.link_source WHEN 'mcp_write' THEN 3 WHEN 'envelope_correlation' THEN 2 ELSE 1 END) AS link_rank,
             MIN(l.first_linked_at)                                                        AS first_linked_at,
             MAX(l.last_linked_at)                                                         AS last_linked_at,
             MAX(l.last_write_at)                                                          AS last_write_at,
             MAX(l.last_event_at)                                                          AS last_event_at
        FROM session_task_links l
       WHERE ${narrowingSql}
         AND l.task_id = ANY($1::uuid[])
       GROUP BY l.task_id, l.connector_id, l.source_product, l.session_ref
    ), ranked AS (
      SELECT m.*,
             ROW_NUMBER() OVER (PARTITION BY m.task_id
                                ORDER BY m.last_event_at DESC, m.connector_id, m.source_product COLLATE "C",
                                         m.session_ref COLLATE "C") AS position,
             COUNT(*) OVER (PARTITION BY m.task_id) AS linked_total
        FROM merged m
    ), session_max AS (
      SELECT g.connector_id, g.source_product, g.session_ref,
             MAX(g.last_event_at) AS global_last_event_at
        FROM session_task_links g
       WHERE ${globalNarrowingSql}
         AND (g.connector_id, g.source_product, g.session_ref) IN (
               SELECT DISTINCT r.connector_id, r.source_product, r.session_ref
                 FROM ranked r
                WHERE r.position <= ${perTaskParam})
       GROUP BY g.connector_id, g.source_product, g.session_ref
    )
    SELECT r.*, sm.global_last_event_at,
           CASE r.link_rank WHEN 3 THEN 'mcp_write' WHEN 2 THEN 'envelope_correlation' ELSE 'mcp_read' END AS link_source,
           (SELECT ag.bound_task_role FROM principals ag WHERE ag.id = r.agent_id AND ag.kind = 'agent') AS agent_role
      FROM ranked r
      LEFT JOIN session_max sm
        ON sm.connector_id = r.connector_id
       AND sm.source_product = r.source_product
       AND sm.session_ref = r.session_ref
     WHERE r.position <= ${perTaskParam}
     ORDER BY r.task_id, r.position`;
}

/** The decimal amounts of one currency/basis, summed exactly (money is never a float). */
export function addDecimalStrings(a: string, b: string): string {
  const scale = 12;
  const toUnits = (value: string): bigint => {
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
    if (!match) return 0n;
    const fraction = (match[3] ?? '').slice(0, scale).padEnd(scale, '0');
    const units = BigInt(match[2]) * 10n ** BigInt(scale) + BigInt(fraction || '0');
    return match[1] === '-' ? -units : units;
  };
  const total = toUnits(a) + toUnits(b);
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const whole = abs / 10n ** BigInt(scale);
  const fraction = (abs % 10n ** BigInt(scale)).toString().padStart(scale, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function mergeCost(into: TelemetryCostRow[], rows: readonly TelemetryCostRow[]): void {
  for (const row of rows) {
    const found = into.find((c) => c.currency === row.currency && c.basis === row.basis);
    if (found) {
      found.amount = addDecimalStrings(found.amount, row.amount);
      found.events += row.events;
    } else {
      into.push({ ...row });
    }
  }
}

/**
 * THE PURE COMPOSITION of one Task's linked sessions. `links` are this Task's
 * rows (already narrowed by `viewerScope`); `summaries` the envelope rollups of
 * those sessions; `names` the Connector labels; `detail` is `services:read`.
 */
export function composeTaskSessions(input: {
  taskId: string;
  links: readonly SessionTaskLinkRow[];
  summaries: ReadonlyMap<string, TelemetryLinkedSessionSummary>;
  names: ReadonlyMap<string, string | null>;
  detail: boolean;
  now: Date;
  recent?: number;
  truncated?: boolean;
  connectedPeers?: ReadonlyMap<string, TaskConnectedPeerBrief[]>;
  connectedSummaries?: ReadonlyMap<string, { summary: TelemetryLinkedSessionSummary; sharedTaskCount: number }>;
}): TaskSessionActivity {
  const nowMs = input.now.getTime();
  const sessions: TaskLinkedSession[] = input.links.map((link) => {
    const keyStr = telemetrySessionKeyString(link);
    const summary = input.summaries.get(keyStr);
    const lastSeenAt = summary
      ? new Date(Math.max(new Date(summary.lastSeenAt).getTime(), new Date(link.lastEventAt).getTime())).toISOString()
      : link.lastEventAt;
    const startedAt = summary
      ? new Date(Math.min(new Date(summary.startedAt).getTime(), new Date(link.firstLinkedAt).getTime())).toISOString()
      : link.firstLinkedAt;
    const state = deriveSessionState(nowMs, new Date(lastSeenAt).getTime(), summary?.lastPhase ?? null);
    const name = input.names.get(link.connectorId) ?? null;
    const isAgent = link.agentId !== null;
    const by: TaskSessionBy = input.detail
      ? { kind: isAgent ? 'agent' : 'connector', label: name === null ? null : isAgent ? `${name} run agent` : name }
      : { kind: 'hidden', label: null };
    const lastTaskActivityAt = link.lastEventAt;
    const taskEventMs = new Date(link.lastEventAt).getTime();
    const globalEventMs = link.globalLastEventAt ? new Date(link.globalLastEventAt).getTime() : taskEventMs;
    const isFocusedTask = link.isFocusedTask !== undefined
      ? link.isFocusedTask
      : (globalEventMs - taskEventMs) <= TASK_SESSION_FOCUS_WINDOW_MS;
    const peers = input.detail ? (input.connectedPeers?.get(keyStr) ?? []) : [];
    return {
      sessionRef: input.detail ? link.sessionRef : null,
      connectorId: input.detail ? link.connectorId : null,
      sourceProduct: link.sourceProduct,
      state,
      by,
      agentRole: input.detail && link.agentId !== null ? (link.agentRole ?? null) : null,
      linkSource: link.linkSource,
      startedAt,
      lastSeenAt,
      lastWriteAt: link.lastWriteAt,
      lastTaskActivityAt,
      isFocusedTask,
      durationMs: Math.max(0, new Date(lastSeenAt).getTime() - new Date(startedAt).getTime()),
      models: input.detail ? (summary?.models ?? []) : [],
      efforts: input.detail ? (summary?.efforts ?? []) : [],
      allTokens: input.detail ? (summary?.allTokens ?? 0) : null,
      allTokensUnknownConvention: input.detail ? (summary?.allTokensUnknownConvention ?? 0) : null,
      cost: input.detail ? (summary?.cost ?? []).map((c) => ({ ...c })) : [],
      ...(peers.length > 0 ? { connectedPeers: peers } : {}),
    };
  });

  const count = (state: TaskSessionState): number => sessions.filter((s) => s.state === state).length;
  const activeCount = count('active');
  const idleCount = count('idle');
  const staleCount = count('stale');
  const finishedCount = count('finished');
  const state: TaskSessionActivityState = activeCount > 0 ? 'active'
    : idleCount > 0 ? 'idle'
      : staleCount > 0 ? 'stale'
        : finishedCount > 0 ? 'finished' : 'none';

  const starts = sessions.map((s) => new Date(s.startedAt).getTime());
  const ends = sessions.map((s) => new Date(s.lastSeenAt).getTime());
  const models = new Set<string>();
  const efforts = new Set<string>();
  const cost: TelemetryCostRow[] = [];
  let allTokens = 0;
  let unknown = 0;
  for (const link of input.links) {
    const summary = input.summaries.get(telemetrySessionKeyString(link));
    if (!summary) continue;
    summary.models.forEach((m) => models.add(m));
    summary.efforts.forEach((e) => efforts.add(e));
    allTokens += summary.allTokens;
    unknown += summary.allTokensUnknownConvention;
    mergeCost(cost, summary.cost);
  }

  let connectedNativeTotals: TaskConnectedNativeTotals | undefined;
  if (input.detail && input.connectedSummaries && input.connectedPeers) {
    const peerKeys = new Set<string>();
    for (const link of input.links) {
      for (const peer of input.connectedPeers.get(telemetrySessionKeyString(link)) ?? []) {
        peerKeys.add(telemetrySessionKeyString(peer));
      }
    }
    if (peerKeys.size > 0) {
      const pModels = new Set<string>();
      const pEfforts = new Set<string>();
      const pCost: TelemetryCostRow[] = [];
      let pAllTokens = 0;
      let pUnknown = 0;
      let sharedWithOtherTasks = false;
      for (const peerKey of peerKeys) {
        const entry = input.connectedSummaries.get(peerKey);
        if (!entry) continue;
        entry.summary.models.forEach((m) => pModels.add(m));
        entry.summary.efforts.forEach((e) => pEfforts.add(e));
        pAllTokens += entry.summary.allTokens;
        pUnknown += entry.summary.allTokensUnknownConvention;
        mergeCost(pCost, entry.summary.cost);
        if (entry.sharedTaskCount > 1) sharedWithOtherTasks = true;
      }
      connectedNativeTotals = {
        sessionCount: peerKeys.size,
        allTokens: pAllTokens,
        allTokensUnknownConvention: pUnknown,
        models: [...pModels].sort(),
        efforts: TELEMETRY_REASONING_EFFORTS.filter((e) => pEfforts.has(e)),
        cost: pCost,
        sharedWithOtherTasks,
      };
    }
  }

  const recent = input.recent ?? sessions.length;
  return {
    taskId: input.taskId,
    activeCount,
    idleCount,
    staleCount,
    finishedCount,
    state,
    needsAttention: activeCount === 0 && staleCount > 0,
    sessions: sessions.slice(0, recent),
    totals: {
      wallClockMs: sessions.length > 0 ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : 0,
      sessionRunMs: sessions.reduce((sum, s) => sum + s.durationMs, 0),
      allTokens: input.detail ? allTokens : null,
      allTokensUnknownConvention: input.detail ? unknown : null,
      models: input.detail ? [...models].sort() : [],
      efforts: input.detail ? TELEMETRY_REASONING_EFFORTS.filter((e) => efforts.has(e)) : [],
      cost: input.detail ? cost : [],
    },
    ...(connectedNativeTotals ? { connectedNativeTotals } : {}),
    truncated: input.truncated === true,
  };
}

export class SessionTaskLinkService {
  constructor(
    private readonly pool: Queryable = defaultPool as unknown as Queryable,
    private readonly readPool: Queryable = pool === (defaultPool as unknown as Queryable) ? ((telemetryReadPool ?? defaultPool) as unknown as Queryable) : pool,
  ) {}

  private async upsert(input: {
    taskIds: readonly string[];
    binding: Pick<TelemetryPrincipalBinding, 'accountId' | 'connectorId' | 'agentId'>;
    sourceProduct: string;
    sessionRef: string;
    linkSource: SessionTaskLinkSource;
    at: Date;
    writeAt: Date | null;
  }): Promise<void> {
    const taskIds = [...new Set(input.taskIds.map((id) => id.toLowerCase()))]
      .filter((id) => CANONICAL_TASK_ID_RE.test(id));
    if (taskIds.length === 0) return;
    // The table's CHECKs, asked first: a session this grammar cannot hold is
    // simply not linked rather than failing the write it rides on.
    if (!SESSION_TASK_LINK_PRODUCT_RE.test(input.sourceProduct)) return;
    if (!isTelemetryPseudonym(input.sessionRef)) return;
    await this.pool.query(SESSION_TASK_LINK_UPSERT_SQL, [
      taskIds,
      input.binding.accountId,
      input.binding.connectorId,
      input.binding.agentId,
      input.sourceProduct,
      input.sessionRef,
      input.linkSource,
      input.at,
      input.writeAt,
    ]);
  }

  /** Door 1 — an admitted, successful MCP call on a Task. */
  async linkMcp(input: {
    binding: Pick<TelemetryPrincipalBinding, 'accountId' | 'connectorId' | 'agentId'>;
    sourceProduct: string;
    sessionRef: string;
    taskId: string;
    write: boolean;
    observedAt: Date;
  }): Promise<void> {
    await this.upsert({
      taskIds: [input.taskId],
      binding: input.binding,
      sourceProduct: input.sourceProduct,
      sessionRef: input.sessionRef,
      linkSource: input.write ? 'mcp_write' : 'mcp_read',
      at: input.observedAt,
      writeAt: input.write ? input.observedAt : null,
    });
  }

  /** Door 2 — an envelope's ADMITTED `correlation.task_ids` (the store's link writer). */
  async linkEnvelope(input: {
    binding: TelemetryPrincipalBinding;
    sourceProduct: string;
    sessionRef: string;
    taskIds: readonly string[];
    observedAt: Date;
  }): Promise<void> {
    await this.upsert({
      taskIds: input.taskIds,
      binding: input.binding,
      sourceProduct: input.sourceProduct,
      sessionRef: input.sessionRef,
      linkSource: 'envelope_correlation',
      at: input.observedAt,
      writeAt: null,
    });
  }

  /**
   * The linked sessions of `taskIds` (ALREADY narrowed to Tasks the viewer may
   * read), under the viewer's telemetry narrowing, at most `perTask` per Task.
   * Returns the rows per Task and which Tasks had more than `perTask`.
   */
  async linksForTasks(
    viewerScope: TelemetryReadScope,
    taskIds: readonly string[],
    perTask: number,
  ): Promise<{ links: Map<string, SessionTaskLinkRow[]>; truncated: Set<string> }> {
    const links = new Map<string, SessionTaskLinkRow[]>();
    const truncated = new Set<string>();
    if (taskIds.length === 0) return { links, truncated };
    const params: unknown[] = [[...taskIds]];
    const narrowing = renderTelemetryScopeSql(viewerScope, 'l.account_id', params.length + 1);
    params.push(...narrowing.params);
    const globalNarrowing = renderTelemetryScopeSql(viewerScope, 'g.account_id', params.length + 1);
    params.push(...globalNarrowing.params);
    params.push(perTask);
    const result = await this.readPool.query(linksForTasksSql(narrowing.sql, globalNarrowing.sql, `$${params.length}`), params);
    for (const row of result.rows) {
      const link = toLinkRow(row);
      const list = links.get(link.taskId) ?? [];
      list.push(link);
      links.set(link.taskId, list);
      if (Number(row.linked_total) > perTask) truncated.add(link.taskId);
    }
    return { links, truncated };
  }

  /**
   * The Tasks each named session is linked to, under the viewer's telemetry
   * narrowing (GET /telemetry/sessions `linkedTasks`). The caller filters the
   * returned Task ids through the Task gate before showing any.
   */
  async linksForSessions(
    viewerScope: TelemetryReadScope,
    keys: readonly TelemetrySessionKey[],
  ): Promise<Map<string, string[]>> {
    const details = await this.linkDetailsForSessions(viewerScope, keys);
    const out = new Map<string, string[]>();
    for (const [k, list] of details) out.set(k, list.map((d) => d.taskId));
    return out;
  }

  /**
   * Authoritative Task links + provenance (`mcp_read` | `mcp_write` | `envelope_correlation`)
   * per session key under `viewerScope`. Callers filter Task ids through live task read checks.
   */
  async linkDetailsForSessions(
    viewerScope: TelemetryReadScope,
    keys: readonly TelemetrySessionKey[],
  ): Promise<Map<string, SessionTaskLinkDetail[]>> {
    const out = new Map<string, SessionTaskLinkDetail[]>();
    if (keys.length === 0) return out;
    const params: unknown[] = [
      keys.map((k) => k.connectorId), keys.map((k) => k.sourceProduct), keys.map((k) => k.sessionRef),
    ];
    const narrowing = renderTelemetryScopeSql(viewerScope, 'l.account_id', params.length + 1);
    params.push(...narrowing.params);
    const result = await this.readPool.query(
      `SELECT l.connector_id, l.source_product, l.session_ref, l.task_id::text AS task_id,
              CASE MAX(CASE l.link_source WHEN 'mcp_write' THEN 3 WHEN 'envelope_correlation' THEN 2 ELSE 1 END)
                WHEN 3 THEN 'mcp_write' WHEN 2 THEN 'envelope_correlation' ELSE 'mcp_read' END AS link_source,
              MIN(l.first_linked_at) AS first_linked_at,
              MAX(l.last_linked_at) AS last_linked_at,
              MAX(l.last_write_at) AS last_write_at
         FROM session_task_links l
        WHERE ${narrowing.sql}
          AND (l.connector_id, l.source_product, l.session_ref) IN (
                SELECT k.connector_id, k.source_product, k.session_ref
                  FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(connector_id, source_product, session_ref))
        GROUP BY l.connector_id, l.source_product, l.session_ref, l.task_id
        ORDER BY l.task_id::text ASC`,
      params,
    );
    for (const row of result.rows) {
      const key = telemetrySessionKeyString({
        connectorId: String(row.connector_id), sourceProduct: String(row.source_product), sessionRef: String(row.session_ref),
      });
      const list = out.get(key) ?? [];
      list.push({
        taskId: String(row.task_id),
        linkSource: linkSourceOf(row.link_source),
        firstLinkedAt: iso(row.first_linked_at),
        lastLinkedAt: iso(row.last_linked_at),
        lastWriteAt: isoOrNull(row.last_write_at),
      });
      out.set(key, list);
    }
    return out;
  }

  /** Distinct Task count per session triple under `viewerScope` (for multi-task non-duplication warnings). */
  async sessionTaskCounts(
    viewerScope: TelemetryReadScope,
    keys: readonly TelemetrySessionKey[],
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (keys.length === 0) return out;
    const params: unknown[] = [
      keys.map((k) => k.connectorId), keys.map((k) => k.sourceProduct), keys.map((k) => k.sessionRef),
    ];
    const narrowing = renderTelemetryScopeSql(viewerScope, 'l.account_id', params.length + 1);
    params.push(...narrowing.params);
    const result = await this.readPool.query(
      `SELECT l.connector_id, l.source_product, l.session_ref, COUNT(DISTINCT l.task_id)::int AS task_count
         FROM session_task_links l
        WHERE ${narrowing.sql}
          AND (l.connector_id, l.source_product, l.session_ref) IN (
                SELECT k.connector_id, k.source_product, k.session_ref
                  FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(connector_id, source_product, session_ref))
        GROUP BY l.connector_id, l.source_product, l.session_ref`,
      params,
    );
    for (const row of result.rows) {
      const key = telemetrySessionKeyString({
        connectorId: String(row.connector_id), sourceProduct: String(row.source_product), sessionRef: String(row.session_ref),
      });
      out.set(key, Number(row.task_count) || 0);
    }
    return out;
  }

  /** Display labels of the Connectors a detailed read names, in one read. */
  async connectorNames(connectorIds: readonly string[]): Promise<Map<string, string | null>> {
    const names = new Map<string, string | null>();
    if (connectorIds.length === 0) return names;
    const result = await this.readPool.query(
      'SELECT id, handle, display_name FROM principals WHERE id = ANY($1::uuid[])',
      [[...new Set(connectorIds)]],
    );
    const textOf = (value: unknown): string | null =>
      typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
    for (const row of result.rows) names.set(String(row.id), textOf(row.display_name) ?? textOf(row.handle));
    return names;
  }
}

/** The staleness window session states derive against, re-exported for the routes' envelopes. */
export const TASK_SESSION_STALE_AFTER_MS = TELEMETRY_STALE_MS;

export const sessionTaskLinkService = new SessionTaskLinkService();
