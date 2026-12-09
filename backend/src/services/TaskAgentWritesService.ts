/**
 * TaskAgentWritesService — "an agent wrote to this Task in the last nine
 * minutes" (card 62fc7bef; task-activity contract v2,
 * `docs/contracts/task-activity-v2.md`; owner ruling E864).
 *
 * ── THE RULE ──
 *
 * A Task is agent-active when the MCP action log (`mcp_action_log`, migration
 * 161, `McpActionLog`) holds a row that is all of:
 *
 *  1. `target_type = 'task'` and `target_id` = the Task (the per-tool
 *     allowlisted argument the log already records);
 *  2. `outcome = 'ok'`;
 *  3. `board_write IS TRUE` (migration 194): the call's tool is a change tool
 *     and it made at least one 2xx non-GET board request that was not a dry
 *     run — measured in `callBoard`, never asserted by the caller. Rows
 *     written before 194 hold NULL and never count;
 *  4. its tool is not one of the housekeeping tools
 *     (`TASK_AGENT_WRITE_EXCLUDED_TOOLS`), left out here, at read time;
 *
 * and the newest such row is `active` while it is younger than
 * `TELEMETRY_STALE_MS` (imported, not copied) and `stale` from that age on.
 * No such row is `none`.
 *
 * ── WHAT IS RETURNED ──
 *
 * Per Task: the state, the time of the newest write, and WHO as a closed
 * kind (`connector` | `agent` | `hidden`) and a display label. Never a
 * principal id, a tool name, an argument or a payload. The label is the
 * Connector principal's display name (else its handle), as the Sessions page
 * shows it; for a row written by an Agent under that Connector it is
 * "<connector> run agent".
 *
 * ── WHO MAY READ THE NAME ──
 *
 * The CALLER decides which Tasks: only ids that passed the shared Task read
 * predicate are handed in (the route does that, as v1 does). The NAME follows
 * the Sessions page's own rule: the viewer must hold the telemetry read
 * ceiling, and the row's Account must be the viewer's own unless the viewer is
 * root (`TelemetryReadScope`; administrators are narrowed too). The route
 * derives that as a `TelemetryReadScope` or `null`; anything else is
 * `hidden` with no label — the time still shows.
 *
 * ── COST ──
 *
 * One statement for the whole bounded set: each id is one probe on the
 * partial index `idx_mcp_action_log_task_write` (migration 194). Then, only
 * when some row may be named, one batched `principals` read for the distinct
 * Connectors the viewer may see.
 *
 * ── CLOCK ──
 *
 * `observed_at` is the API process clock at settle (`McpSessionTelemetry`),
 * and the caller passes `now` from the same clock, so age needs no skew rule
 * here; a row stamped a little after `now` reads as age zero.
 *
 * ── PULL-ONLY ──
 *
 * This reads rows the board wrote about calls to its own MCP server. It
 * starts nothing, sends nothing to a harness and reads no runtime.
 */
import { pool as mainPool, telemetryReadPool } from '../db/connection';
const defaultPool = telemetryReadPool ?? mainPool;
import { TELEMETRY_STALE_MS } from './TelemetryService';
import { TASK_AGENT_WRITE_EXCLUDED_TOOLS } from './McpActionLog';
import type { TelemetryReadScope } from './TelemetryReadScope';

/** The most Task ids one read takes (the same bound as v1). */
export const TASK_AGENT_WRITES_MAX_IDS = 100;

export type TaskAgentWriteState = 'active' | 'stale' | 'none';
export type TaskAgentWriteByKind = 'connector' | 'agent' | 'hidden';

export interface TaskAgentWriteBy {
  kind: TaskAgentWriteByKind;
  label: string | null;
}

export interface TaskAgentWrite {
  taskId: string;
  state: TaskAgentWriteState;
  /** The newest counted write's `observed_at`, ISO-8601; null for `none`. */
  at: string | null;
  /** Who wrote it; null for `none`. */
  by: TaskAgentWriteBy | null;
}

