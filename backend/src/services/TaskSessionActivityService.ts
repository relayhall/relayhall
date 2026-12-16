/**
 * TaskSessionActivityService — the Task-side reads of the session linkage
 * (`GET /tasks/session-activity`, `GET /tasks/{id}/sessions`; telemetry design
 * v3 section 4.3, TQ5 A).
 *
 * It COMPOSES two single-purpose reads and adds no SQL of its own: the links
 * from `SessionTaskLinkService` (table-only) and the envelope rollups from
 * `TelemetryProjectionService.linkedSessionSummaries` (the one envelope
 * reader). Both are asked under the SAME `viewerScope`. The Task ids it is
 * given must already be narrowed to the Tasks the viewer may read.
 */
import {
  composeTaskSessions,
  sessionTaskLinkService,
  TASK_SESSION_ACTIVITY_RECENT,
  TASK_SESSION_ACTIVITY_SESSIONS_PER_TASK,
  TASK_SESSIONS_MAX,
  type SessionTaskLinkService,
  type TaskLinkedSession,
  type TaskSessionActivity,
  type TaskSessionTotals,
} from './SessionTaskLinkService';
import { sessionChannelLinkService, type SessionChannelLinkService } from './SessionChannelLinkService';
import { telemetryProjectionService, type TelemetryProjectionService } from './TelemetryProjectionService';
import type { TelemetryReadScope } from './TelemetryReadScope';

export interface TaskSessionList {
  taskId: string;
  activeCount: number;
  idleCount: number;
  staleCount: number;
  finishedCount: number;
  state: TaskSessionActivity['state'];
  needsAttention: boolean;
  sessions: TaskLinkedSession[];
  totals: TaskSessionTotals;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  /** True when the Task has more linked sessions than this read considers. */
  truncated: boolean;
}

export class TaskSessionActivityService {
  constructor(
    private readonly links: Pick<SessionTaskLinkService, 'linksForTasks' | 'connectorNames'> = sessionTaskLinkService,
    private readonly projection: Pick<TelemetryProjectionService, 'linkedSessionSummaries'> = telemetryProjectionService,
    private readonly channelLinks: Pick<SessionChannelLinkService, 'connectedPeersForTaskLinks'> | null = (
      links === sessionTaskLinkService && projection === telemetryProjectionService
        ? sessionChannelLinkService
        : null
    ),
  ) {}

  private async read(
    viewerScope: TelemetryReadScope | null,
    taskIds: readonly string[],
    perTask: number,
    detail: boolean,
    now: Date,
    recent: number | undefined,
  ): Promise<TaskSessionActivity[]> {
    if (!viewerScope) {
      // No telemetry narrowing can be derived: nothing is shown, as for a
      // Task with no linked session — never a wider read.
      return taskIds.map((taskId) => composeTaskSessions({
        taskId, links: [], summaries: new Map(), names: new Map(), detail, now, recent,
      }));
    }
    const { links, truncated } = await this.links.linksForTasks(viewerScope, taskIds, perTask);
    const all = [...links.values()].flat();
    const summaries = await this.projection.linkedSessionSummaries(viewerScope, all);
    const names = detail ? await this.links.connectorNames(all.map((l) => l.connectorId)) : new Map<string, string | null>();
    const peerData = detail && this.channelLinks && all.length > 0
      ? await this.channelLinks.connectedPeersForTaskLinks(viewerScope, all, now)
      : null;
    return taskIds.map((taskId) => composeTaskSessions({
      taskId,
      links: links.get(taskId) ?? [],
      summaries,
      names,
      detail,
      now,
      recent,
      truncated: truncated.has(taskId),
      ...(peerData ? { connectedPeers: peerData.byLinkedKey, connectedSummaries: peerData.deduplicatedSummaries } : {}),
    }));
  }

  /** `GET /tasks/session-activity`: one coarse-or-detailed row per readable Task, five recent sessions each. */
  async activityForTasks(
    viewerScope: TelemetryReadScope | null,
    taskIds: readonly string[],
    detail: boolean,
    now: Date,
  ): Promise<TaskSessionActivity[]> {
    return this.read(viewerScope, taskIds, TASK_SESSION_ACTIVITY_SESSIONS_PER_TASK, detail, now, TASK_SESSION_ACTIVITY_RECENT);
  }

  /** `GET /tasks/{id}/sessions`: one Task's linked sessions, one page at a time. */
  async sessionsForTask(
    viewerScope: TelemetryReadScope | null,
    taskId: string,
    options: { detail: boolean; now: Date; includeFinished: boolean; limit: number; offset: number },
  ): Promise<TaskSessionList> {
    const [row] = await this.read(viewerScope, [taskId], TASK_SESSIONS_MAX, options.detail, options.now, undefined);
    const listed = options.includeFinished ? row.sessions : row.sessions.filter((s) => s.state !== 'finished');
    const page = listed.slice(options.offset, options.offset + options.limit);
    const reached = options.offset + page.length;
    return {
      taskId,
      activeCount: row.activeCount,
      idleCount: row.idleCount,
      staleCount: row.staleCount,
      finishedCount: row.finishedCount,
      state: row.state,
      needsAttention: row.needsAttention,
      sessions: page,
      totals: row.totals,
      total: listed.length,
      offset: options.offset,
      limit: options.limit,
      nextOffset: page.length > 0 && reached < listed.length ? reached : null,
      truncated: row.truncated,
    };
  }
}

export const taskSessionActivityService = new TaskSessionActivityService();
