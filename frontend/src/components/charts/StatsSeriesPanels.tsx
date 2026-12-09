import React, { useState } from 'react';
import { Layers, Maximize2, Minimize2, TrendingUp } from 'lucide-react';
import {
  formatAmount,
  formatBucketLabel,
  formatCount,
  type TelemetrySeriesGrain,
  type TelemetryStatsSeries,
} from '../../utils/telemetryProjection';
import { colorForSeries, formatAxisCount } from './Axis';
import { ChartTable, type ChartTableColumn, type ChartTableRow } from './ChartTable';
import { ComparisonBar } from './ComparisonBar';
import { SplineAreaChart, type SplineChartMode } from './SplineAreaChart';
import type { StackedSeriesItem } from './StackedBars';
import './charts.css';

interface StatsSeriesPanelsProps {
  seriesData: TelemetryStatsSeries;
  layout?: 'bento' | 'trends';
  chartMode?: SplineChartMode;
  onChartModeChange?: (mode: SplineChartMode) => void;
  includeComparison?: boolean;
}

const GRAIN_LABELS: Record<TelemetrySeriesGrain, string> = {
  hour: 'Hourly buckets',
  '6h': '6-hour buckets',
  day: 'Daily buckets',
  week: 'Weekly buckets',
  month: 'Monthly buckets',
};

function seriesId(
  entry: { key: string | null; folded?: boolean; unstated?: boolean },
  index: number,
): string {
  if (entry.key) return entry.key;
  if (entry.folded) return '__other__';
  if (entry.unstated) return '__unstated__';
  return `series-${index}`;
}

function formatUtcDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 10);
}

function formatCostCurrency(value: number, currency: string | null): string {
  const fixed = value >= 10 ? value.toFixed(2) : value.toFixed(4).replace(/\.?0+$/, '');
  if (!currency) return fixed;
  if (currency.toUpperCase() === 'USD') return `$${fixed}`;
  return `${fixed} ${currency.toUpperCase()}`;
}

function bucketLabelWithPartial(
  bucket: string,
  grain: TelemetrySeriesGrain,
  isPartial: boolean,
): string {
  const label = formatBucketLabel(bucket, grain, 'full');
  return isPartial ? `${label} (in progress)` : label;
}

