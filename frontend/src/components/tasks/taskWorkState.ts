import type { Task } from '../../types/task';
import { activityApplies, type TaskActivity } from '../../hooks/useTaskActivity';
import { agentWriteAge, type TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import { sessionActivityApplies, type TaskLinkedSession, type TaskSessionActivity } from '../../hooks/useTaskSessionActivity';
import { formatElapsed } from '../../utils/dateFormat';
import { HIDDEN_WRITER } from './TaskAgentWriteLine';

/**
 * E1418 (card 08e36f18, design 49dae6fb section 2, Verifier condition C1): the
 * Task header chip says whether the Task is being WORKED, never merely that it
 * was touched. "Working" is separate from "touched": a recent MCP write by
 * someone who is not working the Task (the Connector that filed the card, a
 * Shepherd editing its text) is one grey popover line, never the chip word and
 * never green.
 *
 * The heartbeat (contract v1) applies to In Progress only, linked sessions to
 * In Progress, Review and Stuck: the same gates as the board card.
 */
export type TaskWorkStateKind =
  | 'hidden' | 'working' | 'reviewing' | 'stalled' | 'unassigned' | 'idle'
  | 'in-review' | 'armed' | 'claimed' | 'not-claimed';

export type TaskWorkTone = 'active' | 'attention' | 'idle';

export interface TaskWorkState {
  kind: TaskWorkStateKind;
  /** The chip's word; empty when hidden. */
  label: string;
  tone: TaskWorkTone;
  /** Plain popover lines, in order (never the agent-write line of states 2/3, which renders as its own line). */
  lines: string[];
  /** The grey "Edited over MCP … · <label>" line for a recent write by someone not working the Task. */
  editedLine: string | null;
  /** States 2/3: the existing "Agent wrote … · <label>" line is shown. */
  showAgentWriteLine: boolean;
  /** States 2/3: the existing session line (an active session that wrote to the Task) is shown. */
  showSessionLine: boolean;
}

export interface TaskWorkContext {
  /** Display names for principals, when the directory can read them. */
  assigneeName?: string | null;
  verifierName?: string | null;
  /** Date.now() for the heartbeat age; performance.now() is used for the write age. */
  now?: number;
  writeNow?: number;
}

const assigneeOf = (task: Pick<Task, 'assigneePrincipalId' | 'ownerPrincipalId'>): string | null =>
  task.assigneePrincipalId ?? task.ownerPrincipalId ?? null;

function activeWriteSessions(sessions: TaskSessionActivity | undefined | null): TaskLinkedSession[] {
  return (sessions?.sessions ?? []).filter(session => session.state === 'active' && session.linkSource === 'mcp_write');
}

export function activeReportedSessions(sessions: TaskSessionActivity | undefined | null): TaskLinkedSession[] {
  return (sessions?.sessions ?? []).filter(
    session => session.state === 'active' && session.linkSource === 'envelope_correlation' && session.isFocusedTask !== false,
  );
}

export function activeReadOnlySessions(sessions: TaskSessionActivity | undefined | null): TaskLinkedSession[] {
  return (sessions?.sessions ?? []).filter(session => session.state === 'active' && session.linkSource === 'mcp_read');
}

function minutesAgo(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const age = Math.max(0, now - at);
  return age < 60_000 ? 'just now' : `${formatElapsed(age)} ago`;
}

function hidden(): TaskWorkState {
  return { kind: 'hidden', label: '', tone: 'idle', lines: [], editedLine: null, showAgentWriteLine: false, showSessionLine: false };
}

/**
 * One pure function; the chip renders its result. First match wins (design
 * table, rows 1-9, plus C1's rows for a Task that is not In Progress but has an
 * Assignee and for Ideas).
 */
export function taskWorkState(
  task: Pick<Task, 'status' | 'assigneePrincipalId' | 'ownerPrincipalId' | 'autoStart' | 'possiblyStalledAt' | 'possiblyStalledReason'>,
  heartbeat: TaskActivity | undefined | null,
  sessions: TaskSessionActivity | undefined | null,
  write: TaskAgentWrite | undefined | null,
  context: TaskWorkContext = {},
): TaskWorkState {
  const status = task.status as string;
  // Row 1: a finished or archived Task has no work state.
  if (status === 'completed' || status === 'archived') return hidden();

  const now = context.now ?? Date.now();
  const assignee = assigneeOf(task);
  const assigneeName = assignee ? (context.assigneeName || 'the Worker') : null;
  // The gates the board card applies.
  const beat = activityApplies({ status: task.status }) ? heartbeat ?? null : null;
  const linked = sessionActivityApplies({ status: task.status }) ? sessions ?? null : null;
  const writers = activeWriteSessions(linked);
  const reported = activeReportedSessions(linked)
    .slice()
    .sort((a, b) => (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0));
  const readOnly = activeReadOnlySessions(linked);
  const newestReported = reported[0] ?? null;
  const reportedBy = newestReported?.by && newestReported.by.kind !== 'hidden' && newestReported.by.label
    ? newestReported.by.label
    : 'an agent';
  const reportedAge = newestReported ? minutesAgo(newestReported.lastSeenAt, now) : null;
  const reportedLine = newestReported
    ? `Telemetry active · ${reportedBy}${reportedAge ? ` · ${reportedAge}` : ''}`
    : null;
  const implementer = writers.find(session => session.agentRole === 'implementer'
    || (session.agentRole == null && assignee !== null && session.connectorId !== null
      && session.connectorId.toLowerCase() === assignee.toLowerCase()));
  const verifierSession = writers.find(session => session.agentRole === 'verifier');

  const writeActive = write?.state === 'active' && Boolean(write.at);
  const writer = write?.by && write.by.kind !== 'hidden' && write.by.label ? write.by.label : HIDDEN_WRITER;
  const writeAge = writeActive && write ? agentWriteAge(write, context.writeNow) : null;
  const editedLine = writeActive
    ? `Edited over MCP ${writeAge === null || writeAge < 60_000 ? 'just now' : `${formatElapsed(writeAge)} ago`} · ${writer}`
    : null;
  const heartbeatLine = beat && beat.receivedAt && beat.state !== 'unknown' && beat.state !== 'unavailable'
    ? `${assigneeName ? `Worker ${assigneeName}` : 'Heartbeat'} · heartbeat ${minutesAgo(beat.receivedAt, now)}`
    : null;

  const make = (kind: TaskWorkStateKind, label: string, tone: TaskWorkTone, lines: Array<string | null>, worked = false): TaskWorkState => ({
    kind, label, tone,
    lines: lines.filter((line): line is string => Boolean(line)),
    // A write never turns a chip green on its own; on a worked Task it is the worker's own line.
    editedLine: worked ? null : editedLine,
    showAgentWriteLine: worked && Boolean(write && write.state !== 'none'),
    showSessionLine: worked && writers.length > 0,
  });

  if (status === 'in-progress') {
    // Row 2: worked — the Assignee's heartbeat, or an active session writing as the implementer.
    if (beat?.state === 'active' || implementer) {
      return make('working', 'Working', 'active', [heartbeatLine], true);
    }
    // Coherence rule: active reporter telemetry while In Progress (except lease_expired) shows Working.
    if (task.possiblyStalledReason !== 'lease_expired' && reported.length > 0) {
      return make(
        'working',
        'Working',
        'active',
        [reportedLine, task.possiblyStalledAt ? 'No direct Task write recently' : null],
        true,
      );
    }
    // Row 4: stalled.
    if (task.possiblyStalledAt || beat?.state === 'stale' || linked?.needsAttention) {
      const reason = task.possiblyStalledReason === 'lease_expired'
        ? 'Lease expired'
        : beat?.state === 'stale' && beat.receivedAt
          ? `No heartbeat for ${formatElapsed(Math.max(0, now - Date.parse(beat.receivedAt)))}`
          : linked?.needsAttention
            ? 'Its agent session went quiet'
            : readOnly.length > 0
              ? 'No recent Task writes (read-only session linked)'
              : 'No recent activity';
      return make('stalled', 'Stalled', 'attention', [reason, reportedLine, assigneeName ? `Worker ${assigneeName}` : null]);
    }
    // Row 5: In Progress with nobody holding it.
    if (!assignee) return make('unassigned', 'Unassigned', 'attention', ['In Progress with no Worker']);
    // Row 6: claimed and quiet.
    return make('idle', 'Idle', 'idle', [beat?.receivedAt
      ? `Claimed by ${assigneeName} · last heartbeat ${minutesAgo(beat.receivedAt, now)}`
      : `Claimed by ${assigneeName} · no heartbeat yet`]);
  }

  if (status === 'review') {
    // Row 3: a Verifier's session is writing to it.
    if (verifierSession) return make('reviewing', 'Reviewing', 'active', [context.verifierName ? `Verifier ${context.verifierName}` : null], true);
    // Row 7: waiting for review.
    return make('in-review', 'In review', 'idle', [context.verifierName ? `Waiting for Verifier ${context.verifierName}` : 'Waiting for its Verifier']);
  }

  // To Do, Stuck, Ideas (and any status this build does not know).
  // C1: a Task with an Assignee is claimed, whatever its status says.
  if (assignee) {
    const where = status === 'stuck' ? 'Stuck' : status === 'ideas' ? 'in Ideas' : status === 'todo' ? 'not started' : null;
    return make('claimed', 'Claimed', 'idle', [`Claimed by ${assigneeName}${where ? ` · ${where}` : ''}`]);
  }
  // Row 8: armed and waiting for a worker.
  if (status === 'todo' && task.autoStart) return make('armed', 'Armed', 'idle', ['Waiting for a worker to claim it']);
  // Row 9.
  return make('not-claimed', 'Not claimed', 'idle', ['Nobody has claimed this Task']);
}

/** The chip's accessible summary: the state word, then its popover lines. */
export function taskWorkSummary(state: TaskWorkState): string {
  return [state.label, ...state.lines, state.editedLine].filter(Boolean).join(' · ');
}
