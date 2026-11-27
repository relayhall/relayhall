import { useQuery } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import type { Task } from '../../types/task';
import {
  SESSION_ACTIVITY_DEADLINE_MS,
  SESSION_ACTIVITY_REFRESH_MS,
  readTaskSessions,
  type TaskLinkedSession,
  type TaskSessionCost,
  type TaskSessionList,
} from '../../hooks/useTaskSessionActivity';
import { formatDateTime } from '../../utils/dateFormat';
import {
  SESSION_STATE_HINTS,
  SESSION_STATE_LABELS,
  formatAmount,
  formatCount,
  formatDuration,
  shortSessionRef,
  statedEfforts,
} from '../../utils/telemetryProjection';
import { sinceLastSeen } from './TaskSessionLine';
import '../../styles/telemetry-projection.css';

/** The first page the panel reads: the route's default page size. */
export const TASK_SESSIONS_PANEL_LIMIT = 50;

/** What a reader sees where the server withheld spend or identity (no services:read). */
const NOT_DISCLOSED = 'Not shown';

const LINK_SOURCE_LABELS: Record<string, string> = {
  mcp_write: 'MCP write',
  mcp_read: 'MCP read',
  envelope_correlation: 'Reported',
};

function costText(cost: TaskSessionCost[]): string {
  if (cost.length === 0) return '—';
  return cost.map(row => `${formatAmount(row.amount)}${row.currency ? ` ${row.currency}` : ''} (${row.basis})`).join(', ');
}

function byText(session: TaskLinkedSession): string {
  if (session.by.kind === 'hidden') return NOT_DISCLOSED;
  return session.by.label ?? (session.by.kind === 'agent' ? 'an agent' : 'a connector');
}

const Instant = ({ value }: { value: string }) => <time dateTime={value}>{formatDateTime(value)}</time>;

const Stat = ({ label, value }: { label: string; value: string }) => (
  <div className="telemetry-stat">
    <dt>{label}</dt>
    <dd>{value}</dd>
  </div>
);

async function readPanel(taskId: string, signal: AbortSignal): Promise<TaskSessionList> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const deadline = setTimeout(abort, SESSION_ACTIVITY_DEADLINE_MS);
  try {
    return await readTaskSessions(taskId, { includeFinished: true, limit: TASK_SESSIONS_PANEL_LIMIT }, controller.signal);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
  }
}

/**
 * "Agent Sessions & Spend" on Task details (telemetry design v3 section 4.3,
 * plane 4; `GET /tasks/{id}/sessions`): the nudge when an In Progress Task has
 * no active session and a stale one, the summary strip, and the linked
 * sessions. Who, which models and what spend appear only where the server
 * disclosed them (services:read); otherwise those cells say "Not shown".
 * Loading, refusal and "nothing linked" are three different statements.
 *
 * NO LIVE REGION. The panel re-reads every thirty seconds in the background
 * of a page whose own alerts and status lines report what the reader DID; a
 * telemetry refusal or a nudge announced over them would interrupt that work
 * for something the reader did not ask about. The words are on the page.
 */