export const StatsSeriesPanels: React.FC<StatsSeriesPanelsProps> = ({
  seriesData,
  layout = 'bento',
  chartMode: controlledMode,
  onChartModeChange,
  includeComparison = true,
}) => {
  const { buckets, grain, by } = seriesData;
  const [internalMode, setInternalMode] = useState<SplineChartMode>('line');
  const [expandedTile, setExpandedTile] = useState<string | null>(null);
  const [syncedHoverIndex, setSyncedHoverIndex] = useState<number | null>(null);
  const [isolatedKey, setIsolatedKey] = useState<string | null>(null);

  const chartMode = controlledMode ?? internalMode;
  const setChartMode = (next: SplineChartMode) => {
    if (onChartModeChange) onChartModeChange(next);
    else setInternalMode(next);
  };

  const toggleExpand = (tileKey: string) => {
    setExpandedTile((prev) => (prev === tileKey ? null : tileKey));
  };

  const toggleIsolate = (key: string) => {
    setIsolatedKey((prev) => (prev === key ? null : key));
  };

  const isTrends = layout === 'trends';
  const sharedHoverProps = isTrends
    ? {
        hoveredIndex: syncedHoverIndex,
        onHoverIndexChange: setSyncedHoverIndex,
        isolatedKey,
        onToggleIsolate: toggleIsolate,
      }
    : {
        isolatedKey,
        onToggleIsolate: toggleIsolate,
      };

  const usageSeries: StackedSeriesItem[] = seriesData.series.map((entry, idx) => ({
    key: seriesId(entry, idx),
    label: entry.label,
    color: colorForSeries({ unstated: entry.unstated, folded: entry.folded }, idx),
    values: entry.points.map((point) => point.events),
    partialFlags: entry.points.map((point) => point.partial),
  }));

  const errorTotalsPerBucket = buckets.map((_, b) =>
    seriesData.series.reduce((sum, entry) => sum + (entry.points[b]?.errors ?? 0), 0),
  );

  const usageColumns: ChartTableColumn[] = [
    ...usageSeries.map((entry) => ({ key: entry.key, label: entry.label, numeric: true })),
    { key: '__errors__', label: 'Errors', numeric: true },
  ];
  const usageRows: ChartTableRow[] = buckets.map((bucket, b) => {
    const cells: Record<string, string> = {};
    let anyPartial = false;
    seriesData.series.forEach((entry, idx) => {
      const point = entry.points[b];
      if (point?.partial) anyPartial = true;
      cells[seriesId(entry, idx)] = formatCount(point?.events ?? 0);
    });
    cells.__errors__ = formatCount(errorTotalsPerBucket[b] ?? 0);
    return {
      key: bucket,
      label: bucketLabelWithPartial(bucket, grain, anyPartial),
      cells,
    };
  });

  const totalAllTokens = seriesData.series.reduce(
    (sum, entry) => sum + entry.points.reduce((acc, point) => acc + point.allTokens, 0),
    0,
  );
  const totalUnknownTokens = seriesData.series.reduce(
    (sum, entry) =>
      sum + entry.points.reduce((acc, point) => acc + point.allTokensUnknownConvention, 0),
    0,
  );

  const tokenSeries: StackedSeriesItem[] = seriesData.series.map((entry, idx) => ({
    key: seriesId(entry, idx),
    label: entry.label,
    color: colorForSeries({ unstated: entry.unstated, folded: entry.folded }, idx),
    values: entry.points.map((point) => point.allTokens),
    hatchValues: entry.points.map((point) => point.allTokensUnknownConvention),
    partialFlags: entry.points.map((point) => point.partial),
  }));

  const tokenColumns: ChartTableColumn[] = [
    ...tokenSeries.map((entry) => ({ key: entry.key, label: entry.label, numeric: true })),
    ...(totalUnknownTokens > 0
      ? [{ key: '__unknown__', label: 'Unknown convention', numeric: true }]
      : []),
  ];
  const tokenRows: ChartTableRow[] = buckets.map((bucket, b) => {
    const cells: Record<string, string> = {};
    let anyPartial = false;
    let unknownBucketSum = 0;
    seriesData.series.forEach((entry, idx) => {
      const point = entry.points[b];
      if (point?.partial) anyPartial = true;
      cells[seriesId(entry, idx)] = formatCount(point?.allTokens ?? 0);
      unknownBucketSum += point?.allTokensUnknownConvention ?? 0;
    });
    if (totalUnknownTokens > 0) {
      cells.__unknown__ = formatCount(unknownBucketSum);
    }
    return {
      key: bucket,
      label: bucketLabelWithPartial(bucket, grain, anyPartial),
      cells,
    };
  });

  const canSplitSessions =
    by !== 'provider' && by !== 'model' && seriesData.sessions.unit !== null;

  const sessionSeries: StackedSeriesItem[] = seriesData.sessions.series.map((entry, idx) => ({
    key: seriesId(entry, idx),
    label: entry.label,
    color: colorForSeries({ folded: entry.folded }, idx),
    values: entry.points.map((point) => point.value),
  }));

  const sessionColumns: ChartTableColumn[] = sessionSeries.map((entry) => ({
    key: entry.key,
    label: entry.label,
    numeric: true,
  }));
  const sessionRows: ChartTableRow[] = buckets.map((bucket, b) => {
    const cells: Record<string, string> = {};
    seriesData.sessions.series.forEach((entry, idx) => {
      const value = entry.points[b]?.value ?? null;
      cells[seriesId(entry, idx)] = value === null ? 'Not recorded' : formatCount(value);
    });
    return {
      key: bucket,
      label: formatBucketLabel(bucket, grain, 'full'),
      cells,
    };
  });

  const renderExpandButton = (tileKey: string, label: string) => {
    if (isTrends) return null;
    const isExpanded = expandedTile === tileKey;
    return (
      <button
        type="button"
        className="stats-tile-expand-btn"
        aria-pressed={isExpanded}
        aria-label={isExpanded ? `Collapse ${label}` : `Expand ${label}`}
        title={isExpanded ? `Collapse ${label}` : `Expand ${label} to full width`}
        onClick={() => toggleExpand(tileKey)}
      >
        {isExpanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
        <span>{isExpanded ? 'Collapse' : 'Expand'}</span>
      </button>
    );
  };

  const tileClass = (tileKey: string) => {
    if (isTrends) return 'chart-card stats-trend-card';
    return `chart-card stats-bento-tile${expandedTile === tileKey ? ' stats-bento-tile--expanded' : ''}`;
  };

  return (
    <section className="telemetry-section" aria-labelledby="stats-charts-heading">
      <div className="stats-series-toolbar">
        <div className="stats-series-heading-group">
          <h2 id="stats-charts-heading">Activity over time</h2>
          <p className="telemetry-note">
            {GRAIN_LABELS[grain]} · grouped by {by}
          </p>
        </div>

        <div className="stats-series-controls">
          <div className="stats-chart-mode-toggle" role="group" aria-label="Chart display mode">
            <button
              type="button"
              className={`stats-mode-btn${chartMode === 'line' ? ' stats-mode-btn--active' : ''}`}
              aria-pressed={chartMode === 'line'}
              onClick={() => setChartMode('line')}
            >
              <TrendingUp size={16} aria-hidden="true" />
              <span>Line</span>
            </button>
            <button
              type="button"
              className={`stats-mode-btn${chartMode === 'area' ? ' stats-mode-btn--active' : ''}`}
              aria-pressed={chartMode === 'area'}
              onClick={() => setChartMode('area')}
            >
              <Layers size={16} aria-hidden="true" />
              <span>Stacked Area</span>
            </button>
          </div>
        </div>
      </div>

      {isTrends && (
        <div className="stats-trends-bar">
          {usageSeries.length > 1 && (
            <div className="stats-series-isolator" role="group" aria-label="Isolate series">
              <span className="stats-isolator-label">Series:</span>
              <button
                type="button"
                className={`chart-legend-chip${isolatedKey === null ? ' chart-legend-chip--active' : ''}`}
                aria-pressed={isolatedKey === null}
                onClick={() => setIsolatedKey(null)}
              >
                All series
              </button>
              {usageSeries.map((entry) => {
                const active = isolatedKey === entry.key;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    className={`chart-legend-chip${active ? ' chart-legend-chip--active' : ''}`}
                    aria-pressed={active}
                    onClick={() => toggleIsolate(entry.key)}
                  >
                    <span className="chart-legend-swatch" style={{ backgroundColor: entry.color }} aria-hidden="true" />
                    <span>{entry.label}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="stats-trends-crosshair-status" aria-live="polite">
            {syncedHoverIndex !== null && buckets[syncedHoverIndex]
              ? `Crosshair: ${formatBucketLabel(buckets[syncedHoverIndex], grain, 'full')}`
              : 'Hover or use arrow keys on any chart to synchronize crosshair across all series'}
          </div>
        </div>
      )}

      <div className={isTrends ? 'stats-trends-stack' : 'stats-bento-grid'}>
        <figure className={tileClass('usage')}>
          <div className="chart-card-header">
            <div>
              <h3 className="chart-card-title">Usage over time</h3>
              <p className="chart-card-subtitle">Events and errors</p>
            </div>
            {renderExpandButton('usage', 'Usage over time')}
          </div>
          {buckets.length === 0 ? (
            <p className="telemetry-note">No usage buckets in this range.</p>
          ) : (
            <>
              <SplineAreaChart
                buckets={buckets}
                grain={grain}
                series={usageSeries}
                mode={chartMode}
                overlayLine={{
                  label: 'Errors',
                  color: 'var(--chart-error-line)',
                  values: errorTotalsPerBucket,
                }}
                ariaLabel={`Usage over time by ${by}`}
                {...sharedHoverProps}
              />
              <ChartTable
                caption={`Usage over time by ${by}`}
                columns={usageColumns}
                rows={usageRows}
              />
            </>
          )}
        </figure>

        {totalAllTokens === 0 ? (
          <div className={`chart-empty-card${!isTrends && expandedTile === 'tokens' ? ' stats-bento-tile--expanded' : ''}`}>
            <h3 className="chart-empty-card-title">Tokens over time</h3>
            <p className="telemetry-note">No token usage recorded in this range.</p>
          </div>
        ) : (
          <figure className={tileClass('tokens')}>
            <div className="chart-card-header">
              <div>
                <h3 className="chart-card-title">Tokens over time</h3>
                <p className="chart-card-subtitle">All tokens (hatched subset: unknown convention)</p>
              </div>
              {renderExpandButton('tokens', 'Tokens over time')}
            </div>
            <SplineAreaChart
              buckets={buckets}
              grain={grain}
              series={tokenSeries}
              mode={chartMode}
              ariaLabel={`Tokens over time by ${by}`}
              unknownHatchLabel="Unknown convention (included in all tokens)"
              {...sharedHoverProps}
            />
            <ChartTable
              caption={`Tokens over time by ${by}`}
              columns={tokenColumns}
              rows={tokenRows}
              note="Unknown convention is included in all tokens."
            />
          </figure>
        )}

        {!canSplitSessions ? (
          <div className="chart-empty-card">
            <h3 className="chart-empty-card-title">Sessions over time</h3>
            <p className="telemetry-note">
              Not split by {by}. Sessions cannot be split by provider or model.
            </p>
          </div>
        ) : (
          <figure className={tileClass('sessions')}>
            <div className="chart-card-header">
              <div>
                <h3 className="chart-card-title">Sessions over time</h3>
                {seriesData.sessions.recordedFrom && (
                  <p className="chart-card-subtitle">
                    Session history recorded from {formatUtcDate(seriesData.sessions.recordedFrom)}
                  </p>
                )}
              </div>
              {renderExpandButton('sessions', 'Sessions over time')}
            </div>
            <p className="telemetry-note">{seriesData.sessions.definition}</p>
            {buckets.length === 0 ? (
              <p className="telemetry-note">No session history buckets in this range.</p>
            ) : (
              <>
                <SplineAreaChart
                  buckets={buckets}
                  grain={grain}
                  series={sessionSeries}
                  mode={chartMode}
                  ariaLabel={`Sessions over time by ${by}`}
                  notRecordedLabel="Not recorded"
                  {...sharedHoverProps}
                />
                <ChartTable
                  caption={`Sessions over time by ${by}`}
                  columns={sessionColumns}
                  rows={sessionRows}
                  note={
                    seriesData.sessions.recordedFrom
                      ? `Session history recorded from ${formatUtcDate(seriesData.sessions.recordedFrom)}.`
                      : undefined
                  }
                />
              </>
            )}
          </figure>
        )}

        {seriesData.cost.length === 0 ? (
          <div className="chart-empty-card">
            <h3 className="chart-empty-card-title">Cost over time</h3>
            <p className="telemetry-note">No cost reported in this range.</p>
          </div>
        ) : (
          seriesData.cost.map((costEntry, cIdx) => {
            const currencyCode = costEntry.currency ? costEntry.currency.toUpperCase() : 'Unstated';
            const tileKey = `cost-${cIdx}`;
            const costSeriesItem: StackedSeriesItem = {
              key: `${currencyCode}-${costEntry.basis}`,
              label: `${currencyCode} (${costEntry.basis})`,
              color: 'var(--chart-series-1)',
              values: costEntry.points.map((point) => {
                const parsed = Number(point.amount);
                return Number.isFinite(parsed) ? parsed : 0;
              }),
              partialFlags: costEntry.points.map((point) => point.partial),
            };
            const costColumns: ChartTableColumn[] = [
              { key: 'amount', label: `Amount (${currencyCode})`, numeric: true },
              { key: 'events', label: 'Events', numeric: true },
            ];
            const costRows: ChartTableRow[] = costEntry.points.map((point) => ({
              key: point.bucket,
              label: bucketLabelWithPartial(point.bucket, grain, point.partial),
              cells: {
                amount: formatAmount(point.amount),
                events: formatCount(point.events),
              },
            }));
            return (
              <figure key={`${currencyCode}:${costEntry.basis}`} className={tileClass(tileKey)}>
                <div className="chart-card-header">
                  <div>
                    <h3 className="chart-card-title">
                      Cost over time · {currencyCode} ({costEntry.basis})
                    </h3>
                    <p className="chart-card-subtitle">Basis: {costEntry.basis}</p>
                  </div>
                  {renderExpandButton(tileKey, `Cost over time · ${currencyCode} (${costEntry.basis})`)}
                </div>
                <SplineAreaChart
                  buckets={buckets}
                  grain={grain}
                  series={[costSeriesItem]}
                  mode={chartMode}
                  ariaLabel={`Cost over time in ${currencyCode}, basis ${costEntry.basis}`}
                  yFormat={(value) => formatAxisCount(value)}
                  valueFormat={(value) => formatCostCurrency(value, costEntry.currency)}
                  hoveredIndex={isTrends ? syncedHoverIndex : undefined}
                  onHoverIndexChange={isTrends ? setSyncedHoverIndex : undefined}
                />
                <ChartTable
                  caption={`Cost over time in ${currencyCode} (${costEntry.basis})`}
                  columns={costColumns}
                  rows={costRows}
                />
              </figure>
            );
          })
        )}

        {seriesData.costSeriesOmitted > 0 && (
          <p className="telemetry-note stats-bento-full-note">
            {seriesData.costSeriesOmitted} additional cost currency/basis{' '}
            {seriesData.costSeriesOmitted === 1 ? 'series' : 'series'} omitted.
          </p>
        )}
      </div>

      {includeComparison && (
        <div className="stats-comparison-row">
          <ComparisonBar seriesData={seriesData} />
        </div>
      )}
    </section>
  );
};
