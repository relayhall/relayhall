/**
 * SessionsPage — always-on core surface (F11), now with the TW1c projection.
 *
 * The board holds no connection into any agent runtime: it never scrapes
 * harness state, sessions files, or transcripts. Session activity appears
 * here when reporter outposts self-report it through the typed ingest
 * contract, and — since card `35b73092` — when a Connector that declared a
 * telemetry tier works through the board's own MCP server: the board then
 * records that Connector's session from the tool calls it received, under
 * the product `mcp`. With neither, the page renders its documented empty
 * state — the zero-config default, not an error.
 *
 * WHAT IS NEW (card `50e74c1d`): when reporters HAVE pushed, the page renders
 * the derived presence projection (one chip per telemetry source, on the
 * shipped `active | idle | stale` vocabulary) and the Tier-0 session timeline
 * above the same explanatory material.
 *
 * TIER 0 ONLY. Every column here is metadata the Tier-0 policy engine already
 * bounded — a pseudonymous session reference, a product name, a model name, a
 * token count, a timestamp. There is no transcript pane, because Tier 0 stores
 * no content at all (§6.3 default OFF); the transcript surface arrives with
 * TW5 and its `telemetry-contents:read` selector, and nothing on this page
 * anticipates it.
 *
 * THREE STATES, NEVER CONFLATED. Loading, error and empty are separate: a
 * refusal renders as a refusal, not as "no reporters connected". An operator
 * reading the empty state must be able to trust that it means what it says.
 *
 * THE MCP ACTION LOG (card `ab8f78e9`, owner ruling E91). An `mcp` session's
 * expanded timeline also lists the tool calls the board's MCP server received
 * inside it — tool, target, outcome, duration, time; never arguments — with an
 * honest empty state and the plain statement that REST and CLI calls are not
 * shown. It rides the session's own point read, so it adds no visibility.
 *
 * SHORT SESSIONS, THE FILTER AND PAGING (card `0ac41d40`, owner ruling E89
 * (b)). The server hides SHORT sessions — at most three events, under two
 * minutes, no model and no tokens — before its row limit and says how many it
 * hid; "Show N short sessions" asks for them. A Reporter and a Product select
 * narrow the list on the server, and "Load more" asks for the next page.
 *
 * THE POLL REFRESHES THE LOADED WINDOW. Every 20 s the infinite query re-reads
 * EVERY page it has loaded, in order from the first, each next offset taken
 * from the page just re-read — so the page keeps showing the newest
 * (pages × 50) rows under the CURRENT filter and toggle, the number of loaded
 * pages is kept (fewer only when the list itself shrank), and rows are
 * de-duplicated by their triple. The filter, the toggle and every open
 * timeline are the reader's own state: a poll never writes them. Only the
 * reader changing the filter or the toggle starts again from the first page.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronRight, HelpCircle, Laptop, Radio, Search, UserRound, X } from 'lucide-react';
import { Button } from '../components/Button';
import { SegmentedControl } from '../components/ui/SegmentedControl';
import { CoreSurfacePlaceholder } from '../components/CoreSurfacePlaceholder';
import { formatDateTime } from '../utils/dateFormat';
import {
  MCP_ACTION_LOG_PRODUCT,
  MCP_PRESENCE_NOTE,
  PRESENCE_LABELS,
  SESSIONS_WHOSE_PARAM,
  SESSIONS_WINDOW_DAYS,
  SESSION_STATE_HINTS,
  TELEMETRY_POLL_MS,
  adapterHealthTone,
  describeActionOutcome,
  describeAdapterHealth,
  describeShortSession,
  fetchPresence,
  fetchSession,
  fetchSessions,
  fetchSessionsCounts,
  formatCount,
  formatDeviceLabel,
  formatDuration,
  parseWhoseParam,
  reporterName,
  shortSessionRef,
  collapsePresenceByConnector,
  statedEffort,
  statedEfforts,
  useDocumentVisible,
  type TelemetryConnectorTile,
  type TelemetryPresenceRow,
  type TelemetrySessionAction,
  type TelemetrySessionRow,
  type TelemetryWhose,
} from '../utils/telemetryProjection';
import '../styles/telemetry-projection.css';
import './SessionsPage.css';
import { ScrollTable } from '../components/ui/ScrollTable';
import { OverflowList } from '../components/ui/OverflowList';
import { BoardCallsMarker, ModelChip } from '../components/ui/ModelChip';
import {
  ConnectorIcon,
  ProductIcon,
  SessionGlyphLegend,
  StateIcon,
  channelChipLabel,
  connectorTypeLabel,
  splitsEffortSuffix,
} from '../components/telemetry/sessionGlyphs';

/** One instant, rendered once, by the one date formatter. */
const Instant: React.FC<{ value: string }> = ({ value }) => (
  <time dateTime={value}>{formatDateTime(value)}</time>
);

type SourceSortBy = 'activity' | 'connector' | 'device' | 'name';
type SourceGroupBy = 'none' | 'connector' | 'device';

const SORT_LABELS: Record<SourceSortBy, string> = {
  activity: 'Activity',
  connector: 'Connector type',
  device: 'Device',
  name: 'Name',
};

const GROUP_LABELS: Record<SourceGroupBy, string> = {
  none: 'None (flat list)',
  connector: 'Connector type',
  device: 'Device',
};

function describeSourceGrouping(groupBy: SourceGroupBy, sortBy: SourceSortBy): string {
  const sortNote = sortBy === 'activity'
    ? 'sorted by Activity (Active first, then active sessions, then most recent)'
    : `sorted by ${SORT_LABELS[sortBy]}`;
  return `Current grouping: ${GROUP_LABELS[groupBy]} · ${sortNote}.`;
}

const STATE_ORDER: Record<TelemetryPresenceRow['state'], number> = {
  active: 0,
  idle: 1,
  stale: 2,
};

function sortConnectorTiles(tiles: readonly TelemetryConnectorTile[], sortBy: SourceSortBy): TelemetryConnectorTile[] {
  return [...tiles].sort((a, b) => {
    if (sortBy === 'connector') {
      return connectorTypeLabel(a.primaryProduct).localeCompare(connectorTypeLabel(b.primaryProduct))
        || reporterName(a).localeCompare(reporterName(b))
        || a.connectorId.localeCompare(b.connectorId);
    }
    if (sortBy === 'device') {
      const devA = formatDeviceLabel(a) ?? '\uffff';
      const devB = formatDeviceLabel(b) ?? '\uffff';
      return devA.localeCompare(devB)
        || reporterName(a).localeCompare(reporterName(b))
        || a.primaryProduct.localeCompare(b.primaryProduct)
        || a.connectorId.localeCompare(b.connectorId);
    }
    if (sortBy === 'name') {
      return reporterName(a).localeCompare(reporterName(b))
        || a.connectorId.localeCompare(b.connectorId);
    }
    // Default 'activity': active first, busiest active sessions first, newest lastSeenAt.
    return STATE_ORDER[a.state] - STATE_ORDER[b.state]
      || b.activeSessionCount - a.activeSessionCount
      || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
  });
}