export function TaskAgentSessionsPanel({ task }: { task: Pick<Task, 'id' | 'status'> }) {
  const query = useQuery({
    queryKey: ['task-sessions', task.id.toLowerCase()],
    queryFn: ({ signal }) => readPanel(task.id, signal),
    refetchInterval: SESSION_ACTIVITY_REFRESH_MS,
    retry: false,
  });
  const list = query.data;
  const since = list ? sinceLastSeen(list) : null;
  const nudge = Boolean(list && task.status === 'in-progress' && list.activeCount === 0 && list.staleCount > 0);
  return (
    <section className="task-detail-content-section" aria-labelledby="task-detail-agent-sessions-heading">
      <h2 id="task-detail-agent-sessions-heading">Agent Sessions &amp; Spend</h2>
      {query.isPending ? <p className="telemetry-inline-status">Loading agent sessions…</p>
        : query.isError ? (
          <div className="telemetry-error">
            <AlertTriangle size={20} aria-hidden="true" />
            <div>
              <strong>Agent sessions could not be read.</strong>
              <p>{(query.error as Error).message}</p>
            </div>
          </div>
        ) : !list || list.total === 0 ? (
          <p className="telemetry-inline-status">
            No agent session is linked to this Task. A session is linked when an agent works on the Task
            through this board&apos;s MCP server or its reporter names the Task.
          </p>
        ) : (
          <>
            {nudge ? (
              <div className="telemetry-nudge">
                <AlertTriangle size={20} aria-hidden="true" />
                <p>
                  <strong>No agent session is active on this In Progress Task.</strong>{' '}
                  {`${formatCount(list.staleCount)} stale session${list.staleCount === 1 ? '' : 's'}`}
                  {since === null ? '' : `, last seen ${formatDuration(since)} ago`}. Nudge or restart the agent.
                </p>
              </div>
            ) : null}
            <dl className="telemetry-stat-grid">
              <Stat label="Active" value={formatCount(list.activeCount)} />
              <Stat label="Stale" value={formatCount(list.staleCount)} />
              <Stat label="Total sessions" value={formatCount(list.total)} />
              <Stat label="Wall-clock time" value={formatDuration(list.totals.wallClockMs)} />
              <Stat label="Summed session duration" value={formatDuration(list.totals.sessionRunMs)} />
              <Stat label="All tokens" value={list.totals.allTokens === null ? NOT_DISCLOSED : formatCount(list.totals.allTokens)} />
              <Stat label="Models" value={list.totals.allTokens === null ? NOT_DISCLOSED : list.totals.models.join(', ') || '—'} />
              <Stat label="Efforts" value={list.totals.allTokens === null ? NOT_DISCLOSED : statedEfforts(list.totals.efforts).join(', ') || '—'} />
              <Stat label="Estimated cost" value={list.totals.allTokens === null ? NOT_DISCLOSED : costText(list.totals.cost)} />
            </dl>
            <p className="telemetry-note">
              Wall-clock time runs from the first linked session&apos;s start to the last activity;
              summed session duration adds each session&apos;s own span, so concurrent sessions add up.
              Cost shows its basis: <strong>estimated</strong> is what a reporter computed,{' '}
              <strong>provider</strong> what a provider stated.
            </p>
            <div className="telemetry-table-scroll">
              <table className="telemetry-table">
                <caption className="sr-only">Agent sessions linked to this Task, most recently active first</caption>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col">State</th>
                    <th scope="col">By</th>
                    <th scope="col">Linked by</th>
                    <th scope="col">Started</th>
                    <th scope="col">Last seen</th>
                    <th scope="col" className="telemetry-numeric">Duration</th>
                    <th scope="col">Models</th>
                    <th scope="col" className="telemetry-numeric">All tokens</th>
                    <th scope="col">Session</th>
                  </tr>
                </thead>
                <tbody>
                  {list.sessions.map((session, index) => (
                    <tr key={`${session.sessionRef ?? 'hidden'}:${session.sourceProduct}:${session.startedAt}:${index}`}>
                      <td>{session.sourceProduct}</td>
                      <td>
                        <span
                          className={`telemetry-chip telemetry-chip--${session.state}`}
                          aria-label={`${SESSION_STATE_LABELS[session.state]} — ${SESSION_STATE_HINTS[session.state]}`}
                        >
                          {SESSION_STATE_LABELS[session.state]}
                        </span>
                      </td>
                      <td>{byText(session)}</td>
                      <td>{LINK_SOURCE_LABELS[session.linkSource] ?? session.linkSource}</td>
                      <td><Instant value={session.startedAt} /></td>
                      <td><Instant value={session.lastSeenAt} /></td>
                      <td className="telemetry-numeric">{formatDuration(session.durationMs)}</td>
                      <td>{session.allTokens === null ? NOT_DISCLOSED : session.models.join(', ') || '—'}</td>
                      <td className="telemetry-numeric">{session.allTokens === null ? NOT_DISCLOSED : formatCount(session.allTokens)}</td>
                      <td>{session.sessionRef ? <span className="telemetry-mono">{shortSessionRef(session.sessionRef)}</span> : NOT_DISCLOSED}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {list.nextOffset !== null || list.truncated ? (
              <p className="telemetry-note">
                {`Showing the ${formatCount(list.sessions.length)} most recently active of ${formatCount(list.total)} linked sessions.`}
              </p>
            ) : null}
          </>
        )}
    </section>
  );
}
