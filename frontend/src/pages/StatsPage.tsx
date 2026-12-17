/**
 * StatsPage — always-on core surface (F11), upgraded with Next-Gen tabbed bento,
 * monotone spline/area series, synchronized trends crosshair, and breakdowns.
 *
 * Stats are computed from reporter-fed session activity. The board never
 * scrapes transcripts or harness files to derive analytics, so until reporter
 * outposts are connected there is nothing to aggregate and this page renders
 * its documented empty state — the zero-config default, not an error.
 *
 * THE BASIS IS NEVER HIDDEN. §4.7 and §9.3: every cost row carries its basis
 * as visible text, not as a tooltip or a colour.
 *
 * SHORT SESSIONS ARE COUNTED, AND SAID TO BE (card `0ac41d40`).
 */
import React, { useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, BarChart3 } from 'lucide-react';
import { CoreSurfacePlaceholder } from '../components/CoreSurfacePlaceholder';
import { formatDateTime } from '../utils/dateFormat';
import {
  PRESENCE_LABELS,
  SESSION_STATE_HINTS,
  TELEMETRY_POLL_MS,
  TELEMETRY_SERIES_BY,
  TELEMETRY_SERIES_BY_ESTATE,
  TELEMETRY_SERIES_RANGES,
  TelemetryApiError,
  adapterHealthTone,
  describeAdapterHealth,
  describeShortSession,
  fetchPresence,
  fetchStats,
  fetchStatsSeries,
  fetchStatsSubjects,
  fetchWorkStats,
  formatAmount,
  formatCount,
  formatWorkPartialHistoryNotice,
  parseCompareSubjectsParam,
  parseSeriesByParam,
  parseSeriesRangeParam,
  parseUuidListParams,
  parseWorkByParam,
  reporterName,
  seriesStaleTimeMs,
  statedEffort,
  statsWindowDaysForRange,
  useDocumentVisible,
  type TelemetrySeriesBy,
  type TelemetrySeriesRange,
  type WorkStatsBy,
} from '../utils/telemetryProjection';
import '../styles/telemetry-projection.css';
import './StatsPage.css';
import { KpiGrid } from '../components/ui/KpiGrid';
import { ScrollTable } from '../components/ui/ScrollTable';
import { StatsSeriesPanels } from '../components/charts/StatsSeriesPanels';
import { StatsSubjectBar } from '../components/charts/StatsSubjectBar';
import { StatsWorkTab } from '../components/charts/StatsWorkTab';
import { StatsCompareTab } from '../components/charts/StatsCompareTab';
import { StatsUsageCostTab } from '../components/charts/StatsUsageCostTab';
import { StatsPricingTab } from '../components/charts/StatsPricingTab';
import { ComparisonBar } from '../components/charts/ComparisonBar';
import type { SplineChartMode } from '../components/charts/SplineAreaChart';

export type StatsTab = 'overview' | 'trends' | 'work' | 'usage-cost' | 'breakdowns' | 'pricing' | 'compare';

const STATS_TABS_OWN: ReadonlyArray<{ id: StatsTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'trends', label: 'Trends' },
  { id: 'work', label: 'Work' },
  { id: 'usage-cost', label: 'Usage & Cost' },
  { id: 'breakdowns', label: 'Breakdowns & Health' },
  { id: 'pricing', label: 'Pricing' },
];

const STATS_TABS_ESTATE: ReadonlyArray<{ id: StatsTab; label: string }> = [
  ...STATS_TABS_OWN,
  { id: 'compare', label: 'Compare' },
];

function parseTabParam(raw: string | null, isEstate: boolean): StatsTab {
  if (raw === 'trends' || raw === 'work' || raw === 'usage-cost' || raw === 'breakdowns' || raw === 'pricing') {
    return raw;
  }
  if (isEstate && raw === 'compare') return 'compare';
  return 'overview';
}

function parseChartModeParam(raw: string | null): SplineChartMode {
  return raw === 'area' ? 'area' : 'line';
}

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

