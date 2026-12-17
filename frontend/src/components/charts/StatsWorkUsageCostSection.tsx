import React, { useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronRight } from 'lucide-react';
import {
  fetchUsageCostAnalytics,
  formatCount,
  formatCurrencySummaries,
  formatCurrencySummariesCompact,
  formatDurationMs,
  formatUsageCostPartialHistoryNotice,
  seriesStaleTimeMs,
  TelemetryApiError,
  usageCostAnalyticsQueryKey,
  type TelemetrySeriesRange,
  type UsageCostAnalyticsResponse,
  type UsageCurrencyAmountSummary,
  type UsageDurationSummary,
  type UsageTokenSummary,
  type WorkStatsBy,
} from '../../utils/telemetryProjection';
import { ScrollTable } from '../ui/ScrollTable';

export type WorkUsageCostDimension = 'project' | 'connector' | 'group' | 'account';
export type SortField = 'entity' | 'calls' | 'tokens' | 'coverage' | 'estimatedCost';
export type SortDirection = 'asc' | 'desc';

export interface StatsWorkUsageCostSectionProps {
  workBy: WorkStatsBy;
  isEstate: boolean;
  range: TelemetrySeriesRange;
  selectedAccounts: string[];
  selectedGroups: string[];
  connectorFilter: string | null;
  modelFilter: string | null;
  projectFilter: string | null;
}