function groupConnectorTiles(
  tiles: readonly TelemetryConnectorTile[],
  groupBy: SourceGroupBy,
): Array<{ key: string; label: string; items: TelemetryConnectorTile[] }> {
  if (groupBy === 'none') return [{ key: 'all', label: '', items: [...tiles] }];
  const buckets = new Map<string, { label: string; items: TelemetryConnectorTile[] }>();
  for (const tile of tiles) {
    const label = groupBy === 'connector'
      ? connectorTypeLabel(tile.primaryProduct)
      : (formatDeviceLabel(tile) ?? 'Unassigned device');
    const key = label.toLowerCase();
    const bucket = buckets.get(key) ?? { label, items: [] };
    bucket.items.push(tile);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .sort(([, a], [, b]) => {
      if (groupBy === 'device') {
        if (a.label === 'Unassigned device') return 1;
        if (b.label === 'Unassigned device') return -1;
      }
      return a.label.localeCompare(b.label);
    })
    .map(([key, bucket]) => ({ key, ...bucket }));
}

const PresenceChip: React.FC<{
  tile: TelemetryConnectorTile;
  selected: boolean;
  activeProduct: string;
  onSelect: (tile: TelemetryConnectorTile) => void;
}> = ({ tile, selected, activeProduct, onSelect }) => {
  const activeCount = tile.activeSessionCount;
  const deviceLabel = formatDeviceLabel(tile) ?? 'Unassigned device';
  const typeLabel = connectorTypeLabel(tile.primaryProduct);
  const name = reporterName(tile);
  return (
    <li className="telemetry-source-card">
      <button
        type="button"
        className={`telemetry-source-tile${selected ? ' telemetry-source-tile--selected' : ''}`}
        aria-pressed={selected}
        onClick={() => onSelect(tile)}
      >
        <div className="telemetry-source-head">
          <div className="telemetry-source-identity">
            <ConnectorIcon product={tile.primaryProduct} size={16} decorative />
            <div className="telemetry-source-titles">
              <span className="telemetry-source-product" title={name}>{name}</span>
              <span className="telemetry-source-type" title={tile.primaryProduct}>{typeLabel}</span>
            </div>
          </div>
          <span
            className={`telemetry-chip telemetry-chip--${tile.state}`}
            aria-label={`${PRESENCE_LABELS[tile.state]} — ${SESSION_STATE_HINTS[tile.state]}`}
          >
            {PRESENCE_LABELS[tile.state]}
          </span>
        </div>
        <div className="telemetry-source-meta">
          <span className="telemetry-source-active-count">
            {formatCount(activeCount)} active {activeCount === 1 ? 'session' : 'sessions'}
          </span>
          <span className="telemetry-source-device" title={deviceLabel}>
            <Laptop size={16} aria-hidden="true" />
            <span>{deviceLabel}</span>
          </span>
        </div>
        <ul className="telemetry-source-channels" aria-label={`Reporting channels for ${name}`}>
          {tile.channels.map((ch) => (
            <li
              key={ch.sourceProduct}
              className={`telemetry-source-channel-chip${activeProduct === ch.sourceProduct ? ' telemetry-source-channel-chip--active' : ''}`}
            >
              <ConnectorIcon product={ch.sourceProduct} size={16} decorative />
              <span>{channelChipLabel(ch.sourceProduct)}</span>
            </li>
          ))}
        </ul>
      </button>
    </li>
  );
};

const ReportingSourceDetails: React.FC<{
  tile: TelemetryConnectorTile;
  activeProduct: string;
  onSelectChannel: (product: string) => void;
  onClear: () => void;
}> = ({ tile, activeProduct, onSelectChannel, onClear }) => {
  const name = reporterName(tile);
  const activeCount = tile.activeSessionCount;
  const deviceLabel = formatDeviceLabel(tile) ?? 'Not reported';
  const channelProducts = tile.channels.map((c) => c.sourceProduct).join(', ');
  const singleChannel = tile.channels.length === 1 ? tile.channels[0] : null;
  return (
    <section
      className="telemetry-source-details"
      aria-label={`Details for ${name} (${channelProducts})`}
    >
      <div className="telemetry-source-details-head">
        <h3 className="telemetry-source-details-title">
          <ConnectorIcon product={tile.primaryProduct} size={16} decorative />
          <span>{name}</span>
          <span className="telemetry-source-type">({channelProducts})</span>
        </h3>
        <Button
          variant="secondary"
          size="compact"
          icon={<X size={16} aria-hidden="true" />}
          onClick={onClear}
        >
          Clear selection
        </Button>
      </div>
      <dl className="telemetry-source-details-grid">
        <div><dt>Status</dt><dd>{PRESENCE_LABELS[tile.state]}</dd></div>
        <div><dt>Device</dt><dd>{deviceLabel}{tile.deviceSource === 'manual' ? ' (custom)' : ''}</dd></div>
        <div><dt>Active sessions</dt><dd>{formatCount(activeCount)}</dd></div>
        <div><dt>Sessions (7d)</dt><dd>{formatCount(tile.sessionCount)}</dd></div>
        <div><dt>Events (7d)</dt><dd>{formatCount(tile.eventCount)}</dd></div>
        <div><dt>Errors (7d)</dt><dd>{formatCount(tile.errorCount)}</dd></div>
        <div><dt>Last seen</dt><dd><Instant value={tile.lastSeenAt} /></dd></div>
        {singleChannel?.adapter && (
          <div><dt>Adapter</dt><dd>{singleChannel.adapter}{singleChannel.adapterVersion ? ` (${singleChannel.adapterVersion})` : ''}</dd></div>
        )}
      </dl>
      {tile.channels.length > 1 && (
        <div className="telemetry-source-channel-breakdown">
          <span className="telemetry-channel-filters-label">Reporting channels</span>
          <div className="telemetry-channel-chip-row" role="group" aria-label={`Filter ${name} by reporting channel`}>
            <button
              type="button"
              className={`telemetry-channel-filter-chip${activeProduct === '' ? ' telemetry-channel-filter-chip--active' : ''}`}
              aria-pressed={activeProduct === ''}
              onClick={() => onSelectChannel('')}
            >
              <span>All channels ({formatCount(tile.channels.length)})</span>
            </button>
            {tile.channels.map((ch) => {
              const isSelected = activeProduct === ch.sourceProduct;
              return (
                <button
                  key={ch.sourceProduct}
                  type="button"
                  className={`telemetry-channel-filter-chip${isSelected ? ' telemetry-channel-filter-chip--active' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectChannel(isSelected ? '' : ch.sourceProduct)}
                >
                  <ConnectorIcon product={ch.sourceProduct} size={16} decorative />
                  <span>
                    {channelChipLabel(ch.sourceProduct)} ({formatCount(ch.activeSessionCount ?? 0)} active · {formatCount(ch.sessionCount)} 7d)
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {tile.multipleHostnames && (
        <p className="telemetry-source-frame" role="status">
          Multiple hosts reported for this Connector ({(tile.reportedHostnames ?? []).join(', ')}). Consider separate Connectors per machine.
        </p>
      )}
      {tile.connectorFrame && tile.state !== 'active' && (
        <p className="telemetry-source-frame">
          Reporter process {PRESENCE_LABELS[tile.connectorFrame.state].toLowerCase()} at{' '}
          <Instant value={tile.connectorFrame.receivedAt} />
        </p>
      )}
      {tile.adapterHealth.length > 0 && (
        <ul
          className="telemetry-health-list"
          aria-label={`Connector health for ${name} (shared by every product it reports)`}
        >
          {tile.adapterHealth.map((health) => (
            <li key={health.source}>
              <span className={`telemetry-chip telemetry-chip--${adapterHealthTone(health.status)}`}>
                {describeAdapterHealth(health)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

/**
 * The MCP ACTION LOG of one session (card `ab8f78e9`, owner ruling E91): each
 * tool call the board's MCP server received inside the session — tool, the
 * object it named, outcome, duration, time — and never its arguments. It
 * arrives with the session's own detail read, so it is visible to exactly the
 * readers of the session and to nobody else.
 */
const SessionActions: React.FC<{
  sessionRef: string;
  actions: TelemetrySessionAction[];
  truncated: boolean;
}> = ({ sessionRef, actions, truncated }) => (
  <section className="telemetry-section" aria-label={`MCP tool calls in session ${shortSessionRef(sessionRef)}`}>
    <h3>MCP tool calls</h3>
    {actions.length === 0 ? (
      <p className="telemetry-inline-status">
        No MCP tool calls are recorded for this session. Calls are recorded from the
        first call after this log was introduced, and only inside a live session.
      </p>
    ) : (
      <table className="telemetry-table telemetry-table--timeline">
        <caption className="sr-only">
          MCP tool calls in session {shortSessionRef(sessionRef)}, most recent first
        </caption>
        <thead>
          <tr>
            <th scope="col">Observed</th>
            <th scope="col">Tool</th>
            <th scope="col">Target</th>
            <th scope="col">Outcome</th>
            <th scope="col" className="telemetry-numeric">Duration</th>
          </tr>
        </thead>
        <tbody>
          {actions.map((action, index) => (
            <tr key={`${action.observedAt}:${action.toolName}:${index}`}>
              <td><Instant value={action.observedAt} /></td>
              <td><span className="telemetry-mono">{action.toolName}</span></td>
              <td>
                {action.targetType && action.targetId
                  ? <>{action.targetType} <span className="telemetry-mono">{action.targetId}</span></>
                  : '—'}
              </td>
              <td>{describeActionOutcome(action)}</td>
              <td className="telemetry-numeric">{`${formatCount(action.durationMs)} ms`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
    {truncated && (
      <p className="telemetry-inline-status">
        Showing the most recent tool calls only — this session has more than the timeline limit.
      </p>
    )}
    <p className="telemetry-note">
      MCP only: calls made over the REST API or the CLI are not shown here. Tool
      arguments are never recorded.
    </p>
  </section>
);

const SessionTimeline: React.FC<{ session: TelemetrySessionRow }> = ({ session }) => {
  const { sessionRef, connectorId, sourceProduct } = session;
  const documentVisible = useDocumentVisible();
  const query = useQuery({
    // The cache key is the TRIPLE, for the same reason the route is: two
    // Connectors reporting one product and one source-side session id share a
    // pseudonym, and a cache keyed on the pseudonym alone would serve one
    // session's timeline for the other.
    queryKey: ['telemetry-session', connectorId, sourceProduct, sessionRef],
    queryFn: () => fetchSession({ sessionRef, connectorId, sourceProduct }),
    refetchInterval: documentVisible ? TELEMETRY_POLL_MS : false,
    refetchIntervalInBackground: false,
  });

  if (query.isPending) return <p className="telemetry-inline-status">Loading the timeline…</p>;
  if (query.isError) {
    return (
      <p className="telemetry-inline-status telemetry-inline-status--error" role="alert">
        {(query.error as Error).message}
      </p>
    );
  }
  const detail = query.data;
  const actionLog = sourceProduct === MCP_ACTION_LOG_PRODUCT && detail ? (
    <SessionActions
      sessionRef={sessionRef}
      actions={detail.actions ?? []}
      truncated={detail.actionsTruncated === true}
    />
  ) : null;
  if (!detail || detail.events.length === 0) {
    return (
      <>
        <p className="telemetry-inline-status">This session reported no events inside the window.</p>
        {actionLog}
      </>
    );
  }

  return (
    <>
      <table className="telemetry-table telemetry-table--timeline">
        <caption className="sr-only">
          Tier-0 event timeline for session {shortSessionRef(sessionRef)}
        </caption>
        <thead>
          <tr>
            <th scope="col">Observed</th>
            <th scope="col">Kind</th>
            <th scope="col">Phase</th>
            <th scope="col">Model</th>
            <th scope="col">Effort</th>
            <th scope="col">Outcome</th>
            <th scope="col" className="telemetry-numeric">In</th>
            <th scope="col" className="telemetry-numeric">Out</th>
            <th scope="col" className="telemetry-numeric">Duration</th>
          </tr>
        </thead>
        <tbody>
          {detail.events.map((event) => (
            <tr key={event.eventId}>
              <td><Instant value={event.observedAt} /></td>
              <td>{event.kind}</td>
              <td>{event.phase ?? '—'}</td>
              <td>{event.modelResolved ?? '—'}</td>
              <td>{statedEffort(event.reasoningEffort) ?? '—'}</td>
              <td>{event.errorType ?? event.outcomeStatus ?? '—'}</td>
              <td className="telemetry-numeric">
                {event.inputTokens === null ? '—' : formatCount(event.inputTokens)}
              </td>
              <td className="telemetry-numeric">
                {event.outputTokens === null ? '—' : formatCount(event.outputTokens)}
              </td>
              <td className="telemetry-numeric">
                {event.durationMs === null ? '—' : `${formatCount(Math.round(event.durationMs))} ms`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {detail.truncated && (
        <p className="telemetry-inline-status">
          Showing the most recent events only — this session has more than the timeline limit.
        </p>
      )}
      {actionLog}
    </>
  );
};

/**
 * Whose agent a row is (card 89796bca): a quiet chip under the Connector name,
 * present only in "All I can see" (the board sends `account` only then). The
 * reader's own rows read "You", so other people's agents stand out; another
 * Account's chip carries its display name in the text and in `title`.
 */
const OwningAccount: React.FC<{ account: NonNullable<TelemetrySessionRow['account']> }> = ({ account }) => {
  const name = account.displayName ?? account.id;
  if (account.own) {
    return (
      <span
        className="telemetry-session-reporter telemetry-session-whose"
        title={`You (${name})`}
      >
        You
      </span>
    );
  }
  return (
    <span className="telemetry-session-owner-row">
      <span className="telemetry-session-external-mark" title="Not owned by your account">
        <UserRound size={16} aria-hidden="true" />
        <span className="sr-only">Other account:</span>
      </span>
      <Link
        to={`/access-map?centre=${encodeURIComponent(`account:${account.id}`)}`}
        className="telemetry-session-reporter telemetry-session-whose telemetry-session-whose--external"
        title={name}
        aria-label={`Owned by ${name} (not your account) — open in Access map`}
      >
        {name}
      </Link>
    </span>
  );
};

/** The two choices of the switch (card 89796bca, design section 5). */
const WHOSE_OPTIONS: Array<{ value: TelemetryWhose; label: string }> = [
  { value: 'mine', label: 'My agents' },
  { value: 'all', label: 'All I can see' },
];

const SessionRow: React.FC<{ session: TelemetrySessionRow }> = ({ session }) => {
  const [open, setOpen] = useState(false);
  // The DOM id carries the whole key too: two rows sharing a pseudonym would
  // otherwise emit duplicate ids, which is both an axe violation and an
  // `aria-controls` that points at the wrong panel.
  const panelId = `telemetry-timeline-${session.connectorId}-${session.sourceProduct}-${session.sessionRef}`;
  const splitEffort = splitsEffortSuffix(session.sourceProduct, session.efforts);
  const linkedTasks = session.linkedTasks ?? [];
  return (
    <>
      <tr>
        {/* The row's name (card 3e6f46b8): a reader hears it on every cell. */}
        <th scope="row" className="telemetry-session-ref">
          <button
            type="button"
            className="telemetry-disclosure"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((was) => !was)}
          >
            {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
            <span className="telemetry-mono">{shortSessionRef(session.sessionRef)}</span>
          </button>
        </th>
        <td className="telemetry-session-glyph"><StateIcon state={session.state} /></td>
        <td className="telemetry-session-glyph"><ProductIcon product={session.sourceProduct} /></td>
        <td>
          <span className="telemetry-session-reporter" title={reporterName(session)}>{reporterName(session)}</span>
          {session.account && <OwningAccount account={session.account} />}
        </td>
        <td><Instant value={session.lastSeenAt} /></td>
        <td className="telemetry-session-models">
          {session.models.length > 0 ? (
            <OverflowList
              id={`${panelId}-models`}
              label="models"
              visible={1}
              items={session.models.map((model) => <ModelChip key={model} name={model} splitEffort={splitEffort} />)}
            />
          ) : session.sourceProduct === MCP_ACTION_LOG_PRODUCT ? <BoardCallsMarker /> : '—'}
        </td>
        <td className="telemetry-numeric">
          {formatDuration(Date.parse(session.lastSeenAt) - Date.parse(session.startedAt))}
        </td>
        <td className="telemetry-numeric">{formatCount(session.eventCount)}</td>
        <td className="telemetry-numeric">{formatCount(session.totalTokens)}</td>
        <td className="telemetry-numeric">
          {typeof session.allTokens === 'number' ? formatCount(session.allTokens) : '—'}
        </td>
        <td><Instant value={session.startedAt} /></td>
        <td><span className="telemetry-session-effort">{statedEfforts(session.efforts).join(', ') || '—'}</span></td>
        <td className="telemetry-session-linked">
          {linkedTasks.length > 0 ? (
            <OverflowList
              id={`${panelId}-tasks`}
              label="linked Tasks"
              visible={3}
              items={linkedTasks.map((taskId) => (
                <Link key={taskId} className="telemetry-mono" to={`/tasks/${encodeURIComponent(taskId)}`} aria-label={`Open Task ${taskId}`}>
                  {taskId.slice(0, 8)}
                </Link>
              ))}
            />
          ) : '—'}
        </td>
      </tr>
      {open && (
        <tr id={panelId} className="telemetry-timeline-row">
          <td colSpan={SESSION_COLUMNS.length}><SessionTimeline session={session} /></td>
        </tr>
      )}
    </>
  );
};

/**
 * The columns, in the order a reader scans them (card 3e6f46b8): what the
 * session is and how it stands first, the main numbers next; Started and
 * Effort move right (Duration already says how long).
 */
const SESSION_COLUMNS: ReadonlyArray<{ label: string; numeric?: boolean }> = [
  { label: 'Session' }, { label: 'State' }, { label: 'Product' }, { label: 'Reporter' }, { label: 'Last seen' },
  { label: 'Models' }, { label: 'Duration', numeric: true }, { label: 'Events', numeric: true },
  { label: 'Tokens', numeric: true }, { label: 'All tokens', numeric: true }, { label: 'Started' }, { label: 'Effort' },
  { label: 'Linked Tasks' },
];

const EMPTY_STATE = (
  <CoreSurfacePlaceholder
    icon={<Radio size={56} aria-hidden="true" />}
    heading="No reporters connected"
    description={
      <>
        Agent sessions appear here when connectors self-report their activity,
        or when a connector that declared a telemetry tier works through this
        board&apos;s MCP server — the board then records that session from the
        tool calls it received. The board never reads harness state, sessions
        files, or transcripts. An empty page means neither has happened yet,
        not that something is broken.
      </>
    }
    sections={[
      {
        title: 'How session reporting works',
        items: [
          <>
            <strong>Outposts</strong> — reporters that run alongside your
            agent runtime — push session events to the board. An outpost
            runs beside the runtime; a plugin installs into the board.
          </>,
          <>
            The board stores only what reporters send. There is no
            board-side polling, file watching, or transcript scraping.
          </>,
          <>
            A connector whose descriptor declares a telemetry tier and that
            works through this board&apos;s MCP server appears here as an{' '}
            <code>mcp</code> source, recorded from the tool calls the board
            itself received — nothing else about its runtime is read.
          </>,
          <>
            The typed ingest contract lives at{' '}
            <code>backend/src/types/CanonicalSession.ts</code>; ingest
            health is served at{' '}
            <code>GET /api/sessions/pipeline-health</code>.
          </>,
        ],
      },
      {
        title: 'How to set it up',
        ordered: true,
        items: [
          <>
            Install a reporter outpost next to the agent runtime you
            want to see here.
          </>,
          <>
            Give it a board credential scoped for reporting and point it at
            this board&apos;s API.
          </>,
          <>
            Agent sessions stream in as the reporter sends them — there is
            nothing to configure board-side.
          </>,
        ],
      },
    ]}
    footer={
      <>
        <strong>Docs:</strong> see <code>docs/observability.md</code> in
        the repository for the reporter model, the ingest contract, and the
        pipeline-health surface.
      </>
    }
  />
);

const LinkedSession: React.FC<{sessionRef:string;connectorId:string;sourceProduct:string}> = key => {
  const documentVisible = useDocumentVisible();
  const query=useQuery({queryKey:['telemetry-session',key.connectorId,key.sourceProduct,key.sessionRef],queryFn:()=>fetchSession(key),refetchInterval:documentVisible?TELEMETRY_POLL_MS:false,refetchIntervalInBackground:false});
  if(query.isPending) return <p role="status">Loading linked native session…</p>;
  if(query.error || !query.data) return <p role="alert">Linked native session is restricted, expired or unavailable.</p>;
  return <section aria-label="Linked native session"><h2>Linked native session</h2><p>{key.sourceProduct} · {key.connectorId} · {key.sessionRef}</p><SessionTimeline session={query.data.session}/></section>;
};
/** A session's identity, as the React key, the cache key and the route use it. */
const sessionIdentity = (row: { connectorId: string; sourceProduct: string; sessionRef: string }): string =>
  `${row.connectorId}:${row.sourceProduct}:${row.sessionRef}`;

/**
 * The choices the Reporter and Product selects offer: every reporter and
 * product the presence projection names, plus the CURRENT choice even when a
 * poll no longer names it — a select whose value vanished from its options
 * would silently show "All" while the list stayed filtered.
 */
function filterChoices(
  sources: TelemetryPresenceRow[],
  connectorId: string,
  sourceProduct: string,
  knownNames: Map<string, string>,
): { reporters: Array<{ id: string; name: string }>; products: string[] } {
  const reporters = new Map<string, string>();
  for (const source of sources) reporters.set(source.connectorId, reporterName(source));
  if (connectorId && !reporters.has(connectorId)) {
    reporters.set(connectorId, knownNames.get(connectorId) ?? connectorId);
  }
  const products = new Set(sources.map((source) => source.sourceProduct));
  if (sourceProduct) products.add(sourceProduct);
  return {
    reporters: [...reporters.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    products: [...products].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * The URL parameters of a deep link to ONE session (`?sessionRef&connectorId&sourceProduct`):
 * the Action Center drops them when another tab is chosen (owner ruling E453).
 */
export const SESSION_LINK_PARAMS = ['sessionRef', 'connectorId', 'sourceProduct'] as const;

/**
 * The reported agent sessions. Since owner ruling E453 this is the Action
 * Center's Agent sessions tab (`embedded`): the page's own heading gives way to
 * the tab's panel heading, and `/sessions` is an alias of that tab.
 */
function tileMatchesSearch(tile: TelemetryConnectorTile, query: string): boolean {
  const fields = [
    tile.connectorDisplayName ?? '',
    tile.connectorHandle ?? '',
    tile.connectorId,
    tile.device ?? '',
    tile.primaryProduct,
    channelChipLabel(tile.primaryProduct),
    ...tile.channels.flatMap((ch) => [ch.sourceProduct, channelChipLabel(ch.sourceProduct), ch.adapter ?? '', ch.device ?? '']),
  ];
  return fields.some((value) => value.toLowerCase().includes(query));
}

function sessionMatchesSearch(session: TelemetrySessionRow, query: string): boolean {
  const fields = [
    session.connectorDisplayName ?? '',
    session.connectorHandle ?? '',
    session.connectorId,
    session.sourceProduct,
    channelChipLabel(session.sourceProduct),
    session.sessionRef,
    session.lastPhase ?? '',
    ...session.models,
  ];
  return fields.some((value) => value.toLowerCase().includes(query));
}

function sessionsCountFallback(rows: TelemetrySessionRow[] | undefined): number {
  return Array.isArray(rows) ? rows.length : 0;
}

export const SessionsPage: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const [params, setParams] = useSearchParams();
  // Card 89796bca: "My agents" by default; "All I can see" lives in the URL as
  // whose=all so it can be bookmarked and the Back button works. It is not part
  // of the one-session deep link above and is dropped when the tab is left.
  const whose = parseWhoseParam(params.get(SESSIONS_WHOSE_PARAM));
  const linked={sessionRef:params.get('sessionRef')||'',connectorId:params.get('connectorId')||'',sourceProduct:params.get('sourceProduct')||''};
  const hasLinked=Object.values(linked).some(Boolean);
  const validLinked=/^rhp_[A-Za-z0-9_-]+$/.test(linked.sessionRef) && /^[0-9a-f-]{36}$/i.test(linked.connectorId) && /^[a-z][a-z0-9._-]{0,63}$/.test(linked.sourceProduct);
  // The reader's own choices. Never written by a poll, and NOT kept in the URL:
  // `connectorId` and `sourceProduct` there are the deep link to ONE session.
  const documentVisible = useDocumentVisible();
  const pollInterval = documentVisible ? TELEMETRY_POLL_MS : false;
  const [connectorId, setConnectorId] = useState('');
  const [sourceProduct, setSourceProduct] = useState('');
  const [selectedConnectorId, setSelectedConnectorId] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SourceSortBy>('activity');
  const [groupBy, setGroupBy] = useState<SourceGroupBy>('none');
  const [includeShort, setIncludeShort] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [keyOpen, setKeyOpen] = useState(false);
  const keyButtonRef = useRef<HTMLButtonElement>(null);
  const keyPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!keyOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setKeyOpen(false);
        keyButtonRef.current?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target
        && !keyButtonRef.current?.contains(target)
        && !keyPopoverRef.current?.contains(target)
      ) {
        setKeyOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [keyOpen]);
  type ExtraPageParam = { cursor: string } | { offset: number };
  const [extraStartParam, setExtraStartParam] = useState<ExtraPageParam | null>(null);
  // The last name each reporter was shown under, so a choice a poll no longer
  // names keeps its name in the select.
  const knownNames = useRef(new Map<string, string>());
  const presenceQuery = useQuery({
    queryKey: ['telemetry-presence', whose],
    queryFn: () => fetchPresence({ whose }),
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
    // Switching whose keeps the previous sources on screen while the other
    // set loads, so the switch (and its focus) never unmounts under the reader.
    placeholderData: keepPreviousData,
  });
  // Refresh ONLY page 1 (offset === 0) on the poll interval, pausing when tab is hidden.
  const page1Query = useQuery({
    queryKey: ['telemetry-sessions', whose, connectorId, sourceProduct, includeShort, 'page1'],
    queryFn: () => fetchSessions({
      whose,
      offset: 0,
      includeShort,
      connectorId: connectorId || undefined,
      sourceProduct: sourceProduct || undefined,
    }),
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
    // While a new filter's first page loads, the previous rows stay on screen
    // (marked busy) rather than the controls unmounting under the reader.
    placeholderData: keepPreviousData,
  });
  const countsQuery = useQuery({
    queryKey: ['telemetry-sessions-counts', whose, connectorId, sourceProduct, includeShort],
    queryFn: () => fetchSessionsCounts({
      whose,
      includeShort,
      connectorId: connectorId || undefined,
      sourceProduct: sourceProduct || undefined,
    }),
    enabled: page1Query.data !== undefined && page1Query.data.total === null,
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
  });
  // Pages 2+ (cursor preferred, offset fallback) load on demand via "Load more" and are never re-polled in the background.
  const extraPagesQuery = useInfiniteQuery({
    queryKey: ['telemetry-sessions', whose, connectorId, sourceProduct, includeShort, 'extra', extraStartParam],
    queryFn: ({ pageParam }) => fetchSessions({
      ...('cursor' in pageParam ? { cursor: pageParam.cursor } : { offset: pageParam.offset }),
      whose,
      includeShort,
      connectorId: connectorId || undefined,
      sourceProduct: sourceProduct || undefined,
    }),
    enabled: extraStartParam !== null,
    initialPageParam: extraStartParam ?? ({ offset: 0 } as ExtraPageParam),
    getNextPageParam: (lastPage): ExtraPageParam | undefined => {
      if (lastPage.nextCursor) return { cursor: lastPage.nextCursor };
      if (lastPage.nextOffset != null) return { offset: lastPage.nextOffset };
      return undefined;
    },
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });

  const loading = presenceQuery.isPending || page1Query.isPending;
  const error = (presenceQuery.error ?? page1Query.error ?? extraPagesQuery.error ?? countsQuery.error) as Error | undefined;
  const sources = presenceQuery.data?.sources ?? [];
  for (const source of sources) knownNames.current.set(source.connectorId, reporterName(source));
  const extraPages = extraStartParam !== null ? (extraPagesQuery.data?.pages ?? []) : [];
  const pages = page1Query.data ? [page1Query.data, ...extraPages] : [];
  // Every count describes the WHOLE filtered list, from page 1 or the split counts endpoint.
  const firstPage = pages[0];
  const hiddenCount = firstPage?.hiddenCount ?? countsQuery.data?.hiddenCount ?? 0;
  const shortCount = firstPage?.shortCount ?? countsQuery.data?.shortCount ?? 0;
  const total = firstPage?.total ?? countsQuery.data?.total ?? sessionsCountFallback(firstPage?.sessions);
  const shortRule = firstPage?.shortSession ?? countsQuery.data?.shortSession ?? null;
  const hasNextPage = extraPages.length > 0
    ? Boolean(extraPagesQuery.hasNextPage)
    : (page1Query.data?.nextCursor != null || page1Query.data?.nextOffset != null);
  const isFetchingNextPage = (extraStartParam !== null && extraPagesQuery.isPending)
    || extraPagesQuery.isFetchingNextPage;
  // One row per triple: a row that moved between two pages while they were
  // re-read is shown once, at its first place.
  const seen = new Set<string>();
  const sessions = pages.flatMap((page) => page.sessions).filter((session) => {
    const identity = sessionIdentity(session);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
  const trimmedSearch = searchQuery.trim().toLowerCase();
  const activeFilterCount = (connectorId !== '' ? 1 : 0) + (sourceProduct !== '' ? 1 : 0) + (trimmedSearch !== '' ? 1 : 0);
  const filtered = activeFilterCount > 0;
  const showToggle = shortCount > 0 || includeShort;
  // Card 89796bca: the board says whether this reader can widen (only root),
  // and which set it answered. A whose=all link opened by anyone else answers
  // mine, renders no switch, and the status line says so.
  const canWiden = page1Query.data?.canWiden === true || presenceQuery.data?.canWiden === true;
  const answeredWhose: TelemetryWhose = page1Query.data?.whose ?? 'mine';
  const clearAllFilters = () => {
    setConnectorId('');
    setSourceProduct('');
    setSelectedConnectorId(null);
    setSearchQuery('');
    setExtraStartParam(null);
  };
  const chooseWhose = (next: TelemetryWhose) => {
    setParams((current) => {
      const updated = new URLSearchParams(current);
      if (next === 'all') updated.set(SESSIONS_WHOSE_PARAM, 'all');
      else updated.delete(SESSIONS_WHOSE_PARAM);
      return updated;
    });
    // The reporter set changes with the switch (presence follows it), so the
    // Reporter and Product choices and the extra pages start over. The
    // short-sessions toggle is the reader's and is kept.
    clearAllFilters();
  };
  // A root reader with nothing of their own still gets the switch.
  const showSessions = total > 0 || shortCount > 0 || filtered || includeShort || canWiden;
  const hasData = sources.length > 0 || showSessions;
  const choices = filterChoices(sources, connectorId, sourceProduct, knownNames.current);
  const allTiles = collapsePresenceByConnector(sources);
  const channelCounts = new Map<string, number>();
  for (const tile of allTiles) {
    for (const ch of tile.channels) {
      channelCounts.set(ch.sourceProduct, (channelCounts.get(ch.sourceProduct) ?? 0) + 1);
    }
  }
  const visibleTiles = allTiles.filter((tile) => (
    (!sourceProduct || tile.channels.some((ch) => ch.sourceProduct === sourceProduct))
    && (!trimmedSearch || tileMatchesSearch(tile, trimmedSearch))
  ));
  const sortedTiles = sortConnectorTiles(visibleTiles, sortBy);
  const sourceGroups = groupConnectorTiles(sortedTiles, groupBy);
  const visibleSessions = trimmedSearch
    ? sessions.filter((session) => sessionMatchesSearch(session, trimmedSearch))
    : sessions;
  const selectedTile = selectedConnectorId
    ? allTiles.find((tile) => tile.connectorId === selectedConnectorId) ?? null
    : null;
  const legendProducts = [
    ...sources.map((src) => src.sourceProduct),
    ...sessions.map((sess) => sess.sourceProduct),
  ];

  const toggleConnectorTile = (tile: TelemetryConnectorTile) => {
    if (selectedConnectorId === tile.connectorId) {
      setSelectedConnectorId(null);
      setConnectorId('');
      setSourceProduct('');
      setExtraStartParam(null);
      return;
    }
    setSelectedConnectorId(tile.connectorId);
    setConnectorId(tile.connectorId);
    if (tile.channels.length === 1) {
      setSourceProduct(tile.channels[0].sourceProduct);
    } else if (!sourceProduct || !tile.channels.some((ch) => ch.sourceProduct === sourceProduct)) {
      setSourceProduct('');
    }
    setExtraStartParam(null);
  };

  const syncSelectedFromSelects = (nextConnectorId: string, nextProduct: string) => {
    if (!nextConnectorId) {
      setSelectedConnectorId(null);
      return;
    }
    const match = allTiles.find((tile) => tile.connectorId === nextConnectorId);
    if (!match) {
      setSelectedConnectorId(null);
      return;
    }
    if (!nextProduct || match.channels.some((ch) => ch.sourceProduct === nextProduct)) {
      setSelectedConnectorId(match.connectorId);
    } else {
      setSelectedConnectorId(null);
    }
  };
  const days = `${formatCount(SESSIONS_WINDOW_DAYS)} days`;
  const shortLabel = `Show ${formatCount(shortCount)} short ${shortCount === 1 ? 'session' : 'sessions'}`;

  const status = (answeredWhose === 'all' ? 'Every Account\'s agents: ' : 'Your agents: ')
    + `${formatCount(allTiles.length)} reporting source(s)`
    + (sources.length !== allTiles.length ? ` (${formatCount(sources.length)} channels)` : '')
    + `; showing ${formatCount(sessions.length)} of `
    + `${formatCount(total)} session(s) in the last ${days}`
    + (hiddenCount > 0 ? `; ${formatCount(hiddenCount)} short session(s) hidden.` : '.');

  return (
    <div className={embedded ? 'notifications-page-panel' : 'sessions-page'}>
      {hasLinked && (validLinked?<LinkedSession {...linked}/>:<p role="alert">A native session link requires its full Connector, product and session identity.</p>)}
      {embedded ? (
        <div className="notifications-page-toolbar">
          <h2>Agent sessions</h2>
        </div>
      ) : (
        <div className="sessions-header">
          <h1>
            <Radio size={24} aria-hidden="true" /> Agent sessions
          </h1>
        </div>
      )}

      {/* Polling replaces this region in place. `aria-live="polite"` is on the
          status line only, so a refresh announces a change of state rather
          than re-reading the whole table on every poll. */}
      <p className="telemetry-status" aria-live="polite">
        {loading ? 'Loading reported sessions…'
          : error ? 'Sessions could not be read.'
            : hasData ? status
              : 'No reported sessions.'}
      </p>
      <p className="telemetry-note telemetry-stats-link">
        <Link to="/stats">Usage and graphs in Stats</Link>
      </p>

      {error && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Sessions could not be read.</strong>
            <p>{error.message}</p>
          </div>
        </div>
      )}

      {!loading && !error && hasData && (
        <>
          {(showSessions || sources.length > 0) && (
            <div className="telemetry-controls-header" role="region" aria-label="Session filters and key">
              <div className="telemetry-toolbar-primary">
                {canWiden && (
                  <SegmentedControl
                    ariaLabel="Show"
                    options={WHOSE_OPTIONS}
                    value={whose}
                    onChange={chooseWhose}
                  />
                )}
                <div className="telemetry-search-field">
                  <label className="sr-only" htmlFor="telemetry-search-input">Search sources or sessions</label>
                  <Search size={16} className="telemetry-search-icon" aria-hidden="true" />
                  <input
                    id="telemetry-search-input"
                    type="search"
                    className="telemetry-search-input"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder="Search sources or sessions…"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="telemetry-search-clear"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear search"
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="telemetry-toolbar-select">
                  <label className="sr-only" htmlFor="telemetry-filter-reporter">Reporter</label>
                  <select
                    id="telemetry-filter-reporter"
                    className="form-select"
                    value={connectorId}
                    onChange={(event) => {
                      const nextId = event.target.value;
                      setConnectorId(nextId);
                      syncSelectedFromSelects(nextId, sourceProduct);
                      setExtraStartParam(null);
                    }}
                  >
                    <option value="">All reporters</option>
                    {choices.reporters.map((reporter) => (
                      <option key={reporter.id} value={reporter.id}>{reporter.name}</option>
                    ))}
                  </select>
                </div>
                {sources.length > 0 && (
                  <>
                    <div className="telemetry-toolbar-select">
                      <label className="sr-only" htmlFor="telemetry-sort-sources">Sort sources</label>
                      <select
                        id="telemetry-sort-sources"
                        className="form-select"
                        value={sortBy}
                        onChange={(event) => setSortBy(event.target.value as SourceSortBy)}
                      >
                        <option value="activity">Sort: Activity</option>
                        <option value="connector">Sort: Connector type</option>
                        <option value="device">Sort: Device</option>
                        <option value="name">Sort: Name</option>
                      </select>
                    </div>
                    <div className="telemetry-toolbar-select">
                      <label className="sr-only" htmlFor="telemetry-group-sources">Group sources</label>
                      <select
                        id="telemetry-group-sources"
                        className="form-select"
                        value={groupBy}
                        onChange={(event) => setGroupBy(event.target.value as SourceGroupBy)}
                      >
                        <option value="none">Group: None</option>
                        <option value="connector">Group: Connector type</option>
                        <option value="device">Group: Device</option>
                      </select>
                    </div>
                  </>
                )}
                {showToggle && (
                  <Button
                    variant="secondary"
                    size="compact"
                    ariaPressed={includeShort}
                    ariaDescribedBy={shortRule ? 'telemetry-short-definition' : undefined}
                    onClick={() => {
                      setIncludeShort((was) => !was);
                      setExtraStartParam(null);
                    }}
                  >
                    {shortLabel}
                  </Button>
                )}
                {(sources.length > 0 || sessions.length > 0) && (
                  <button
                    ref={keyButtonRef}
                    type="button"
                    className={`telemetry-key-toggle${keyOpen ? ' telemetry-key-toggle--active' : ''}`}
                    aria-expanded={keyOpen}
                    aria-controls="telemetry-key-popover"
                    onClick={() => setKeyOpen((was) => !was)}
                  >
                    <HelpCircle size={16} aria-hidden="true" />
                    <span>Key</span>
                  </button>
                )}
              </div>
              {(choices.products.length > 0 || activeFilterCount > 0) && (
                <div className="telemetry-toolbar-channels">
                  {choices.products.length > 0 && (
                    <div className="telemetry-channel-filters" role="group" aria-label="Reporting channel filters">
                      <span className="telemetry-channel-filters-label">Channels</span>
                      <div className="telemetry-channel-chip-row">
                        <button
                          type="button"
                          className={`telemetry-channel-filter-chip${sourceProduct === '' ? ' telemetry-channel-filter-chip--active' : ''}`}
                          aria-pressed={sourceProduct === ''}
                          onClick={() => {
                            setSourceProduct('');
                            syncSelectedFromSelects(connectorId, '');
                            setExtraStartParam(null);
                          }}
                        >
                          <span>All channels</span>
                          {allTiles.length > 0 && (
                            <span className="telemetry-channel-chip-count">({formatCount(allTiles.length)})</span>
                          )}
                        </button>
                        {choices.products.map((product) => {
                          const active = sourceProduct === product;
                          const tileCount = channelCounts.get(product) ?? 0;
                          return (
                            <button
                              key={product}
                              type="button"
                              className={`telemetry-channel-filter-chip${active ? ' telemetry-channel-filter-chip--active' : ''}`}
                              aria-pressed={active}
                              onClick={() => {
                                const nextProduct = active ? '' : product;
                                setSourceProduct(nextProduct);
                                syncSelectedFromSelects(connectorId, nextProduct);
                                setExtraStartParam(null);
                              }}
                            >
                              <ConnectorIcon product={product} size={16} decorative />
                              <span>{channelChipLabel(product)}</span>
                              {tileCount > 0 && (
                                <span className="telemetry-channel-chip-count">({formatCount(tileCount)})</span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {activeFilterCount > 0 && (
                    <div className="telemetry-toolbar-actions">
                      <span className="telemetry-active-filter-pill">
                        {formatCount(activeFilterCount)} {activeFilterCount === 1 ? 'filter' : 'filters'} active
                      </span>
                      <button
                        type="button"
                        className="telemetry-clear-filters-btn"
                        onClick={clearAllFilters}
                      >
                        Clear all
                      </button>
                    </div>
                  )}
                </div>
              )}
              {showToggle && shortRule && (
                <p id="telemetry-short-definition" className={includeShort ? 'telemetry-note' : 'sr-only'}>
                  Short means {describeShortSession(shortRule)} — typically a connector that opened a
                  session and did nothing else. Short sessions are hidden unless shown here; Stats
                  still count them.
                </p>
              )}
              {(sources.length > 0 || sessions.length > 0) && keyOpen && (
                <div
                  ref={keyPopoverRef}
                  id="telemetry-key-popover"
                  role="region"
                  aria-label="Session key"
                  className="telemetry-key-popover"
                >
                  <SessionGlyphLegend products={legendProducts} />
                </div>
              )}
            </div>
          )}

          {allTiles.length > 0 && (
            <section className="telemetry-section" aria-labelledby="telemetry-presence-heading">
              <h2 id="telemetry-presence-heading">Reporting sources</h2>
              <p className="telemetry-note telemetry-source-grouping-note">
                One tile per Connector (reporting channels combined inside each tile).{' '}
                {describeSourceGrouping(groupBy, sortBy)}
                {trimmedSearch ? ` Matching “${searchQuery.trim()}” · ${formatCount(sortedTiles.length)} shown.` : ''}
              </p>
              {visibleTiles.length > 0 ? (
                <div className="telemetry-source-groups">
                  {sourceGroups.map((group) => (
                    <div key={group.key}>
                      {groupBy !== 'none' && (
                        <h3 className="telemetry-source-group-title">
                          <span>{group.label}</span>
                          <span className="telemetry-source-group-count">({group.items.length})</span>
                        </h3>
                      )}
                      <ul className="telemetry-source-list">
                        {group.items.map((tile) => (
                          <PresenceChip
                            key={tile.connectorId}
                            tile={tile}
                            selected={selectedConnectorId === tile.connectorId}
                            activeProduct={sourceProduct}
                            onSelect={toggleConnectorTile}
                          />
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="telemetry-inline-status">
                  {trimmedSearch ? 'No Connectors match the active filters.' : 'No Connectors match the selected reporting channel filter.'}
                </p>
              )}
              {selectedTile && (
                <ReportingSourceDetails
                  tile={selectedTile}
                  activeProduct={sourceProduct}
                  onSelectChannel={(nextProduct) => {
                    setSourceProduct(nextProduct);
                    setExtraStartParam(null);
                  }}
                  onClear={() => {
                    setSelectedConnectorId(null);
                    setConnectorId('');
                    setSourceProduct('');
                    setExtraStartParam(null);
                  }}
                />
              )}
            </section>
          )}

          {showSessions && (
            <section
              className="telemetry-section"
              aria-labelledby="telemetry-sessions-heading"
              aria-busy={page1Query.isPlaceholderData}
            >
              <h2 id="telemetry-sessions-heading">Sessions</h2>

              {visibleSessions.length > 0 ? (
                <>
                <ScrollTable caption="Reported agent sessions" stickyColumns={2} bounded>
                  <table className="telemetry-table telemetry-table--sessions">
                    <caption className="sr-only">
                      Reported agent sessions, most recently active first
                    </caption>
                    <thead>
                      <tr>
                        {SESSION_COLUMNS.map(({ label, numeric }) => (
                          <th key={label} scope="col" className={numeric ? 'telemetry-numeric' : undefined}>{label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {visibleSessions.map((session) => (
                        <SessionRow key={sessionIdentity(session)} session={session} />
                      ))}
                    </tbody>
                  </table>
                </ScrollTable>
                </>
              ) : null}
              {visibleSessions.some((session) => session.sourceProduct === MCP_ACTION_LOG_PRODUCT) && (
                <p className="telemetry-note">{MCP_PRESENCE_NOTE}</p>
              )}
              {visibleSessions.length === 0 && (
                <p className="telemetry-inline-status">
                  {sessions.length > 0 && trimmedSearch
                    ? `No loaded sessions match “${searchQuery.trim()}”.`
                    : hiddenCount > 0
                      ? `Every session ${connectorId || sourceProduct ? 'that matches this reporter and product ' : ''}in the last ${days} is short. `
                        + `Use “${shortLabel}” to list ${hiddenCount === 1 ? 'it' : 'them'}.`
                      : connectorId || sourceProduct
                        ? `No sessions match this reporter and product in the last ${days}.`
                        : `No sessions in the last ${days}.`}
                </p>
              )}

              {hasNextPage && (
                <div className="telemetry-load-more">
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={isFetchingNextPage}
                    onClick={() => {
                      if (extraStartParam === null) {
                        const nextCursor = page1Query.data?.nextCursor;
                        const nextOffset = page1Query.data?.nextOffset;
                        if (nextCursor) setExtraStartParam({ cursor: nextCursor });
                        else if (typeof nextOffset === 'number' && nextOffset > 0) setExtraStartParam({ offset: nextOffset });
                      } else {
                        void extraPagesQuery.fetchNextPage();
                      }
                    }}
                  >
                    {isFetchingNextPage
                      ? 'Loading more…'
                      : `Load more sessions (${formatCount(Math.max(total - sessions.length, 0))} more)`}
                  </Button>
                </div>
              )}
              <p className="telemetry-note">
                Metadata only. Tier&nbsp;0 stores no prompts, responses, or tool
                payloads, so there is nothing on this page to open into a
                transcript.
              </p>
            </section>
          )}
        </>
      )}

      {!loading && !error && !hasData && EMPTY_STATE}
    </div>
  );
};