const StatsLoadingSkeleton: React.FC = () => (
  <div className="stats-skeleton-wrap" role="status" aria-busy="true" aria-label="Loading telemetry stats">
    <div className="stats-skeleton-kpi-strip" aria-hidden="true">
      {Array.from({ length: 4 }, (_, idx) => (
        <div key={idx} className="stats-skeleton-kpi">
          <div className="stats-skeleton-bar stats-skeleton-bar--short" />
          <div className="stats-skeleton-bar stats-skeleton-bar--tall" />
        </div>
      ))}
    </div>
    <div className="stats-bento-grid" aria-hidden="true">
      {Array.from({ length: 4 }, (_, idx) => (
        <div key={idx} className="stats-skeleton-card">
          <div className="stats-skeleton-bar stats-skeleton-bar--medium" />
          <div className="stats-skeleton-chart" />
          <div className="stats-skeleton-bar stats-skeleton-bar--short" />
        </div>
      ))}
    </div>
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
  const [searchParams, setSearchParams] = useSearchParams();
  const documentVisible = useDocumentVisible();
  const subjectsQuery = useQuery({
    queryKey: ['stats-subjects'],
    queryFn: fetchStatsSubjects,
    staleTime: 60_000,
    retry: false,
  });
  const isEstate = subjectsQuery.data?.audience === 'estate';

  const range = parseSeriesRangeParam(searchParams.get('range'));
  const by = parseSeriesByParam(searchParams.get('by'), isEstate);
  const workBy = parseWorkByParam(searchParams.get('workBy'), isEstate);
  const activeTab = parseTabParam(searchParams.get('tab'), isEstate);
  const chartMode = parseChartModeParam(searchParams.get('chart'));
  const selectedAccounts = isEstate ? parseUuidListParams(searchParams, 'account').slice(0, 20) : [];
  const selectedGroups = isEstate ? parseUuidListParams(searchParams, 'group').slice(0, 8) : [];
  const connectorFilter = isEstate ? (searchParams.get('connector') || null) : null;
  const modelFilter = isEstate ? (searchParams.get('model') || null) : null;
  const harnessFilter = isEstate ? (searchParams.get('harness') || null) : null;
  const projectFilter = searchParams.get('project') || null;
  const actionFilter = searchParams.get('action') || null;
  const compareSubjects = isEstate ? parseCompareSubjectsParam(searchParams) : [];

  const statsWindowDays = statsWindowDaysForRange(range);
  const showNinetyDayNote = range === '365d' || range === 'all';
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const visibleTabs = isEstate ? STATS_TABS_ESTATE : STATS_TABS_OWN;
  const compareByOptions = isEstate ? TELEMETRY_SERIES_BY_ESTATE : TELEMETRY_SERIES_BY;

  const sliceFilters = isEstate && (
    selectedAccounts.length > 0
    || selectedGroups.length > 0
    || connectorFilter
    || modelFilter
    || harnessFilter
  )
    ? {
        accounts: selectedAccounts,
        groups: selectedGroups,
        connector: connectorFilter,
        model: modelFilter,
        harness: harnessFilter,
      }
    : undefined;

  const updateFilters = (nextRange: TelemetrySeriesRange, nextBy: TelemetrySeriesBy) => {
    const next = new URLSearchParams(searchParams);
    next.set('range', nextRange);
    next.set('by', nextBy);
    setSearchParams(next, { replace: true });
  };

  const updateTab = (nextTab: StatsTab) => {
    const next = new URLSearchParams(searchParams);
    if (nextTab === 'overview') next.delete('tab');
    else next.set('tab', nextTab);
    setSearchParams(next, { replace: true });
  };

  const updateChartMode = (nextMode: SplineChartMode) => {
    const next = new URLSearchParams(searchParams);
    if (nextMode === 'line') next.delete('chart');
    else next.set('chart', nextMode);
    setSearchParams(next, { replace: true });
  };

  const toggleUuidFilter = (key: 'account' | 'group', id: string) => {
    const next = new URLSearchParams(searchParams);
    const current = parseUuidListParams(next, key);
    const lower = id.toLowerCase();
    const updated = current.includes(lower)
      ? current.filter((item) => item !== lower)
      : [...current, lower];
    next.delete(key);
    if (updated.length > 0) next.set(key, updated.join(','));
    setSearchParams(next, { replace: true });
  };

  const setSingleParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (!value) next.delete(key);
    else next.set(key, value);
    setSearchParams(next, { replace: true });
  };

  const updateWorkBy = (nextBy: WorkStatsBy) => {
    setSingleParam('workBy', nextBy === 'metric' ? null : nextBy);
  };

  const updateCompareSubjects = (nextSubjects: string[]) => {
    const next = new URLSearchParams(searchParams);
    next.delete('compare');
    if (nextSubjects.length > 0) next.set('compare', nextSubjects.join(','));
    setSearchParams(next, { replace: true });
  };

  const clearAllFilters = () => {
    const next = new URLSearchParams(searchParams);
    for (const key of ['account', 'group', 'connector', 'model', 'harness', 'project', 'action']) {
      next.delete(key);
    }
    setSearchParams(next, { replace: true });
  };

  const pollInterval = documentVisible ? TELEMETRY_POLL_MS : false;
  const filterKey = isEstate
    ? `${selectedAccounts.join(',')}|${selectedGroups.join(',')}|${connectorFilter ?? ''}|${modelFilter ?? ''}|${harnessFilter ?? ''}`
    : '';
  const statsQuery = useQuery({
    queryKey: ['telemetry-stats', statsWindowDays, filterKey],
    queryFn: () => fetchStats(statsWindowDays, sliceFilters),
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
  });

  const seriesQuery = useQuery({
    queryKey: ['telemetry', 'stats', 'series', range, by, filterKey],
    queryFn: () => fetchStatsSeries(range, by, sliceFilters),
    staleTime: seriesStaleTimeMs(range),
    refetchInterval: range === '24h' && documentVisible ? 60_000 : false,
    refetchIntervalInBackground: false,
    retry: (failureCount, err) => {
      if (err instanceof TelemetryApiError && err.status === 503) return false;
      return failureCount < 1;
    },
  });

  const workQuery = useQuery({
    queryKey: [
      'stats-work',
      range,
      workBy,
      filterKey,
      projectFilter ?? '',
      actionFilter ?? '',
    ],
    queryFn: () =>
      fetchWorkStats({
        range,
        by: workBy,
        accounts: selectedAccounts,
        groups: selectedGroups,
        connector: connectorFilter,
        project: projectFilter,
        action: actionFilter,
      }),
    staleTime: seriesStaleTimeMs(range),
    refetchInterval: range === '24h' && documentVisible ? 60_000 : false,
    refetchIntervalInBackground: false,
    retry: (failureCount, err) => {
      if (err instanceof TelemetryApiError && err.status !== 503 && err.status !== 403 && err.status !== 404) {
        return failureCount < 1;
      }
      return false;
    },
  });

  const stats = statsQuery.data;
  const rawWork = workQuery.data;
  const workData = rawWork?.totals && typeof rawWork.totals.tasksCreated === 'number' ? rawWork : undefined;
  const error = statsQuery.error as Error | undefined;
  const hasData = Boolean(stats && stats.totals.events > 0);
  const hasWorkData = Boolean(
    workData
    && (
      workData.totals.tasksCreated > 0
      || workData.totals.tasksCompleted > 0
      || workData.totals.reportsCreated > 0
      || workData.totals.comments > 0
      || workData.totals.handovers > 0
      || (workData.totals.mcpActions ?? 0) > 0
      || workData.totals.knowledgeNotes > 0
      || workData.totals.knowledgeDocuments > 0
      || workData.totals.knowledgeSearches > 0
      || workData.totals.openProjects > 0
    ),
  );
  const rawSeries = seriesQuery.data;
  const seriesData = rawSeries && Array.isArray(rawSeries.buckets) ? rawSeries : null;
  const seriesErr = seriesQuery.error;
  const seriesNotReady = seriesErr instanceof TelemetryApiError
    && seriesErr.code === 'TELEMETRY_ROLLUPS_NOT_READY';
  const seriesOtherError = !error && !seriesNotReady && seriesErr instanceof Error
    ? seriesErr
    : null;
  const activeRangeMeta = TELEMETRY_SERIES_RANGES.find((entry) => entry.value === range)!;
  const activeByMeta = compareByOptions.find((entry) => entry.value === by) ?? TELEMETRY_SERIES_BY[0];
  const viewAnnouncement = `Showing ${activeRangeMeta.announce} by ${activeByMeta.announce}`;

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

  const unknownConvention = stats?.totals.allTokensUnknownConvention;
  const allTokensNote = 'Each token counted once: GenAI and OpenInference input and output; '
    + 'other Anthropic rows (Claude Code, connector ring) input, cache read, cache write and output; '
    + 'OpenAI input and output.'
    + (typeof unknownConvention === 'number' && unknownConvention > 0
      ? ` ${formatCount(unknownConvention)} from other sources counted as input and output, convention unknown.`
      : '');

  const effortMix = (stats?.effortMix ?? []).filter((row) => row.effort === null || statedEffort(row.effort) !== null);

  // Card 89796bca, V-164 C1: the Health column belongs to the coverage table,
  // which is read under the reader's full own narrowing (root: every Account).
  // Presence now defaults to "mine", so this read asks for `whose=all` to keep
  // the same set as coverage; for everyone but root, all IS mine.
  const presenceQuery = useQuery({
    queryKey: ['telemetry-presence', 'all'],
    queryFn: () => fetchPresence({ whose: 'all' }),
    refetchInterval: pollInterval,
    refetchIntervalInBackground: false,
  });
  const healthByConnector = new Map((presenceQuery.data?.sources ?? [])
    .map((source) => [source.connectorId, source.adapterHealth ?? []] as const));

  const providerTokens = new Map<string, number>();
  for (const row of stats?.modelMix ?? []) {
    if (typeof row.allTokens !== 'number') continue;
    const provider = row.provider ?? 'Not stated';
    providerTokens.set(provider, (providerTokens.get(provider) ?? 0) + row.allTokens);
  }
  const providerRows = [...providerTokens.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const isLoadingSkeleton = statsQuery.isPending || (seriesQuery.isPending && !seriesData && !seriesErr && !error);
  const showBreakdownsContent =
    activeTab === 'breakdowns'
    || (activeTab === 'overview' && !seriesData && !seriesQuery.isPending);

  const renderBreakdowns = () => {
    if (statsQuery.isPending || error || !hasData || !stats) return null;
    return (
      <div className="stats-breakdowns-masonry">
        <section className="telemetry-section stats-masonry-card" aria-labelledby="telemetry-usage-heading">
          <h2 id="telemetry-usage-heading">Usage</h2>
          {showNinetyDayNote && <p className="telemetry-note">Last 90 days</p>}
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
          <section className="telemetry-section stats-masonry-card" aria-labelledby="telemetry-provider-heading">
            <h2 id="telemetry-provider-heading">All tokens by provider</h2>
            <dl className="telemetry-stat-grid">
              {providerRows.map(([provider, tokens]) => (
                <Stat key={provider} label={provider} value={formatCount(tokens)} />
              ))}
            </dl>
          </section>
        )}

        {activeTab === 'breakdowns' && seriesData && (
          <section className="telemetry-section stats-masonry-card" aria-label={`Comparison by ${by}`}>
            <ComparisonBar seriesData={seriesData} />
          </section>
        )}

        <section className="telemetry-section stats-masonry-card" aria-labelledby="telemetry-model-heading">
          <h2 id="telemetry-model-heading">Model mix</h2>
          {stats.modelMix.length === 0 ? (
            <p className="telemetry-inline-status">No reported model calls in this window.</p>
          ) : (
            <ScrollTable caption="Reported model usage">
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
            </ScrollTable>
          )}
        </section>

        {stats.modelMixByHarness !== undefined && (
          <section className="telemetry-section stats-masonry-card" aria-labelledby="telemetry-model-harness-heading">
            <h2 id="telemetry-model-harness-heading">Model mix by harness</h2>
            {stats.modelMixByHarness.length === 0 ? (
              <p className="telemetry-inline-status">No reported model calls by harness in this window.</p>
            ) : (
              <ScrollTable caption="Reported model usage by harness">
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
              </ScrollTable>
            )}
          </section>
        )}

        {stats.effortMix !== undefined && (
          <section className="telemetry-section stats-masonry-card" aria-labelledby="telemetry-effort-heading">
            <h2 id="telemetry-effort-heading">Reasoning effort</h2>
            <ScrollTable caption="Sessions by reasoning effort">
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
            </ScrollTable>
            <p className="telemetry-note">
              An effort is shown only where the reporter stated it. A session
              that stated two efforts counts under each; <strong>Not stated</strong>{' '}
              counts the sessions that stated none.
            </p>
          </section>
        )}

        <section className="telemetry-section stats-masonry-card" aria-labelledby="telemetry-cost-heading">
          <h2 id="telemetry-cost-heading">Cost</h2>
          {stats.cost.length === 0 ? (
            <p className="telemetry-inline-status">No reported cost in this window.</p>
          ) : (
            <>
              <ScrollTable caption="Reported cost by basis and currency">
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
              </ScrollTable>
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

        <section className="telemetry-section stats-masonry-card stats-masonry-card--full" aria-labelledby="telemetry-coverage-heading">
          <h2 id="telemetry-coverage-heading">Adapter coverage</h2>
          <ScrollTable caption="Reporting sources and their coverage">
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
          </ScrollTable>
          <p className="telemetry-note">
            Coverage is what each source DECLARED about itself, shown as
            declared. <strong>unstated</strong> means the reporter sent no such
            label — it is never filled in with a guess, because a coverage
            claim nobody made is the one thing this view must not invent.
          </p>
        </section>
      </div>
    );
  };

  return (
    <div className="stats-page">
      <div className="stats-header stats-page-stats-header">
        <h1>
          <BarChart3 size={24} aria-hidden="true" /> Stats &amp; Analytics
        </h1>

        <div className="stats-page-controls">
          <fieldset className="stats-page-radio-group">
            <legend className="stats-page-radio-legend">Range</legend>
            <div className="stats-page-radio-rail">
              {TELEMETRY_SERIES_RANGES.map((opt) => {
                const active = range === opt.value;
                return (
                  <label
                    key={opt.value}
                    className={
                      active
                        ? 'stats-page-radio-pill stats-page-radio-pill--active'
                        : 'stats-page-radio-pill'
                    }
                  >
                    <input
                      type="radio"
                      name="stats-range"
                      value={opt.value}
                      checked={active}
                      onChange={() => updateFilters(opt.value, by)}
                      className="stats-page-radio-input"
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="stats-page-radio-group">
            <legend className="stats-page-radio-legend">Compare by</legend>
            <div className="stats-page-radio-rail">
              {compareByOptions.map((opt) => {
                const active = by === opt.value;
                return (
                  <label
                    key={opt.value}
                    className={
                      active
                        ? 'stats-page-radio-pill stats-page-radio-pill--active'
                        : 'stats-page-radio-pill'
                    }
                  >
                    <input
                      type="radio"
                      name="stats-by"
                      value={opt.value}
                      checked={active}
                      onChange={() => updateFilters(range, opt.value)}
                      className="stats-page-radio-input"
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </div>
      </div>

      {isEstate && subjectsQuery.data && (
        <StatsSubjectBar
          subjects={subjectsQuery.data}
          stats={stats}
          selectedAccounts={selectedAccounts}
          selectedGroups={selectedGroups}
          connector={connectorFilter}
          model={modelFilter}
          harness={harnessFilter}
          project={projectFilter}
          action={actionFilter}
          onToggleAccount={(id) => toggleUuidFilter('account', id)}
          onToggleGroup={(id) => toggleUuidFilter('group', id)}
          onConnectorChange={(v) => setSingleParam('connector', v)}
          onModelChange={(v) => setSingleParam('model', v)}
          onHarnessChange={(v) => setSingleParam('harness', v)}
          onClearAll={clearAllFilters}
        />
      )}

      <p className="telemetry-note">
        Quotas, budgets and per-account usage are on <Link to="/usage-limits">Usage limits</Link>.
        {' '}Each session is listed on <Link to="/notifications?tab=sessions">Agent sessions</Link>.
      </p>

      <p className="telemetry-status" aria-live="polite">
        {statsQuery.isPending
          ? `${viewAnnouncement} · Loading reported activity…`
          : error
            ? `${viewAnnouncement} · Stats could not be read.`
            : hasData
              ? `${viewAnnouncement} · ${formatCount(stats!.totals.events)} event(s) from ${formatCount(stats!.totals.sources)} source(s) since `
              : `${viewAnnouncement} · No reported activity.`}
        {!statsQuery.isPending && !error && hasData && <Instant value={stats!.windowStart} />}
      </p>

      {(hasData || hasWorkData || isEstate || activeTab === 'work' || activeTab === 'usage-cost' || activeTab === 'pricing' || seriesData || seriesNotReady || seriesOtherError || isLoadingSkeleton) && !error && (
        <div className="stats-tabs-bar" role="tablist" aria-label="Stats sections">
          {visibleTabs.map((tab, idx) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => { tabRefs.current[idx] = el; }}
                type="button"
                role="tab"
                id={`stats-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`stats-tabpanel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                className={`stats-tab-btn${selected ? ' stats-tab-btn--active' : ''}`}
                onClick={() => updateTab(tab.id)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
                  event.preventDefault();
                  const delta = event.key === 'ArrowRight' ? 1 : -1;
                  const nextIdx = (idx + delta + visibleTabs.length) % visibleTabs.length;
                  updateTab(visibleTabs[nextIdx].id);
                  tabRefs.current[nextIdx]?.focus();
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {error && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Stats could not be read.</strong>
            <p>{error.message}</p>
          </div>
        </div>
      )}

      {isLoadingSkeleton && <StatsLoadingSkeleton />}

      {!isLoadingSkeleton && (
        <div
          role="tabpanel"
          id={`stats-tabpanel-${activeTab}`}
          aria-labelledby={
            hasData || hasWorkData || isEstate || activeTab === 'work' || activeTab === 'usage-cost' || activeTab === 'pricing' || seriesData || seriesNotReady || seriesOtherError
              ? `stats-tab-${activeTab}`
              : undefined
          }
        >
          {activeTab === 'overview' && hasData && stats && seriesData && (
            <>
              {showNinetyDayNote && <p className="telemetry-note">Last 90 days</p>}
              {actionFilter && (
                <p className="telemetry-note">
                  Action filter applies to Work MCP actions only; AI usage totals are unchanged.
                </p>
              )}
              <div className={workData ? 'stats-kpi-group' : undefined}>
                {workData && <h2 className="stats-kpi-group-title">AI usage</h2>}
                <KpiGrid
                  columns="auto"
                  ariaLabel={workData ? 'AI usage summary' : 'Window summary'}
                  items={[
                    { key: 'events', label: 'Events', value: formatCount(stats.totals.events) },
                    { key: 'sessions', label: 'Sessions', value: formatCount(stats.totals.sessions) },
                    ...(typeof stats.totals.allTokens === 'number'
                      ? [{ key: 'tokens', label: 'All tokens', value: formatCount(stats.totals.allTokens) }]
                      : []),
                    { key: 'errors', label: 'Errors', value: formatCount(stats.totals.errors) },
                    { key: 'sources', label: 'Sources', value: formatCount(stats.totals.sources) },
                  ]}
                />
              </div>
            </>
          )}

          {activeTab === 'overview' && workData && (hasData || hasWorkData) && (() => {
            const partialHistoryNotice = formatWorkPartialHistoryNotice(workData);
            return (
              <div className="stats-kpi-group">
                <h2 className="stats-kpi-group-title">Work</h2>
                {partialHistoryNotice && (
                  <p className="telemetry-note">{partialHistoryNotice}</p>
                )}
                <KpiGrid
                  columns={6}
                  ariaLabel="Work summary"
                  items={[
                    { key: 'tasks-created', label: 'Tasks created', value: formatCount(workData.totals.tasksCreated) },
                    {
                      key: 'task-completions',
                      label: 'Task completions',
                      value: formatCount(workData.totals.tasksCompleted),
                      title: 'A Task reopened and completed again counts each time',
                    },
                    { key: 'reports', label: 'Reports', value: formatCount(workData.totals.reportsCreated) },
                    { key: 'comments', label: 'Comments', value: formatCount(workData.totals.comments) },
                    { key: 'handovers', label: 'Handovers', value: formatCount(workData.totals.handovers) },
                    { key: 'active-projects', label: 'Active projects', value: formatCount(workData.totals.activeProjects) },
                  ]}
                />
            </div>
            );
          })()}

          {(activeTab === 'overview' || activeTab === 'trends' || (activeTab === 'breakdowns' && !hasData)) && (
            <>
              {activeTab === 'trends' && actionFilter && (
                <p className="telemetry-note">
                  Action filter applies to Work MCP actions only; AI usage trends are unchanged.
                </p>
              )}
              {seriesNotReady && (
                <section className="telemetry-section" aria-label="Activity over time">
                  <div className="chart-empty-card">
                    <h2 className="chart-empty-card-title">Activity over time</h2>
                    <p className="telemetry-note">Charts are available once telemetry rollups are on</p>
                  </div>
                </section>
              )}

              {seriesOtherError && (
                <div className="telemetry-error" role="alert">
                  <AlertTriangle size={20} aria-hidden="true" />
                  <div>
                    <strong>Activity charts could not be read.</strong>
                    <p>{seriesOtherError.message}</p>
                  </div>
                </div>
              )}

              {!error && seriesData && (
                <StatsSeriesPanels
                  seriesData={seriesData}
                  layout={activeTab === 'trends' ? 'trends' : 'bento'}
                  chartMode={chartMode}
                  onChartModeChange={updateChartMode}
                  includeComparison={activeTab === 'overview'}
                />
              )}
            </>
          )}

          {activeTab === 'work' && (
            <StatsWorkTab
              isEstate={isEstate}
              workBy={workBy}
              onWorkByChange={updateWorkBy}
              actionFilter={actionFilter}
              onActionFilterChange={(v) => setSingleParam('action', v)}
              projectFilter={projectFilter}
              onProjectFilterChange={(v) => setSingleParam('project', v)}
              workData={workData}
              isLoading={workQuery.isPending}
              error={workQuery.error}
              range={range}
              selectedAccounts={selectedAccounts}
              selectedGroups={selectedGroups}
              connectorFilter={connectorFilter}
              modelFilter={modelFilter}
            />
          )}

          {activeTab === 'usage-cost' && (
            <StatsUsageCostTab
              range={range}
              selectedAccounts={selectedAccounts}
              selectedGroups={selectedGroups}
              connectorFilter={connectorFilter}
              modelFilter={modelFilter}
              projectFilter={projectFilter}
            />
          )}

          {activeTab === 'pricing' && (
            <StatsPricingTab />
          )}

          {activeTab === 'compare' && isEstate && subjectsQuery.data && (
            <StatsCompareTab
              subjects={subjectsQuery.data}
              range={range}
              selectedCompareSubjects={compareSubjects}
              onCompareSubjectsChange={updateCompareSubjects}
            />
          )}

          {showBreakdownsContent && renderBreakdowns()}
        </div>
      )}

      {!statsQuery.isPending && !error && !hasData && !hasWorkData && !isEstate && activeTab !== 'work' && activeTab !== 'usage-cost' && activeTab !== 'pricing' && !seriesData && !seriesNotReady && !seriesOtherError && EMPTY_STATE}
    </div>
  );
};
