import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import type { Task } from '../../types/task';
import {
  SESSION_ACTIVITY_DEADLINE_MS,
  SESSION_ACTIVITY_REFRESH_MS,
  isSessionActiveElsewhere,
  readTaskSessions,
  type TaskLinkedSession,
  type TaskSessionCost,
  type TaskSessionList,
} from '../../hooks/useTaskSessionActivity';
import { formatDateTime } from '../../utils/dateFormat';
import { useVisibleRefetchInterval } from '../../utils/visibilityPolling';
import {
  CHANNEL_BINDING_SOURCE_LABELS,
  formatAmount,
  formatCount,
  formatDuration,
  shortSessionRef,
  statedEfforts,
  type TelemetryChannelBindingSource,
} from '../../utils/telemetryProjection';
import { sinceLastSeen } from './TaskSessionLine';
import '../../styles/telemetry-projection.css';
import { ScrollTable } from '../ui/ScrollTable';
import { OverflowList } from '../ui/OverflowList';
import { ModelChip } from '../ui/ModelChip';
import { HelpTip } from '../ui/HelpTip';
import { ProductIcon, SessionGlyphLegend, StateIcon, splitsEffortSuffix } from '../telemetry/sessionGlyphs';

/** The first page the panel reads: the route's default page size. */
export const TASK_SESSIONS_PANEL_LIMIT = 50;

/** What a reader sees where the server withheld spend or identity (no services:read). */
const NOT_DISCLOSED = 'Not shown';

const LINK_SOURCE_LABELS: Record<string, string> = {
  mcp_write: 'MCP write',
  mcp_read: 'MCP read (read-only)',
  envelope_correlation: 'Reported (telemetry)',
};

function costText(cost: TaskSessionCost[]): string {
  if (cost.length === 0) return '—';
  return cost.map(row => `${formatAmount(row.amount)}${row.currency ? ` ${row.currency}` : ''} (${row.basis})`).join(', ');
}

/** TRM Shepherd execution delta v2 section 6: a run's Agent says which Task role it was minted for. */
const AGENT_ROLE_LABELS: Record<string, string> = {
  implementer: 'Implementer run',
  verifier: 'Verifier run',
  shepherd: 'Shepherd run',
};

function byText(session: TaskLinkedSession): string {
  if (session.by.kind === 'hidden') return NOT_DISCLOSED;
  const who = session.by.label ?? (session.by.kind === 'agent' ? 'an agent' : 'a connector');
  const role = session.agentRole ? AGENT_ROLE_LABELS[session.agentRole] : undefined;
  return role ? `${who} (${role})` : who;
}

function elsewhereTitle(session: TaskLinkedSession): string {
  const lastAt = session.lastTaskActivityAt ? Date.parse(session.lastTaskActivityAt) : NaN;
  const lastActivity = Number.isFinite(lastAt)
    ? `; last activity on this Task ${formatDateTime(session.lastTaskActivityAt!)}`
    : '';
  return `Active elsewhere — working on another Task${lastActivity}`;
}

const Instant = ({ value }: { value: string }) => <time dateTime={value}>{formatDateTime(value)}</time>;