/**
 * THE ONE STATEMENT. `$1` is the authorised Task ids, `$2` the housekeeping
 * exclusion list. Every condition of the rule is here, in the order the index
 * serves it.
 */
export const TASK_AGENT_WRITES_SQL = `SELECT ids.id AS task_id, w.observed_at, w.connector_id, w.agent_id, w.account_id
  FROM unnest($1::uuid[]) AS ids(id)
  LEFT JOIN LATERAL (
    SELECT a.observed_at, a.connector_id, a.agent_id, a.account_id
      FROM mcp_action_log a
     WHERE a.target_type = 'task' AND a.target_id = ids.id
       AND a.outcome = 'ok' AND a.board_write IS TRUE
       AND a.tool_name <> ALL($2::text[])
     ORDER BY a.observed_at DESC, a.id DESC
     LIMIT 1) w ON TRUE`;

/** The labels of the Connectors a viewer may see, in one read. */
export const TASK_AGENT_WRITES_LABEL_SQL = `SELECT id, handle, display_name
  FROM principals
 WHERE id = ANY($1::uuid[])`;

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** May the viewer read the name on a row written under `accountId`? */
export function agentWriteLabelVisible(labelScope: TelemetryReadScope | null, accountId: string): boolean {
  if (!labelScope) return false;
  return labelScope.kind === 'root' || labelScope.accountId === accountId;
}

/** The state of a write observed at `at`, read at `now`. Age at or past the window is stale. */
export function agentWriteState(at: Date, now: Date): 'active' | 'stale' {
  return now.getTime() - at.getTime() >= TELEMETRY_STALE_MS ? 'stale' : 'active';
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class TaskAgentWritesService {
  constructor(private readonly pool: Queryable = defaultPool as unknown as Queryable) {}

  /**
   * The agent-write state of each Task, in the order given. `taskIds` MUST be
   * already narrowed to the Tasks the viewer may read; `labelScope` is the
   * viewer's telemetry narrowing, or null when it may name no row.
   */
  async writesForTasks(
    taskIds: string[],
    labelScope: TelemetryReadScope | null,
    now: Date,
  ): Promise<TaskAgentWrite[]> {
    if (taskIds.length === 0) return [];
    if (taskIds.length > TASK_AGENT_WRITES_MAX_IDS) throw new Error('Agent-writes read exceeds the bounded task set');
    const result = await this.pool.query(TASK_AGENT_WRITES_SQL, [taskIds, [...TASK_AGENT_WRITE_EXCLUDED_TOOLS]]);
    const rows = new Map(result.rows.map((row) => [String(row.task_id), row]));

    const named = new Set<string>();
    for (const row of result.rows) {
      if (row.observed_at && agentWriteLabelVisible(labelScope, String(row.account_id))) {
        named.add(String(row.connector_id));
      }
    }
    const names = new Map<string, string | null>();
    if (named.size > 0) {
      const principals = await this.pool.query(TASK_AGENT_WRITES_LABEL_SQL, [[...named]]);
      for (const principal of principals.rows) {
        names.set(String(principal.id), text(principal.display_name) ?? text(principal.handle));
      }
    }

    return taskIds.map((taskId): TaskAgentWrite => {
      const row = rows.get(taskId);
      if (!row || !row.observed_at) return { taskId, state: 'none', at: null, by: null };
      const at = new Date(row.observed_at as string | Date);
      const isAgent = row.agent_id !== null && row.agent_id !== undefined;
      let by: TaskAgentWriteBy;
      if (agentWriteLabelVisible(labelScope, String(row.account_id))) {
        const name = names.get(String(row.connector_id)) ?? null;
        by = {
          kind: isAgent ? 'agent' : 'connector',
          label: name === null ? null : isAgent ? `${name} run agent` : name,
        };
      } else {
        by = { kind: 'hidden', label: null };
      }
      return { taskId, state: agentWriteState(at, now), at: at.toISOString(), by };
    });
  }
}

export const taskAgentWritesService = new TaskAgentWritesService();