interface NormalizedEntityUsageRow {
  key: string;
  entityId: string | null;
  entityLabel: string;
  isUnattributed: boolean;
  attributionNote: string | null;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

interface DimensionSpec {
  titleNoun: string;
  columnLabel: string;
  emptyLabel: string;
  extractRows: (data: UsageCostAnalyticsResponse) => NormalizedEntityUsageRow[];
  scopeQuery: (
    base: {
      accounts: string[];
      group: string | null;
      connector: string | null;
      project: string | null;
    },
    entityId: string | null,
  ) => {
    accounts: string[];
    group: string | null;
    connector: string | null;
    project: string | null;
  };
}

const UNATTRIBUTED_SENTINEL = '__unattributed__';

const DIMENSION_SPECS: Record<WorkUsageCostDimension, DimensionSpec> = {
  project: {
    titleNoun: 'Project',
    columnLabel: 'Project',
    emptyLabel: 'No project-attributed or unattributed AI usage recorded in this window.',
    extractRows: (data) =>
      (data.projectRollups ?? []).map((r) => ({
        key: r.projectId ?? UNATTRIBUTED_SENTINEL,
        entityId: r.projectId,
        entityLabel: r.projectName,
        isUnattributed: r.projectId === null,
        attributionNote: r.projectId === null ? 'No attributed project' : null,
        calls: r.calls,
        pricedCalls: r.pricedCalls,
        unpricedCalls: r.unpricedCalls,
        tokens: r.tokens,
        duration: r.duration,
        estimatedCharges: r.estimatedCharges,
        actualCharges: r.actualCharges,
      })),
    scopeQuery: (base, entityId) => ({
      ...base,
      project: entityId ?? UNATTRIBUTED_SENTINEL,
    }),
  },
  connector: {
    titleNoun: 'Connector',
    columnLabel: 'Connector',
    emptyLabel: 'No connector-attributed or unattributed AI usage recorded in this window.',
    extractRows: (data) =>
      (data.connectorRollups ?? []).map((r) => ({
        key: r.connectorId ?? UNATTRIBUTED_SENTINEL,
        entityId: r.connectorId,
        entityLabel: r.connectorName,
        isUnattributed: r.connectorId === null,
        attributionNote: r.connectorId === null ? 'No attributed connector' : null,
        calls: r.calls,
        pricedCalls: r.pricedCalls,
        unpricedCalls: r.unpricedCalls,
        tokens: r.tokens,
        duration: r.duration,
        estimatedCharges: r.estimatedCharges,
        actualCharges: r.actualCharges,
      })),
    scopeQuery: (base, entityId) => ({
      ...base,
      connector: entityId ?? UNATTRIBUTED_SENTINEL,
    }),
  },
  group: {
    titleNoun: 'Group',
    columnLabel: 'Group',
    emptyLabel: 'No group-attributed or unattributed AI usage recorded in this window.',
    extractRows: (data) =>
      (data.groupRollups ?? []).map((r) => ({
        key: r.groupId ?? UNATTRIBUTED_SENTINEL,
        entityId: r.groupId,
        entityLabel: r.groupName,
        isUnattributed: r.groupId === null || r.attributionKind === 'unattributed',
        attributionNote:
          r.attributionKind === 'home_group'
            ? 'Home group'
            : r.attributionKind === 'single_membership'
              ? 'Single-group attribution'
              : 'Unattributed',
        calls: r.calls,
        pricedCalls: r.pricedCalls,
        unpricedCalls: r.unpricedCalls,
        tokens: r.tokens,
        duration: r.duration,
        estimatedCharges: r.estimatedCharges,
        actualCharges: r.actualCharges,
      })),
    scopeQuery: (base, entityId) => ({
      ...base,
      group: entityId ?? UNATTRIBUTED_SENTINEL,
    }),
  },
  account: {
    titleNoun: 'Account',
    columnLabel: 'Account',
    emptyLabel: 'No account-attributed or unattributed AI usage recorded in this window.',
    extractRows: (data) =>
      (data.accountRollups ?? []).map((r) => ({
        key: r.accountId ?? UNATTRIBUTED_SENTINEL,
        entityId: r.accountId,
        entityLabel: r.accountHandle ? `${r.accountName} (@${r.accountHandle})` : r.accountName,
        isUnattributed: r.accountId === null,
        attributionNote: r.accountId === null ? 'External / unattributed account' : null,
        calls: r.calls,
        pricedCalls: r.pricedCalls,
        unpricedCalls: r.unpricedCalls,
        tokens: r.tokens,
        duration: r.duration,
        estimatedCharges: r.estimatedCharges,
        actualCharges: r.actualCharges,
      })),
    scopeQuery: (base, entityId) => ({
      ...base,
      accounts: [entityId ?? UNATTRIBUTED_SENTINEL],
    }),
  },
};

function primaryCostNumber(charges: readonly UsageCurrencyAmountSummary[]): number | null {
  if (!charges || charges.length === 0) return null;
  const usd = charges.find((c) => c.currency.toUpperCase() === 'USD') ?? charges[0];
  const parsed = Number.parseFloat(usd.amount);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareNullableNumber(a: number | null, b: number | null, dir: SortDirection): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === 'asc' ? a - b : b - a;
}

function coverageRatio(row: NormalizedEntityUsageRow): number | null {
  if (row.calls <= 0) return null;
  return row.pricedCalls / row.calls;
}

function renderSortIcon(field: SortField, sortField: SortField, sortDir: SortDirection): React.ReactNode {
  if (sortField !== field) {
    return <ArrowUpDown size={16} aria-hidden="true" />;
  }
  return sortDir === 'asc'
    ? <ArrowUp size={16} aria-hidden="true" />
    : <ArrowDown size={16} aria-hidden="true" />;
}

export const StatsWorkUsageCostSection: React.FC<StatsWorkUsageCostSectionProps> = ({
  workBy,
  isEstate,
  range,
  selectedAccounts,
  selectedGroups,
  connectorFilter,
  modelFilter,
  projectFilter,
}) => {
  const headingId = useId();
  const [sortField, setSortField] = useState<SortField>('estimatedCost');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [expandedState, setExpandedState] = useState<{
    fingerprint: string;
    rowKey: string;
  } | null>(null);

  const isGrouped = workBy !== 'metric';
  const dimension: WorkUsageCostDimension | null = isGrouped
    ? (workBy as WorkUsageCostDimension)
    : null;
  const spec = dimension ? DIMENSION_SPECS[dimension] : null;

  const baseFilters = useMemo(
    () => ({
      accounts: selectedAccounts,
      group: selectedGroups[0] ?? null,
      connector: connectorFilter,
      project: projectFilter,
    }),
    [selectedAccounts, selectedGroups, connectorFilter, projectFilter],
  );

  const filterFingerprint = useMemo(
    () =>
      JSON.stringify([
        dimension,
        range,
        selectedAccounts,
        selectedGroups[0] ?? null,
        connectorFilter,
        modelFilter,
        projectFilter,
      ]),
    [dimension, range, selectedAccounts, selectedGroups, connectorFilter, modelFilter, projectFilter],
  );

  // Matches StatsUsageCostTab default cache key (grain='day', provider='', api='', page=1)
  // so toggling between Usage & Cost and Work with identical filters reuses cached data.
  const query = useQuery({
    queryKey: usageCostAnalyticsQueryKey({
      range,
      grain: 'day',
      provider: '',
      api: '',
      model: modelFilter,
      accounts: selectedAccounts,
      group: selectedGroups[0] ?? null,
      connector: connectorFilter,
      project: projectFilter,
      page: 1,
    }),
    queryFn: () =>
      fetchUsageCostAnalytics({
        range,
        grain: 'day',
        model: modelFilter,
        accounts: selectedAccounts,
        group: selectedGroups[0] ?? null,
        connector: connectorFilter,
        project: projectFilter,
        page: 1,
        pageSize: 25,
      }),
    enabled: isGrouped,
    staleTime: seriesStaleTimeMs(range),
  });

  const rows = useMemo(() => {
    if (!query.data || !spec) return [];
    return spec.extractRows(query.data);
  }, [query.data, spec]);

  const sortedRows = useMemo(() => {
    const copy = [...rows];
    copy.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'entity') {
        cmp = sortDir === 'asc'
          ? a.entityLabel.localeCompare(b.entityLabel)
          : b.entityLabel.localeCompare(a.entityLabel);
      } else if (sortField === 'calls') {
        cmp = sortDir === 'asc' ? a.calls - b.calls : b.calls - a.calls;
      } else if (sortField === 'tokens') {
        cmp = compareNullableNumber(a.tokens.totalTokens, b.tokens.totalTokens, sortDir);
      } else if (sortField === 'coverage') {
        cmp = compareNullableNumber(coverageRatio(a), coverageRatio(b), sortDir);
      } else {
        cmp = compareNullableNumber(
          primaryCostNumber(a.estimatedCharges),
          primaryCostNumber(b.estimatedCharges),
          sortDir,
        );
      }
      if (cmp !== 0) return cmp;
      if (a.calls !== b.calls) return b.calls - a.calls;
      return a.entityLabel.localeCompare(b.entityLabel);
    });
    return copy;
  }, [rows, sortField, sortDir]);

  const expandedKey =
    expandedState && expandedState.fingerprint === filterFingerprint ? expandedState.rowKey : null;
  const expandedRow = useMemo(
    () => (expandedKey ? sortedRows.find((r) => r.key === expandedKey) ?? null : null),
    [expandedKey, sortedRows],
  );

  const drilldownParams = useMemo(() => {
    if (!spec || !expandedRow) return null;
    return spec.scopeQuery(baseFilters, expandedRow.entityId);
  }, [spec, expandedRow, baseFilters]);

  const drilldownBlockedOwnAccount =
    dimension === 'account' && expandedRow?.isUnattributed === true && !isEstate;

  const drilldownQuery = useQuery({
    queryKey: [
      'stats-work-usage-cost-drilldown',
      dimension,
      expandedRow?.key ?? null,
      range,
      modelFilter,
      drilldownParams?.accounts ?? [],
      drilldownParams?.group ?? null,
      drilldownParams?.connector ?? null,
      drilldownParams?.project ?? null,
    ],
    queryFn: () =>
      fetchUsageCostAnalytics({
        range,
        grain: 'day',
        model: modelFilter,
        accounts: drilldownParams!.accounts,
        group: drilldownParams!.group,
        connector: drilldownParams!.connector,
        project: drilldownParams!.project,
        page: 1,
        pageSize: 1,
      }),
    enabled: Boolean(isGrouped && expandedRow && drilldownParams && !drilldownBlockedOwnAccount),
    staleTime: seriesStaleTimeMs(range),
  });

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
      return;
    }
    setSortField(field);
    setSortDir(field === 'entity' ? 'asc' : 'desc');
  };

  if (!isGrouped || !spec || !dimension) {
    return (
      <section
        className="telemetry-section stats-masonry-card stats-masonry-card--full"
        aria-labelledby={headingId}
      >
        <h2 id={headingId}>AI Usage &amp; Estimated Cost by Dimension</h2>
        <p className="telemetry-note">
          Switch <strong>Work by</strong> to{' '}
          {isEstate ? 'Project, Connector, Group, or Account' : 'Project or Connector'} to view linked token
          usage, priced coverage, estimated cost, and per-entity model drill-downs using the same scope filters
          as <strong>Usage &amp; Cost</strong>.
        </p>
      </section>
    );
  }

  const ariaSortFor = (field: SortField): 'ascending' | 'descending' | 'none' => {
    if (sortField !== field) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  };

  const data = query.data;
  const partialHistoryNotice = formatUsageCostPartialHistoryNotice(data);
  const errorObj = query.error as Error | null;
  const drilldownError = drilldownQuery.error as Error | null;

  return (
    <section
      className="telemetry-section stats-masonry-card stats-masonry-card--full"
      aria-labelledby={headingId}
    >
      <div className="stats-work-usage-header">
        <div>
          <h2 id={headingId}>AI Usage &amp; Estimated Cost by {spec.titleNoun}</h2>
          <p className="telemetry-note">
            Linked directly to <strong>Usage &amp; Cost</strong> for the active date range and scope filters; expand any{' '}
            {spec.titleNoun.toLowerCase()} row to inspect its model breakdown without double-counting events.
          </p>
        </div>
        {data && (
          <div className="stats-work-usage-totals" aria-label="Scope usage and cost totals">
            <span>
              <strong>Calls:</strong> {formatCount(data.totals.calls)}
            </span>
            <span>
              <strong>Tokens:</strong>{' '}
              {data.totals.tokens.totalTokens === null ? 'Missing' : formatCount(data.totals.tokens.totalTokens)}
            </span>
            <span>
              <strong>Priced:</strong> {formatCount(data.totals.coverage.pricedCalls)} /{' '}
              {formatCount(data.totals.coverage.totalCalls)}
            </span>
            <span>
              <strong>Est. Cost:</strong> {formatCurrencySummariesCompact(data.totals.estimatedCharges)}
            </span>
          </div>
        )}
      </div>

      {partialHistoryNotice && (
        <p className="telemetry-note" role="status">
          {partialHistoryNotice}
        </p>
      )}

      {data && (
        <p className="telemetry-note">
          <strong>Missing &amp; unpriced:</strong> {formatCount(data.totals.coverage.missingRateCalls)} missing rate,{' '}
          {formatCount(data.totals.coverage.missingUsageCalls)} missing usage (shown as Missing/Unpriced, never $0 free) ·{' '}
          <strong>Unattributed calls:</strong> {formatCount(data.totals.coverage.unattributedCalls)} ·{' '}
          <strong>Reconciliation:</strong>{' '}
          {data.reconciliation.reconciled
            ? `Verified (${formatCount(data.reconciliation.scopeCalls)} scope calls)`
            : 'Mismatch detected across rollup sums'}
        </p>
      )}

      {query.isPending && !data && (
        <p className="telemetry-inline-status" role="status" aria-busy="true">
          Loading AI usage and estimated cost by {spec.titleNoun.toLowerCase()}…
        </p>
      )}

      {errorObj && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Linked AI usage &amp; cost data could not be read.</strong>
            <p>{errorObj.message}</p>
          </div>
        </div>
      )}

      {data && !errorObj && (
        <ScrollTable label={`AI Usage and Estimated Cost by ${spec.titleNoun}`}>
          <table className="telemetry-table">
            <caption className="sr-only">
              AI usage and estimated cost grouped by {spec.titleNoun}
            </caption>
            <thead>
              <tr>
                <th scope="col" aria-sort={ariaSortFor('entity')}>
                  <button
                    type="button"
                    className="stats-sort-btn"
                    onClick={() => handleSort('entity')}
                  >
                    <span>{spec.columnLabel}</span>
                    {renderSortIcon('entity', sortField, sortDir)}
                  </button>
                </th>
                <th scope="col" className="telemetry-numeric" aria-sort={ariaSortFor('calls')}>
                  <button
                    type="button"
                    className="stats-sort-btn stats-sort-btn--numeric"
                    onClick={() => handleSort('calls')}
                  >
                    <span>Calls</span>
                    {renderSortIcon('calls', sortField, sortDir)}
                  </button>
                </th>
                <th scope="col" className="telemetry-numeric" aria-sort={ariaSortFor('tokens')}>
                  <button
                    type="button"
                    className="stats-sort-btn stats-sort-btn--numeric"
                    onClick={() => handleSort('tokens')}
                  >
                    <span>Total Tokens</span>
                    {renderSortIcon('tokens', sortField, sortDir)}
                  </button>
                </th>
                <th scope="col" className="telemetry-numeric" aria-sort={ariaSortFor('coverage')}>
                  <button
                    type="button"
                    className="stats-sort-btn stats-sort-btn--numeric"
                    onClick={() => handleSort('coverage')}
                  >
                    <span>Priced Coverage</span>
                    {renderSortIcon('coverage', sortField, sortDir)}
                  </button>
                </th>
                <th scope="col" className="telemetry-numeric" aria-sort={ariaSortFor('estimatedCost')}>
                  <button
                    type="button"
                    className="stats-sort-btn stats-sort-btn--numeric"
                    onClick={() => handleSort('estimatedCost')}
                  >
                    <span>Estimated Cost</span>
                    {renderSortIcon('estimatedCost', sortField, sortDir)}
                  </button>
                </th>
                <th scope="col" className="telemetry-numeric">Model Drill-Down</th>
              </tr>
            </thead>
            <tbody>
              {sortedRows.length === 0 ? (
                <tr>
                  <td colSpan={6}>{spec.emptyLabel}</td>
                </tr>
              ) : (
                sortedRows.map((row) => {
                  const isExpanded = expandedKey === row.key;
                  const panelId = `${headingId}-drill-${row.key}`;
                  return (
                    <React.Fragment key={row.key}>
                      <tr>
                        <th scope="row">
                          <div className="stats-entity-cell">
                            <span>{row.entityLabel}</span>
                            {row.isUnattributed && (
                              <span className="stats-unattributed-badge">Unattributed</span>
                            )}
                            {row.attributionNote && !row.isUnattributed && (
                              <span className="telemetry-note">{row.attributionNote}</span>
                            )}
                          </div>
                        </th>
                        <td className="telemetry-numeric">{formatCount(row.calls)}</td>
                        <td className="telemetry-numeric">
                          {row.tokens.totalTokens === null ? 'Missing' : formatCount(row.tokens.totalTokens)}
                        </td>
                        <td className="telemetry-numeric">
                          {`${formatCount(row.pricedCalls)} / ${formatCount(row.calls)}`}
                          {row.unpricedCalls > 0 && (
                            <span className="stats-unpriced-hint">
                              {' '}({formatCount(row.unpricedCalls)} unpriced)
                            </span>
                          )}
                        </td>
                        <td className="telemetry-numeric">
                          <div>{formatCurrencySummaries(row.estimatedCharges)}</div>
                          {row.actualCharges.length > 0 && (
                            <div className="stats-unpriced-hint">
                              Actual: {formatCurrencySummaries(row.actualCharges)}
                            </div>
                          )}
                        </td>
                        <td className="telemetry-numeric">
                          <button
                            type="button"
                            className="btn btn-secondary stats-action-btn"
                            aria-expanded={isExpanded}
                            aria-controls={panelId}
                            onClick={() =>
                              setExpandedState((prev) =>
                                prev && prev.fingerprint === filterFingerprint && prev.rowKey === row.key
                                  ? null
                                  : { fingerprint: filterFingerprint, rowKey: row.key },
                              )
                            }
                          >
                            {isExpanded ? (
                              <>
                                <ChevronDown size={16} aria-hidden="true" /> Hide models
                              </>
                            ) : (
                              <>
                                <ChevronRight size={16} aria-hidden="true" /> Models
                              </>
                            )}
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="stats-drilldown-row">
                          <td colSpan={6}>
                            <div
                              id={panelId}
                              className="stats-drilldown-panel"
                              role="region"
                              aria-label={`Model drill-down for ${row.entityLabel}`}
                            >
                              <div className="stats-drilldown-panel-head">
                                <strong>Models for {row.entityLabel}</strong>
                                {drilldownQuery.data && (
                                  <span className="telemetry-note">
                                    {formatCount(drilldownQuery.data.totals.calls)} calls ·{' '}
                                    {drilldownQuery.data.totals.tokens.totalTokens === null
                                      ? 'Missing tokens'
                                      : `${formatCount(drilldownQuery.data.totals.tokens.totalTokens)} tokens`}{' '}
                                    · {formatCurrencySummaries(drilldownQuery.data.totals.estimatedCharges)}
                                  </span>
                                )}
                              </div>

                              {drilldownBlockedOwnAccount && (
                                <p className="telemetry-inline-status">
                                  Unattributed account model drill-down is available in estate scope only.
                                </p>
                              )}

                              {!drilldownBlockedOwnAccount && drilldownQuery.isPending && !drilldownQuery.data && (
                                <p className="telemetry-inline-status" role="status" aria-busy="true">
                                  Loading model breakdown for {row.entityLabel}…
                                </p>
                              )}

                              {!drilldownBlockedOwnAccount && drilldownError && (
                                <p className="telemetry-inline-status" role="alert">
                                  {drilldownError instanceof TelemetryApiError && drilldownError.status === 404
                                    ? 'Model breakdown is unavailable for this scope.'
                                    : drilldownError.message}
                                </p>
                              )}

                              {!drilldownBlockedOwnAccount && drilldownQuery.data && !drilldownError && (
                                <ScrollTable label={`Model usage and estimated cost for ${row.entityLabel}`}>
                                  <table className="telemetry-table stats-drilldown-table">
                                  <caption className="sr-only">
                                    Model usage and estimated cost for {row.entityLabel}
                                  </caption>
                                  <thead>
                                    <tr>
                                      <th scope="col">Provider</th>
                                      <th scope="col">API</th>
                                      <th scope="col">Model / Version</th>
                                      <th scope="col" className="telemetry-numeric">Calls</th>
                                      <th scope="col" className="telemetry-numeric">Total Tokens</th>
                                      <th scope="col" className="telemetry-numeric">Inference Time</th>
                                      <th scope="col" className="telemetry-numeric">Priced</th>
                                      <th scope="col" className="telemetry-numeric">Estimated Cost</th>
                                      <th scope="col" className="telemetry-numeric">Actual Charges</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {drilldownQuery.data.modelBreakdown.length === 0 ? (
                                      <tr>
                                        <td colSpan={9}>
                                          No model breakdown recorded for {row.entityLabel} in this window.
                                        </td>
                                      </tr>
                                    ) : (
                                      drilldownQuery.data.modelBreakdown.map((m) => (
                                        <tr key={`${m.provider}-${m.api}-${m.model}-${m.modelVersion}`}>
                                          <td>{m.provider}</td>
                                          <td>{m.api}</td>
                                          <td>
                                            {m.model}
                                            {m.modelVersion ? ` (${m.modelVersion})` : ''}
                                          </td>
                                          <td className="telemetry-numeric">{formatCount(m.calls)}</td>
                                          <td className="telemetry-numeric">
                                            {m.tokens.totalTokens === null
                                              ? 'Missing'
                                              : formatCount(m.tokens.totalTokens)}
                                          </td>
                                          <td className="telemetry-numeric">
                                            {formatDurationMs(m.duration.inferenceDurationMs)}
                                          </td>
                                          <td className="telemetry-numeric">
                                            {`${formatCount(m.pricedCalls)} / ${formatCount(m.calls)}`}
                                          </td>
                                          <td className="telemetry-numeric">
                                            {formatCurrencySummaries(m.estimatedCharges)}
                                          </td>
                                          <td className="telemetry-numeric">
                                            {m.actualCharges.length > 0
                                              ? formatCurrencySummaries(m.actualCharges)
                                              : '—'}
                                          </td>
                                        </tr>
                                      ))
                                    )}
                                  </tbody>
                                  </table>
                                </ScrollTable>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </ScrollTable>
      )}
    </section>
  );
};
