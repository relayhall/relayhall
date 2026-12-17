import React, { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronLeft, ChevronRight, History } from 'lucide-react';
import {
  fetchEventEstimateHistory,
  fetchUsageCostAnalytics,
  formatAmount,
  formatCount,
  formatCurrencySummaries,
  formatCurrencySummariesCompact,
  formatDurationMs,
  formatUsageCostPartialHistoryNotice,
  seriesStaleTimeMs,
  usageCostAnalyticsQueryKey,
  type TelemetrySeriesRange,
  type UsageCostGrain,
} from '../../utils/telemetryProjection';
import { formatDateTime } from '../../utils/dateFormat';
import { KpiGrid } from '../ui/KpiGrid';
import { ScrollTable } from '../ui/ScrollTable';

export interface StatsUsageCostTabProps {
  range: TelemetrySeriesRange;
  selectedAccounts: string[];
  selectedGroups: string[];
  connectorFilter: string | null;
  modelFilter: string | null;
  projectFilter: string | null;
}

const GRAIN_OPTIONS: ReadonlyArray<{ value: UsageCostGrain; label: string }> = [
  { value: 'hour', label: 'Hourly' },
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
];

export const StatsUsageCostTab: React.FC<StatsUsageCostTabProps> = ({
  range,
  selectedAccounts,
  selectedGroups,
  connectorFilter,
  modelFilter,
  projectFilter,
}) => {
  const baseId = useId();
  const [grain, setGrain] = useState<UsageCostGrain>('day');
  const [providerFilter, setProviderFilter] = useState('');
  const [apiFilter, setApiFilter] = useState('');
  const [page, setPage] = useState(1);
  const [inspectedEventId, setInspectedEventId] = useState<string | null>(null);
  const pageSize = 25;

  const query = useQuery({
    queryKey: usageCostAnalyticsQueryKey({
      range,
      grain,
      provider: providerFilter,
      api: apiFilter,
      model: modelFilter,
      accounts: selectedAccounts,
      group: selectedGroups[0] ?? null,
      connector: connectorFilter,
      project: projectFilter,
      page,
    }),
    queryFn: () =>
      fetchUsageCostAnalytics({
        range,
        grain,
        provider: providerFilter.trim() || null,
        api: apiFilter.trim() || null,
        model: modelFilter,
        accounts: selectedAccounts,
        group: selectedGroups[0] ?? null,
        connector: connectorFilter,
        project: projectFilter,
        page,
        pageSize,
      }),
    staleTime: seriesStaleTimeMs(range),
  });

  const historyQuery = useQuery({
    queryKey: ['stats-pricing-event-history', inspectedEventId],
    queryFn: () => fetchEventEstimateHistory(inspectedEventId!),
    enabled: Boolean(inspectedEventId),
  });

  const data = query.data;
  const partialHistoryNotice = formatUsageCostPartialHistoryNotice(data);

  return (
    <div className="stats-usage-cost-tab">
      <div className="stats-page-controls" style={{ marginBottom: 'var(--space-4)' }}>
        <label className="telemetry-filter-field" htmlFor={`${baseId}-grain`}>
          <span>Bucket grain</span>
          <select
            id={`${baseId}-grain`}
            value={grain}
            onChange={(e) => {
              setGrain(e.target.value as UsageCostGrain);
              setPage(1);
            }}
          >
            {GRAIN_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <label className="telemetry-filter-field" htmlFor={`${baseId}-provider`}>
          <span>Provider</span>
          <input
            id={`${baseId}-provider`}
            type="text"
            placeholder="e.g. anthropic, openai"
            value={providerFilter}
            onChange={(e) => {
              setProviderFilter(e.target.value);
              setPage(1);
            }}
          />
        </label>

        <label className="telemetry-filter-field" htmlFor={`${baseId}-api`}>
          <span>API</span>
          <input
            id={`${baseId}-api`}
            type="text"
            placeholder="e.g. responses, messages"
            value={apiFilter}
            onChange={(e) => {
              setApiFilter(e.target.value);
              setPage(1);
            }}
          />
        </label>
      </div>

      {query.error instanceof Error && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Usage &amp; historical cost could not be loaded.</strong>
            <p>{query.error.message}</p>
          </div>
        </div>
      )}

      {query.isPending && (
        <p className="telemetry-status" role="status" aria-live="polite">
          Loading model usage, inference duration, and historical cost…
        </p>
      )}

      {data && (
        <>
          <KpiGrid
            columns="auto"
            ariaLabel="Model usage and historical cost summary"
            items={[
              { key: 'calls', label: 'Model calls', value: formatCount(data.totals.calls) },
              {
                key: 'tokens',
                label: 'Total tokens (non-overlapping)',
                value: data.totals.tokens.totalTokens === null
                  ? 'Missing'
                  : formatCount(data.totals.tokens.totalTokens),
              },
              {
                key: 'inference-duration',
                label: 'Inference time (model sum)',
                value: formatDurationMs(data.totals.duration.inferenceDurationMs),
                title: data.definitions.concurrencyDurationRule,
              },
              {
                key: 'wall-duration',
                label: 'Elapsed wall time (de-concurrent)',
                value: formatDurationMs(data.totals.duration.wallClockDurationMs),
              },
              {
                key: 'coverage',
                label: 'Priced coverage',
                value: `${formatCount(data.totals.coverage.pricedCalls)} / ${formatCount(data.totals.coverage.totalCalls)}`,
              },
              {
                key: 'estimated-cost',
                label: 'Estimated cost (versioned rates)',
                value: formatCurrencySummariesCompact(data.totals.estimatedCharges),
                title: data.totals.estimatedCharges.length > 0
                  ? formatCurrencySummaries(data.totals.estimatedCharges)
                  : undefined,
              },
              {
                key: 'actual-cost',
                label: 'Actual charges (provider-reported)',
                value: data.totals.actualCharges.length > 0
                  ? formatCurrencySummariesCompact(data.totals.actualCharges)
                  : 'None reported',
                title: data.totals.actualCharges.length > 0
                  ? formatCurrencySummaries(data.totals.actualCharges)
                  : undefined,
              },
            ]}
          />

          {partialHistoryNotice && (
            <p className="telemetry-note" role="status">
              {partialHistoryNotice}
            </p>
          )}

          <section className="telemetry-section" aria-label="Methodology and reconciliation">
            <p className="telemetry-note">
              <strong>Billing timezone:</strong> {data.billingTimezone} ·{' '}
              <strong>Reconciliation:</strong>{' '}
              {data.reconciliation.reconciled
                ? `Verified (${formatCount(data.reconciliation.scopeCalls)} calls match Group & Project rollups, delta 0)`
                : 'Mismatch detected in rollup sums'}{' '}
              · <strong>Unpriced calls:</strong> {formatCount(data.totals.coverage.missingRateCalls)} missing rate,{' '}
              {formatCount(data.totals.coverage.missingUsageCalls)} missing usage (never shown as $0 free) ·{' '}
              <strong>Duration gaps:</strong> {formatCount(data.totals.duration.missingDurationCalls)} missing,{' '}
              {formatCount(data.totals.duration.zeroDurationCalls)} zero-ms ·{' '}
              <strong>Attribution:</strong> {formatCount(data.totals.coverage.attributedCalls)} attributed,{' '}
              {formatCount(data.totals.coverage.partialAttributionCalls)} partial,{' '}
              {formatCount(data.totals.coverage.externalConnectorCalls)} external connector,{' '}
              {formatCount(data.totals.coverage.unattributedCalls)} unattributed.
            </p>
            <p className="telemetry-note">
              {data.definitions.tokenOverlapRule} {data.definitions.concurrencyDurationRule}
            </p>
          </section>

          <section className="telemetry-section" aria-label="Model and API breakdown">
            <h2>Model &amp; API Breakdown</h2>
            <ScrollTable label="Model and API breakdown table">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">API</th>
                    <th scope="col">Model / Version</th>
                    <th scope="col" className="telemetry-numeric">Calls</th>
                    <th scope="col" className="telemetry-numeric">Input / Std Input</th>
                    <th scope="col" className="telemetry-numeric">Cache Read / Write</th>
                    <th scope="col" className="telemetry-numeric">Output / Reasoning</th>
                    <th scope="col" className="telemetry-numeric">Total Tokens</th>
                    <th scope="col" className="telemetry-numeric">Inference / Wall Time</th>
                    <th scope="col" className="telemetry-numeric">Priced</th>
                    <th scope="col" className="telemetry-numeric">Estimated Cost</th>
                    <th scope="col" className="telemetry-numeric">Actual Charges</th>
                  </tr>
                </thead>
                <tbody>
                  {data.modelBreakdown.length === 0 ? (
                    <tr>
                      <td colSpan={12}>No model usage recorded in this window and scope.</td>
                    </tr>
                  ) : (
                    data.modelBreakdown.map((row) => (
                      <tr key={`${row.provider}-${row.api}-${row.model}-${row.modelVersion}`}>
                        <td>{row.provider}</td>
                        <td>{row.api}</td>
                        <td>
                          {row.model}
                          {row.modelVersion ? ` (${row.modelVersion})` : ''}
                        </td>
                        <td className="telemetry-numeric">{formatCount(row.calls)}</td>
                        <td className="telemetry-numeric">
                          {row.tokens.inputTokens === null ? 'Missing' : formatCount(row.tokens.inputTokens)}
                          {' / '}
                          {row.tokens.standardInputTokens === null ? 'Missing' : formatCount(row.tokens.standardInputTokens)}
                        </td>
                        <td className="telemetry-numeric">
                          {row.tokens.cachedReadTokens === null ? '—' : formatCount(row.tokens.cachedReadTokens)}
                          {' / '}
                          {row.tokens.cachedWriteTokens === null ? '—' : formatCount(row.tokens.cachedWriteTokens)}
                        </td>
                        <td className="telemetry-numeric">
                          {row.tokens.outputTokens === null ? 'Missing' : formatCount(row.tokens.outputTokens)}
                          {' / '}
                          {row.tokens.reasoningTokens === null ? '—' : formatCount(row.tokens.reasoningTokens)}
                        </td>
                        <td className="telemetry-numeric">{row.tokens.totalTokens === null ? 'Missing' : formatCount(row.tokens.totalTokens)}</td>
                        <td className="telemetry-numeric">
                          {formatDurationMs(row.duration.inferenceDurationMs)} /{' '}
                          {formatDurationMs(row.duration.wallClockDurationMs)}
                        </td>
                        <td className="telemetry-numeric">{`${formatCount(row.pricedCalls)} / ${formatCount(row.calls)}`}</td>
                        <td className="telemetry-numeric">{formatCurrencySummaries(row.estimatedCharges)}</td>
                        <td className="telemetry-numeric">
                          {row.actualCharges.length > 0 ? formatCurrencySummaries(row.actualCharges) : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </ScrollTable>
          </section>

          <section className="telemetry-section" aria-label="Group and Project rollups">
            <h2>Group Rollups (Event-Time Home / Single Group)</h2>
            <ScrollTable label="Group rollups table">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th scope="col">Group</th>
                    <th scope="col">Rule</th>
                    <th scope="col" className="telemetry-numeric">Calls</th>
                    <th scope="col" className="telemetry-numeric">Total Tokens</th>
                    <th scope="col" className="telemetry-numeric">Inference Time</th>
                    <th scope="col" className="telemetry-numeric">Priced</th>
                    <th scope="col" className="telemetry-numeric">Estimated Cost</th>
                    <th scope="col" className="telemetry-numeric">Actual Charges</th>
                  </tr>
                </thead>
                <tbody>
                  {data.groupRollups.length === 0 ? (
                    <tr>
                      <td colSpan={8}>No group rollups in this window.</td>
                    </tr>
                  ) : (
                    data.groupRollups.map((row) => (
                      <tr key={row.groupId ?? 'unattributed-group'}>
                        <td>{row.groupName}</td>
                        <td>{row.attributionKind}</td>
                        <td className="telemetry-numeric">{formatCount(row.calls)}</td>
                        <td className="telemetry-numeric">{row.tokens.totalTokens === null ? 'Missing' : formatCount(row.tokens.totalTokens)}</td>
                        <td className="telemetry-numeric">{formatDurationMs(row.duration.inferenceDurationMs)}</td>
                        <td className="telemetry-numeric">{`${formatCount(row.pricedCalls)} / ${formatCount(row.calls)}`}</td>
                        <td className="telemetry-numeric">{formatCurrencySummaries(row.estimatedCharges)}</td>
                        <td className="telemetry-numeric">
                          {row.actualCharges.length > 0 ? formatCurrencySummaries(row.actualCharges) : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </ScrollTable>

            <h2 style={{ marginTop: 'var(--space-6)' }}>Project Rollups (Event-Time Task Attribution)</h2>
            <ScrollTable label="Project rollups table">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th scope="col">Project</th>
                    <th scope="col" className="telemetry-numeric">Calls</th>
                    <th scope="col" className="telemetry-numeric">Total Tokens</th>
                    <th scope="col" className="telemetry-numeric">Inference Time</th>
                    <th scope="col" className="telemetry-numeric">Priced</th>
                    <th scope="col" className="telemetry-numeric">Estimated Cost</th>
                    <th scope="col" className="telemetry-numeric">Actual Charges</th>
                  </tr>
                </thead>
                <tbody>
                  {data.projectRollups.length === 0 ? (
                    <tr>
                      <td colSpan={7}>No project rollups in this window.</td>
                    </tr>
                  ) : (
                    data.projectRollups.map((row) => (
                      <tr key={row.projectId ?? 'unattributed-project'}>
                        <td>{row.projectName}</td>
                        <td className="telemetry-numeric">{formatCount(row.calls)}</td>
                        <td className="telemetry-numeric">{row.tokens.totalTokens === null ? 'Missing' : formatCount(row.tokens.totalTokens)}</td>
                        <td className="telemetry-numeric">{formatDurationMs(row.duration.inferenceDurationMs)}</td>
                        <td className="telemetry-numeric">{`${formatCount(row.pricedCalls)} / ${formatCount(row.calls)}`}</td>
                        <td className="telemetry-numeric">{formatCurrencySummaries(row.estimatedCharges)}</td>
                        <td className="telemetry-numeric">
                          {row.actualCharges.length > 0 ? formatCurrencySummaries(row.actualCharges) : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </ScrollTable>
          </section>

          <section className="telemetry-section" aria-label="Time buckets">
            <h2>Time Buckets ({data.billingTimezone}, {data.grain})</h2>
            <ScrollTable label="Time buckets table">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th scope="col">Bucket</th>
                    <th scope="col" className="telemetry-numeric">Calls</th>
                    <th scope="col" className="telemetry-numeric">Total Tokens</th>
                    <th scope="col" className="telemetry-numeric">Inference Time</th>
                    <th scope="col" className="telemetry-numeric">Estimated Cost</th>
                    <th scope="col" className="telemetry-numeric">Actual Charges</th>
                  </tr>
                </thead>
                <tbody>
                  {data.timeBuckets.length === 0 ? (
                    <tr>
                      <td colSpan={6}>No time buckets in this window.</td>
                    </tr>
                  ) : (
                    data.timeBuckets.map((b) => (
                      <tr key={b.bucket}>
                        <td className="telemetry-mono">{b.bucket}</td>
                        <td className="telemetry-numeric">{formatCount(b.calls)}</td>
                        <td className="telemetry-numeric">{b.tokens.totalTokens === null ? 'Missing' : formatCount(b.tokens.totalTokens)}</td>
                        <td className="telemetry-numeric">{formatDurationMs(b.duration.inferenceDurationMs)}</td>
                        <td className="telemetry-numeric">{formatCurrencySummaries(b.estimatedCharges)}</td>
                        <td className="telemetry-numeric">
                          {b.actualCharges.length > 0 ? formatCurrencySummaries(b.actualCharges) : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </ScrollTable>
          </section>

          <section className="telemetry-section" aria-label="Event drill-down">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
              <h2>Event Drill-Down ({formatCount(data.drillDown.totalRows)} total)</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                <button
                  type="button"
                  className="btn btn-secondary stats-action-btn"
                  disabled={data.drillDown.page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={16} aria-hidden="true" /> Previous
                </button>
                <span className="telemetry-note">
                  Page {data.drillDown.page} of {data.drillDown.totalPages}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary stats-action-btn"
                  disabled={data.drillDown.page >= data.drillDown.totalPages}
                  onClick={() => setPage((p) => Math.min(data.drillDown.totalPages, p + 1))}
                >
                  Next <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            </div>

            <ScrollTable label="Usage event drill-down table">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th scope="col">Occurred (UTC)</th>
                    <th scope="col">Project / Group</th>
                    <th scope="col">Attribution</th>
                    <th scope="col">Model / API</th>
                    <th scope="col" className="telemetry-numeric">Tokens</th>
                    <th scope="col" className="telemetry-numeric">Duration</th>
                    <th scope="col">Pricing Status</th>
                    <th scope="col" className="telemetry-numeric">Estimated</th>
                    <th scope="col" className="telemetry-numeric">Actual</th>
                    <th scope="col">History</th>
                  </tr>
                </thead>
                <tbody>
                  {data.drillDown.rows.length === 0 ? (
                    <tr>
                      <td colSpan={10}>No attributed events in this page.</td>
                    </tr>
                  ) : (
                    data.drillDown.rows.map((ev) => (
                      <tr key={ev.eventId}>
                        <td>
                          <time dateTime={ev.occurredAt}>{formatDateTime(ev.occurredAt)}</time>
                        </td>
                        <td>
                          {ev.projectName ?? 'Unattributed Project'}
                          {' / '}
                          {ev.groupName ?? 'Unattributed Group'}
                        </td>
                        <td>{ev.attributionStatus}</td>
                        <td>
                          {ev.provider ?? '—'} · {ev.api ?? '—'} · {ev.model ?? '—'}
                        </td>
                        <td className="telemetry-numeric">{ev.totalTokens === null ? 'Missing' : formatCount(ev.totalTokens)}</td>
                        <td className="telemetry-numeric">{formatDurationMs(ev.durationMs)}</td>
                        <td>
                          {ev.pricingStatus === 'priced'
                            ? 'priced'
                            : ev.pricingStatus === 'missing_rate'
                              ? 'missing rate (unpriced)'
                              : 'missing usage (unpriced)'}
                        </td>
                        <td className="telemetry-numeric">
                          {ev.estimatedAmount !== null && ev.currency
                            ? `${ev.currency} ${formatAmount(ev.estimatedAmount)}`
                            : 'Unpriced'}
                        </td>
                        <td className="telemetry-numeric">
                          {ev.actualAmount !== null && ev.actualCurrency
                            ? `${ev.actualCurrency} ${formatAmount(ev.actualAmount)} (${ev.actualBasis})`
                            : '—'}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-secondary stats-action-btn"
                            onClick={() => setInspectedEventId(ev.eventId)}
                          >
                            <History size={16} aria-hidden="true" /> Inspect
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </ScrollTable>

            {inspectedEventId && (
              <div
                className="telemetry-section"
                style={{
                  marginTop: 'var(--space-4)',
                  padding: 'var(--space-4)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-md)',
                }}
                role="region"
                aria-label="Event price calculation history"
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <h3>Calculation Snapshot History ({inspectedEventId})</h3>
                  <button
                    type="button"
                    className="btn btn-secondary stats-action-btn"
                    onClick={() => setInspectedEventId(null)}
                  >
                    Close
                  </button>
                </div>
                {historyQuery.isPending && <p className="telemetry-note">Loading version snapshots…</p>}
                {historyQuery.data && (
                  <ScrollTable label="Calculation snapshot history table">
                    <table className="telemetry-table">
                      <thead>
                        <tr>
                          <th scope="col">Estimate v#</th>
                          <th scope="col">Current</th>
                          <th scope="col">Status</th>
                          <th scope="col">Rate Version</th>
                          <th scope="col" className="telemetry-numeric">Base / Discount / Final</th>
                          <th scope="col">Calculated</th>
                          <th scope="col">Superseded</th>
                        </tr>
                      </thead>
                      <tbody>
                        {historyQuery.data.history.map((h) => (
                          <tr key={h.id}>
                            <td className="telemetry-mono">v{h.estimationVersion}</td>
                            <td>{h.isCurrent ? 'Current' : 'Historical'}</td>
                            <td>{h.pricingStatus}</td>
                            <td className="telemetry-mono">{h.priceVersionId ?? 'None'}</td>
                            <td className="telemetry-numeric">
                              {h.currency && h.estimatedAmount !== null
                                ? `${h.currency} ${formatAmount(h.baseAmount ?? '0')} - ${formatAmount(h.discountAmount ?? '0')} = ${formatAmount(h.estimatedAmount)}`
                                : 'Unpriced'}
                            </td>
                            <td>{formatDateTime(h.calculatedAt)}</td>
                            <td>{h.supersededAt ? formatDateTime(h.supersededAt) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollTable>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
};
