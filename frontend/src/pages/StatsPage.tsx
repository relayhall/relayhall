/**
 * StatsPage — always-on core surface (F11), now with the TW1c rollups.
 *
 * Stats are computed from reporter-fed session activity. The board never
 * scrapes transcripts or harness files to derive analytics, so until reporter
 * outposts are connected there is nothing to aggregate and this page renders
 * its documented empty state — the zero-config default, not an error.
 *
 * WHAT IS NEW (card `50e74c1d`): usage/token rollups, the model mix, cost with
 * its BASIS shown, and the adapter coverage view (design §10.3) — the fourth
 * quarter of MVP acceptance criterion 4, which asks a Tier-0-only deployment
 * to render exactly these with zero content stored.
 *
 * THE BASIS IS NEVER HIDDEN. §4.7 and §9.3: an ingested envelope can only ever
 * claim `provider` or `estimated`, `reconciled` is reachable only through a
 * reconciliation receipt, and a cost total that did not say which it was would
 * be presenting an estimate as an invoice. So every cost row carries its basis
 * as visible text, not as a tooltip or a colour.
 *
 * SHORT SESSIONS ARE COUNTED, AND SAID TO BE (card `0ac41d40`). The Sessions
 * page hides short sessions by default; these totals do NOT. Stats count every
 * session and event received in the window, and the Sessions and Events
 * figures say how many of them are short, with the rule in words from the
 * server's own values — so the same activity is never counted on one page and
 * silently missing from the other.
 */
import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, BarChart3 } from 'lucide-react';
import { CoreSurfacePlaceholder } from '../components/CoreSurfacePlaceholder';
import { formatDateTime } from '../utils/dateFormat';
import {
  PRESENCE_LABELS,
  SESSION_STATE_HINTS,
  TELEMETRY_POLL_MS,
  adapterHealthTone,
  describeAdapterHealth,
  describeShortSession,
  fetchPresence,
  fetchStats,
  formatAmount,
  formatCount,
  reporterName,
  statedEffort,
  useDocumentVisible,
} from '../utils/telemetryProjection';
import '../styles/telemetry-projection.css';
import './StatsPage.css';

const Instant: React.FC<{ value: string }> = ({ value }) => (
  <time dateTime={value}>{formatDateTime(value)}</time>
);

const Stat: React.FC<{ label: string; value: string; note?: string | null }> = ({ label, value, note }) => (
  <div className="telemetry-stat">
    <dt>{label}</dt>
    <dd>{value}</dd>
    {note && <dd className="telemetry-stat-note">{note}</dd>}
  </div>
);