const Stat = ({
  label,
  value,
  wide = false,
  spanMobile = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
  spanMobile?: boolean;
}) => (
  <div
    className={`telemetry-task-kpi${wide ? ' telemetry-task-kpi--wide' : ''}${spanMobile ? ' telemetry-task-kpi--span-mobile' : ''}`}
  >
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
  const panelUid = useId();
  // The background re-read is paused while the tab is hidden (see `visibilityPolling`).
  const refetchInterval = useVisibleRefetchInterval(SESSION_ACTIVITY_REFRESH_MS);
  const query = useQuery({
    queryKey: ['task-sessions', task.id.toLowerCase()],
    queryFn: ({ signal }) => readPanel(task.id, signal),
    refetchInterval,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const list = query.data;
  const since = list ? sinceLastSeen(list) : null;
  const nudge = Boolean(list && task.status === 'in-progress' && list.activeCount === 0 && list.staleCount > 0);
  const effortsList = list && list.totals.allTokens !== null ? statedEfforts(list.totals.efforts) : [];
  return (
    <section className="task-detail-content-section" aria-labelledby="task-detail-agent-sessions-heading">
      <div className="telemetry-task-header">
        <h2 id="task-detail-agent-sessions-heading">Agent Sessions &amp; Spend</h2>
        <HelpTip
          label="Help: Agent Sessions and Spend"
          title="Time and cost calculation"
          docPath="/docs/tasks#agent-sessions-spend"
        >
          Wall-clock time spans from the first linked session&apos;s start to the last activity; summed session duration
          adds each session&apos;s own span so concurrent runs add up. Cost labels its basis (estimated vs provider).
        </HelpTip>
      </div>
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
            {list.activeCount > 0 && list.sessions.some(s => s.state === 'active') && !list.sessions.some(s => s.state === 'active' && s.isFocusedTask !== false) ? (
              <p className="telemetry-note telemetry-task-caption" data-testid="task-sessions-elsewhere-note">
                Linked sessions below are currently active elsewhere (working on another Task — not focused on this Task).
              </p>
            ) : list.activeCount > 0 && list.sessions.some(s => s.state === 'active') && !list.sessions.some(s => s.state === 'active' && s.linkSource === 'mcp_write') ? (
              task.status === 'in-progress' && list.sessions.some(s => s.state === 'active' && s.linkSource === 'envelope_correlation' && s.isFocusedTask !== false) ? (
                <p className="telemetry-note telemetry-task-caption" data-testid="task-sessions-telemetry-note">
                  Active session linked via reporter telemetry (no direct Task writes yet).
                </p>
              ) : (
                <p className="telemetry-note telemetry-task-caption" data-testid="task-sessions-passive-note">
                  Active sessions below are linked via read or reporter telemetry only (MCP read / Reported) — none has written to this Task, so the Task write indicator above counts only direct Task writes.
                </p>
              )
            ) : null}
            <div className="telemetry-task-summary">
              <dl className="telemetry-task-kpi-grid">
                <Stat label="Active" value={formatCount(list.activeCount)} />
                <Stat label="Stale" value={formatCount(list.staleCount)} />
                <Stat label="Total sessions" value={formatCount(list.total)} />
                <Stat label="Wall-clock time" value={formatDuration(list.totals.wallClockMs)} />
                <Stat wide label="Summed session duration" value={formatDuration(list.totals.sessionRunMs)} />
                <Stat wide label="All tokens" value={list.totals.allTokens === null ? NOT_DISCLOSED : formatCount(list.totals.allTokens)} />
                <Stat wide spanMobile label="Estimated cost" value={list.totals.allTokens === null ? NOT_DISCLOSED : costText(list.totals.cost)} />
              </dl>
              <dl className="telemetry-task-meta">
                <div className="telemetry-task-meta-group">
                  <dt>Models</dt>
                  <dd>
                    {list.totals.allTokens === null ? (
                      <span className="telemetry-task-meta-empty">{NOT_DISCLOSED}</span>
                    ) : list.totals.models.length === 0 ? (
                      <span className="telemetry-task-meta-empty">—</span>
                    ) : (
                      <ul className="telemetry-task-chip-list" aria-label="Models used">
                        {list.totals.models.map((model) => (
                          <li key={model}>
                            <ModelChip name={model} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </dd>
                </div>
                <div className="telemetry-task-meta-group">
                  <dt>Efforts</dt>
                  <dd>
                    {list.totals.allTokens === null ? (
                      <span className="telemetry-task-meta-empty">{NOT_DISCLOSED}</span>
                    ) : effortsList.length === 0 ? (
                      <span className="telemetry-task-meta-empty">—</span>
                    ) : (
                      <ul className="telemetry-task-chip-list" aria-label="Efforts used">
                        {effortsList.map((effort) => (
                          <li key={effort}>
                            <span className="telemetry-task-effort-chip">{effort}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </dd>
                </div>
              </dl>
            </div>
            {list.connectedNativeTotals && list.connectedNativeTotals.sessionCount > 0 && (
              <div className="telemetry-connected-native-summary" data-testid="task-connected-native-summary">
                <div className="telemetry-connected-native-head">
                  <strong>Verified connected native usage</strong>
                  <span className="telemetry-chip telemetry-chip--active">
                    {`${formatCount(list.connectedNativeTotals.sessionCount)} verified peer${list.connectedNativeTotals.sessionCount === 1 ? '' : 's'}`}
                  </span>
                </div>
                <dl className="telemetry-task-kpi-grid">
                  <Stat wide label="Connected peer tokens" value={formatCount(list.connectedNativeTotals.allTokens)} />
                  <Stat wide spanMobile label="Connected peer cost" value={costText(list.connectedNativeTotals.cost)} />
                </dl>
                {list.connectedNativeTotals.models.length > 0 && (
                  <p className="telemetry-note">
                    Peer models: {list.connectedNativeTotals.models.join(', ')}
                  </p>
                )}
                <p className="telemetry-note">
                  {list.connectedNativeTotals.sharedWithOtherTasks
                    ? 'Full native session usage is reported above rather than split across Tasks. Because one or more connected sessions touched multiple Tasks, these tokens are not assigned exclusively to this Task and stay separate from billable attribution and Stats totals.'
                    : 'Connected via verified prospective session attestation. Kept distinct from direct Task attribution, billable reporting, and Stats totals.'}
                </p>
              </div>
            )}
            <p className="telemetry-note telemetry-task-caption">
              Wall-clock time runs from the first linked session&apos;s start to the last activity;
              summed session duration adds each session&apos;s own span, so concurrent sessions add up.
              Cost shows its basis: <strong>estimated</strong> is what a reporter computed,{' '}
              <strong>provider</strong> what a provider stated.
            </p>
            {/* Card 3e6f46b8: the Sessions table's glyphs, chips and key; Product and State stay pinned. */}
            <SessionGlyphLegend products={list.sessions.map((session) => session.sourceProduct)} />
            <ScrollTable caption="Agent sessions linked to this Task" stickyColumns={2}>
              <table className="telemetry-table telemetry-table--task-sessions">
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
                      <td className="telemetry-session-glyph"><ProductIcon product={session.sourceProduct} /></td>
                      <td className="telemetry-session-glyph">
                        <StateIcon
                          state={session.state}
                          focused={!isSessionActiveElsewhere(session)}
                          elsewhereTitle={isSessionActiveElsewhere(session) ? elsewhereTitle(session) : undefined}
                        />
                      </td>
                      <td>{byText(session)}</td>
                      <td>
                        <span>{LINK_SOURCE_LABELS[session.linkSource] ?? session.linkSource}</span>
                        {session.connectedPeers && session.connectedPeers.length > 0 && (
                          <div className="telemetry-session-peer-inline">
                            {session.connectedPeers.map((peer) => (
                              <span key={peer.linkId} className="telemetry-session-peer-tag">
                                {`${peer.sourceProduct} ${shortSessionRef(peer.sessionRef)} (${CHANNEL_BINDING_SOURCE_LABELS[peer.bindingSource as TelemetryChannelBindingSource] ?? peer.bindingSource} · ${formatCount(peer.allTokens)} tokens${peer.sharedTaskCount > 1 ? ` · shared across ${formatCount(peer.sharedTaskCount)} Tasks` : ''})`}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td><Instant value={session.startedAt} /></td>
                      <td><Instant value={session.lastSeenAt} /></td>
                      <td className="telemetry-numeric">{formatDuration(session.durationMs)}</td>
                      <td>
                        {session.allTokens === null ? NOT_DISCLOSED : session.models.length === 0 ? '—' : (
                          <OverflowList
                            id={`task-session-models-${panelUid}-${index}`}
                            label="models"
                            visible={1}
                            items={session.models.map((model) => (
                              <ModelChip key={model} name={model} splitEffort={splitsEffortSuffix(session.sourceProduct, session.efforts)} />
                            ))}
                          />
                        )}
                      </td>
                      <td className="telemetry-numeric">{session.allTokens === null ? NOT_DISCLOSED : formatCount(session.allTokens)}</td>
                      <td>{session.sessionRef ? <span className="telemetry-mono">{shortSessionRef(session.sessionRef)}</span> : NOT_DISCLOSED}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollTable>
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