const EMPTY_STATE = (
  <CoreSurfacePlaceholder
    icon={<BarChart3 size={56} aria-hidden="true" />}
    heading="No activity data to chart"
    description={
      <>
        Stats aggregate the session activity that reporters send to the
        board. Nothing is scraped from transcripts or harness state, so
        with no reporters connected there is no data to chart yet.
      </>
    }
    sections={[
      {
        title: 'Where stats come from',
        items: [
          <>
            <strong>Outposts</strong> — reporters that run alongside your
            agent runtime — self-report session events; stats are computed
            from those reports.
          </>,
          <>
            The same reporters feed both this page and the Sessions page —
            one setup covers both surfaces.
          </>,
          <>
            A connector that declares a telemetry tier and works through this
            board&apos;s MCP server is counted from the tool calls the board
            received, as an <code>mcp</code> source with no model or token
            figures.
          </>,
        ],
      },
      {
        title: 'How to set it up',
        ordered: true,
        items: [
          <>
            Install a reporter outpost next to your agent runtime.
          </>,
          <>
            Give it a board credential scoped for reporting and point it at
            this board&apos;s API.
          </>,
          <>
            Charts populate as reported activity accumulates — no
            board-side configuration needed.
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

export const StatsPage: React.FC = () => {
  const documentVisible = useDocumentVisible();
  const pollInterval = documentVisible ? TELEMETRY_POLL_MS : false;
  const statsQuery = useQuery({
    queryKey: ['telemetry-stats'],
    queryFn: () => fetchStats(),
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
  });

  const stats = statsQuery.data;
  const error = statsQuery.error as Error | undefined;
  const hasData = Boolean(stats && stats.totals.events > 0);
  // The short share, stated even when it is zero, whenever the board reports
  // it: the figure above it INCLUDES short sessions, and a label shown only
  // sometimes would leave the reader guessing which case they are in.
  const shortSessions = stats?.totals.shortSessions;
  const shortEvents = stats?.totals.shortSessionEvents;
  const sessionsNote = typeof shortSessions === 'number'
    ? `Includes ${formatCount(shortSessions)} short session${shortSessions === 1 ? '' : 's'}`
      + (stats?.shortSession ? ` (${describeShortSession(stats.shortSession)})` : '')
      + ', which the Sessions page hides by default.'
    : null;
  const eventsNote = typeof shortEvents === 'number'
    ? `Includes ${formatCount(shortEvents)} event${shortEvents === 1 ? '' : 's'} from short sessions.`
    : null;
  // Slice S-D3 (owner rulings E888 Q3 = A, E919 Q-D = A): the one derived figure,
  // keyed on translation and provider, with any unknown-convention part named.
  const unknownConvention = stats?.totals.allTokensUnknownConvention;
  const allTokensNote = 'Each token counted once: GenAI and OpenInference input and output; '
    + 'other Anthropic rows (Claude Code, connector ring) input, cache read, cache write and output; '
    + 'OpenAI input and output.'
    + (typeof unknownConvention === 'number' && unknownConvention > 0
      ? ` ${formatCount(unknownConvention)} from other sources counted as input and output, convention unknown.`
      : '');
  // Only values on the closed list are shown; "not stated" is a share, never a guess.
  const effortMix = (stats?.effortMix ?? []).filter((row) => row.effort === null || statedEffort(row.effort) !== null);
  // Telemetry design v3 section 4.3 (plane 4): the adapter health of each
  // covered Connector, from the same presence read the Sessions page makes
  // (one cache entry). A failed or pending read leaves the column blank-dashed;
  // it never blocks the figures.
  const presenceQuery = useQuery({
    queryKey: ['telemetry-presence'],
    queryFn: fetchPresence,
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
  });
  const healthByConnector = new Map((presenceQuery.data?.sources ?? [])
    .map((source) => [source.connectorId, source.adapterHealth ?? []] as const));
  // All tokens per provider, summed from the model mix the server already sent.
  const providerTokens = new Map<string, number>();
  for (const row of stats?.modelMix ?? []) {
    if (typeof row.allTokens !== 'number') continue;
    const provider = row.provider ?? 'Not stated';
    providerTokens.set(provider, (providerTokens.get(provider) ?? 0) + row.allTokens);
  }
  const providerRows = [...providerTokens.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  return (
    <div className="stats-page">
      <div className="stats-header stats-page-stats-header">
        <h1>
          <BarChart3 size={24} aria-hidden="true" /> Stats &amp; Analytics
        </h1>
      </div>

      <p className="telemetry-note">
        Quotas, budgets and per-account usage are on <Link to="/usage-limits">Usage limits</Link>.
      </p>

      <p className="telemetry-status" aria-live="polite">
        {statsQuery.isPending ? 'Loading reported activity…'
          : error ? 'Stats could not be read.'
            : hasData
              ? `${formatCount(stats!.totals.events)} event(s) from ${formatCount(stats!.totals.sources)} source(s) since `
              : 'No reported activity.'}
        {!statsQuery.isPending && !error && hasData && <Instant value={stats!.windowStart} />}
      </p>

      {error && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Stats could not be read.</strong>
            <p>{error.message}</p>
          </div>
        </div>
      )}

      {!statsQuery.isPending && !error && hasData && stats && (
        <>
          <section className="telemetry-section" aria-labelledby="telemetry-usage-heading">
            <h2 id="telemetry-usage-heading">Usage</h2>
            <dl className="telemetry-stat-grid">
              <Stat label="Events" value={formatCount(stats.totals.events)} note={eventsNote} />
              <Stat label="Sessions" value={formatCount(stats.totals.sessions)} note={sessionsNote} />
              <Stat label="Sources" value={formatCount(stats.totals.sources)} />
              <Stat label="Requests" value={formatCount(stats.totals.requests)} />
              <Stat label="Input tokens" value={formatCount(stats.totals.inputTokens)} />
              <Stat label="Output tokens" value={formatCount(stats.totals.outputTokens)} />
              {typeof stats.totals.allTokens === 'number' && (
                <Stat label="All tokens" value={formatCount(stats.totals.allTokens)} note={allTokensNote} />
              )}
              <Stat label="Cached read tokens" value={formatCount(stats.totals.cachedReadTokens)} />
              <Stat label="Reasoning tokens" value={formatCount(stats.totals.reasoningTokens)} />
              <Stat label="Tool tokens" value={formatCount(stats.totals.toolTokens)} />
              <Stat label="Errors" value={formatCount(stats.totals.errors)} />
            </dl>
          </section>

          {providerRows.length > 0 && (
            <section className="telemetry-section" aria-labelledby="telemetry-provider-heading">
              <h2 id="telemetry-provider-heading">All tokens by provider</h2>
              <dl className="telemetry-stat-grid">
                {providerRows.map(([provider, tokens]) => (
                  <Stat key={provider} label={provider} value={formatCount(tokens)} />
                ))}
              </dl>
            </section>
          )}

          <section className="telemetry-section" aria-labelledby="telemetry-model-heading">
            <h2 id="telemetry-model-heading">Model mix</h2>
            {stats.modelMix.length === 0 ? (
              <p className="telemetry-inline-status">No reported model calls in this window.</p>
            ) : (
              <div className="telemetry-table-scroll">
                <table className="telemetry-table">
                  <caption className="sr-only">Reported model usage, busiest first</caption>
                  <thead>
                    <tr>
                      <th scope="col">Provider</th>
                      <th scope="col">Model</th>
                      <th scope="col" className="telemetry-numeric">Events</th>
                      <th scope="col" className="telemetry-numeric">Input</th>
                      <th scope="col" className="telemetry-numeric">Output</th>
                      <th scope="col" className="telemetry-numeric">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.modelMix.map((row) => (
                      <tr key={`${row.provider ?? '?'}:${row.model ?? '?'}`}>
                        <td>{row.provider ?? '—'}</td>
                        <td>{row.model ?? '—'}</td>
                        <td className="telemetry-numeric">{formatCount(row.events)}</td>
                        <td className="telemetry-numeric">{formatCount(row.inputTokens)}</td>
                        <td className="telemetry-numeric">{formatCount(row.outputTokens)}</td>
                        <td className="telemetry-numeric">{formatCount(row.totalTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {stats.modelMixByHarness !== undefined && (
            <section className="telemetry-section" aria-labelledby="telemetry-model-harness-heading">
              <h2 id="telemetry-model-harness-heading">Model mix by harness</h2>
              {stats.modelMixByHarness.length === 0 ? (
                <p className="telemetry-inline-status">No reported model calls by harness in this window.</p>
              ) : (
                <div className="telemetry-table-scroll">
                  <table className="telemetry-table">
                    <caption className="sr-only">Reported model usage by harness, busiest first</caption>
                    <thead>
                      <tr>
                        <th scope="col">Harness</th>
                        <th scope="col">Provider</th>
                        <th scope="col">Model</th>
                        <th scope="col" className="telemetry-numeric">Events</th>
                        <th scope="col" className="telemetry-numeric">Input</th>
                        <th scope="col" className="telemetry-numeric">Output</th>
                        <th scope="col" className="telemetry-numeric">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.modelMixByHarness.map((row) => (
                        <tr key={`${row.sourceProduct}:${row.provider ?? '?'}:${row.model ?? '?'}`}>
                          <td>{row.sourceProduct}</td>
                          <td>{row.provider ?? '—'}</td>
                          <td>{row.model ?? '—'}</td>
                          <td className="telemetry-numeric">{formatCount(row.events)}</td>
                          <td className="telemetry-numeric">{formatCount(row.inputTokens)}</td>
                          <td className="telemetry-numeric">{formatCount(row.outputTokens)}</td>
                          <td className="telemetry-numeric">{formatCount(row.totalTokens)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {stats.effortMix !== undefined && (
            <section className="telemetry-section" aria-labelledby="telemetry-effort-heading">
              <h2 id="telemetry-effort-heading">Reasoning effort</h2>
              <div className="telemetry-table-scroll">
                <table className="telemetry-table">
                  <caption className="sr-only">Sessions by the reasoning effort their reporter stated</caption>
                  <thead>
                    <tr>
                      <th scope="col">Effort</th>
                      <th scope="col" className="telemetry-numeric">Sessions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {effortMix.map((row) => (
                      <tr key={row.effort ?? 'not-stated'}>
                        <td>{row.effort === null ? 'Not stated' : statedEffort(row.effort)}</td>
                        <td className="telemetry-numeric">{formatCount(row.sessions)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="telemetry-note">
                An effort is shown only where the reporter stated it. A session
                that stated two efforts counts under each; <strong>Not stated</strong>{' '}
                counts the sessions that stated none.
              </p>
            </section>
          )}

          <section className="telemetry-section" aria-labelledby="telemetry-cost-heading">
            <h2 id="telemetry-cost-heading">Cost</h2>
            {stats.cost.length === 0 ? (
              <p className="telemetry-inline-status">No reported cost in this window.</p>
            ) : (
              <>
                <div className="telemetry-table-scroll">
                  <table className="telemetry-table">
                    <caption className="sr-only">Reported cost by basis and currency</caption>
                    <thead>
                      <tr>
                        <th scope="col">Basis</th>
                        <th scope="col">Currency</th>
                        <th scope="col" className="telemetry-numeric">Amount</th>
                        <th scope="col" className="telemetry-numeric">Events</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.cost.map((row) => (
                        <tr key={`${row.basis}:${row.currency ?? '?'}`}>
                          <td>{row.basis}</td>
                          <td>{row.currency ?? '—'}</td>
                          <td className="telemetry-numeric telemetry-mono">{formatAmount(row.amount)}</td>
                          <td className="telemetry-numeric">{formatCount(row.events)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="telemetry-note">
                  <strong>estimated</strong> is what a reporter computed;{' '}
                  <strong>provider</strong> is what a provider stated. Neither is
                  reconciled — reconciliation against provider accounting arrives
                  with the accounting connectors, and only a reconciliation
                  receipt can move a figure to that basis.
                </p>
              </>
            )}
          </section>

          <section className="telemetry-section" aria-labelledby="telemetry-coverage-heading">
            <h2 id="telemetry-coverage-heading">Adapter coverage</h2>
            <div className="telemetry-table-scroll">
              <table className="telemetry-table">
                <caption className="sr-only">
                  Reporting sources with their declared coverage labels
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col">Reporter</th>
                    <th scope="col">Adapter</th>
                    <th scope="col">Mechanism</th>
                    <th scope="col">Support</th>
                    <th scope="col">Tier</th>
                    <th scope="col">State</th>
                    <th scope="col">Health</th>
                    <th scope="col">Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.coverage.map((source) => (
                    <tr key={`${source.connectorId}:${source.sourceProduct}`}>
                      <td>{source.sourceProduct}</td>
                      <td>{reporterName(source)}</td>
                      <td>
                        {source.adapter ?? '—'}
                        {source.adapterVersion ? ` ${source.adapterVersion}` : ''}
                      </td>
                      <td>{source.mechanism ?? 'unstated'}</td>
                      <td>{source.supportLevel ?? 'unstated'}</td>
                      <td>{source.policyTier === null ? '—' : `Tier ${source.policyTier}`}</td>
                      <td>
                        <span
                          className={`telemetry-chip telemetry-chip--${source.state}`}
                          aria-label={`${PRESENCE_LABELS[source.state]} — ${SESSION_STATE_HINTS[source.state]}`}
                        >
                          {PRESENCE_LABELS[source.state]}
                        </span>
                      </td>
                      <td>
                        {(healthByConnector.get(source.connectorId) ?? []).length === 0 ? '—' : (
                          <ul className="telemetry-health-list">
                            {(healthByConnector.get(source.connectorId) ?? []).map((health) => (
                              <li key={health.source}>
                                <span className={`telemetry-chip telemetry-chip--${adapterHealthTone(health.status)}`}>
                                  {describeAdapterHealth(health)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td><Instant value={source.lastSeenAt} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="telemetry-note">
              Coverage is what each source DECLARED about itself, shown as
              declared. <strong>unstated</strong> means the reporter sent no such
              label — it is never filled in with a guess, because a coverage
              claim nobody made is the one thing this view must not invent.
            </p>
          </section>
        </>
      )}

      {!statsQuery.isPending && !error && !hasData && EMPTY_STATE}
    </div>
  );
};
