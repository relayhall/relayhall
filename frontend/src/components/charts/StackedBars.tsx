import React, { useId, useMemo, useState } from 'react';
import {
  formatBucketLabel,
  formatCount,
  type TelemetrySeriesGrain,
} from '../../utils/telemetryProjection';
import {
  ChartGridAndAxes,
  buildYTicks,
  formatAxisCount,
  type ChartMargins,
} from './Axis';
import './charts.css';

export interface StackedSeriesItem {
  key: string;
  label: string;
  color: string;
  values: ReadonlyArray<number | null>;
  hatchValues?: ReadonlyArray<number>;
  partialFlags?: ReadonlyArray<boolean>;
}

export interface OverlayLineSeries {
  label: string;
  color: string;
  values: ReadonlyArray<number>;
}

export interface StackedBarsProps {
  buckets: ReadonlyArray<string>;
  grain: TelemetrySeriesGrain;
  series: ReadonlyArray<StackedSeriesItem>;
  overlayLine?: OverlayLineSeries;
  ariaLabel: string;
  yFormat?: (value: number) => string;
  valueFormat?: (value: number) => string;
  unknownHatchLabel?: string;
  notRecordedLabel?: string;
}

const CHART_WIDTH = 720;
const CHART_HEIGHT = 236;
const MARGINS: ChartMargins = {
  top: 14,
  right: 14,
  bottom: 28,
  left: 54,
  width: CHART_WIDTH,
  height: CHART_HEIGHT,
};

export const StackedBars: React.FC<StackedBarsProps> = ({
  buckets,
  grain,
  series,
  overlayLine,
  ariaLabel,
  yFormat = formatAxisCount,
  valueFormat = formatCount,
  unknownHatchLabel = 'Unknown convention (subset)',
  notRecordedLabel = 'Not recorded',
}) => {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const hatchPatternId = `chart-hatch-${safeId}`;
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const plotWidth = MARGINS.width - MARGINS.left - MARGINS.right;
  const plotHeight = MARGINS.height - MARGINS.top - MARGINS.bottom;

  const {
    bucketTotals,
    allNullBuckets,
    nullRuns,
    hasNotRecorded,
    hasUnknownHatch,
    yTicks,
    yMax,
  } = useMemo(() => {
    const totals: number[] = [];
    const nulls: boolean[] = [];
    let rawMax = 0;
    let foundNotRecorded = false;
    let foundUnknown = false;

    for (let b = 0; b < buckets.length; b += 1) {
      let sum = 0;
      let anyNonNull = false;
      for (const s of series) {
        const val = s.values[b];
        if (val !== null && val !== undefined) {
          anyNonNull = true;
          if (val > 0) sum += val;
        }
        const hatch = s.hatchValues?.[b] ?? 0;
        if (hatch > 0) foundUnknown = true;
      }
      if (!anyNonNull && series.length > 0) {
        foundNotRecorded = true;
      }
      const isAllNull = series.length > 0 ? !anyNonNull : false;
      nulls.push(isAllNull);
      totals.push(sum);
      if (sum > rawMax) rawMax = sum;
      if (overlayLine) {
        const lineVal = overlayLine.values[b] ?? 0;
        if (lineVal > rawMax) rawMax = lineVal;
      }
    }

    const runs: Array<{ start: number; end: number }> = [];
    for (let b = 0; b < nulls.length; b += 1) {
      if (!nulls[b]) continue;
      if (runs.length > 0 && runs[runs.length - 1].end === b - 1) {
        runs[runs.length - 1].end = b;
      } else {
        runs.push({ start: b, end: b });
      }
    }

    const ticks = buildYTicks(rawMax > 0 ? rawMax : 1, 4);
    const maxTick = ticks[ticks.length - 1] || 1;

    return {
      bucketTotals: totals,
      allNullBuckets: nulls,
      nullRuns: runs,
      hasNotRecorded: foundNotRecorded,
      hasUnknownHatch: foundUnknown,
      yTicks: ticks,
      yMax: maxTick,
    };
  }, [buckets, series, overlayLine]);

  const slotWidth = buckets.length > 0 ? plotWidth / buckets.length : plotWidth;
  const barWidth = Math.max(4, Math.min(34, slotWidth * 0.68));
  const barOffset = (slotWidth - barWidth) / 2;

  const linePoints = useMemo(() => {
    if (!overlayLine || buckets.length === 0) return '';
    return buckets
      .map((_, b) => {
        if (allNullBuckets[b]) return null;
        const val = overlayLine.values[b] ?? 0;
        const x = MARGINS.left + b * slotWidth + slotWidth / 2;
        const y = MARGINS.top + plotHeight - (Math.max(0, val) / yMax) * plotHeight;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .filter((p): p is string => p !== null)
      .join(' ');
  }, [overlayLine, buckets, allNullBuckets, slotWidth, plotHeight, yMax]);

  const hoveredBucket = hoverIndex !== null && hoverIndex >= 0 && hoverIndex < buckets.length
    ? hoverIndex
    : null;

  const hoverLeftPct = hoveredBucket !== null && buckets.length > 0
    ? Math.min(82, Math.max(18, ((MARGINS.left + (hoveredBucket + 0.5) * slotWidth) / CHART_WIDTH) * 100))
    : 50;

  return (
    <div
      className="chart-svg-region"
      onMouseLeave={() => setHoverIndex(null)}
    >
      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        className="chart-svg"
        role="img"
        aria-label={ariaLabel}
      >
        <defs>
          <pattern
            id={hatchPatternId}
            width="6"
            height="6"
            patternUnits="userSpaceOnUse"
          >
            <path d="M-1,1 l2,-2 M0,6 l6,-6 M5,7 l2,-2" className="chart-hatch-stroke" />
          </pattern>
        </defs>

        <ChartGridAndAxes
          margins={MARGINS}
          yTicks={yTicks}
          yMax={yMax}
          buckets={buckets}
          grain={grain}
          formatY={yFormat}
        />

        {nullRuns.map((run) => {
          const x = MARGINS.left + run.start * slotWidth;
          const width = (run.end - run.start + 1) * slotWidth;
          return (
            <g key={`null-${run.start}-${run.end}`} data-not-recorded="true">
              <rect
                x={x}
                y={MARGINS.top}
                width={width}
                height={plotHeight}
                className="chart-not-recorded-band"
              />
              {width >= 76 && (
                <text
                  x={x + width / 2}
                  y={MARGINS.top + plotHeight / 2}
                  textAnchor="middle"
                  className="chart-not-recorded-label"
                >
                  {notRecordedLabel}
                </text>
              )}
            </g>
          );
        })}

        {hoveredBucket !== null && (
          <rect
            x={MARGINS.left + hoveredBucket * slotWidth}
            y={MARGINS.top}
            width={slotWidth}
            height={plotHeight}
            className="chart-hover-guide"
          />
        )}

        {buckets.map((bucket, b) => {
          if (allNullBuckets[b]) return null;
          let cursorY = MARGINS.top + plotHeight;
          const barX = MARGINS.left + b * slotWidth + barOffset;

          return (
            <g key={bucket}>
              {series.map((s) => {
                const raw = s.values[b];
                if (raw === null || raw === undefined || raw <= 0) return null;
                const remaining = Math.max(0, cursorY - MARGINS.top);
                const scaled = (raw / yMax) * plotHeight;
                const segHeight = Math.min(remaining, Math.max(1, scaled));
                const yTop = cursorY - segHeight;
                const isPartial = Boolean(s.partialFlags?.[b]);
                const hatchRaw = Math.min(raw, Math.max(0, s.hatchValues?.[b] ?? 0));
                const hatchHeight = hatchRaw > 0 ? (hatchRaw / raw) * segHeight : 0;
                const hatchY = cursorY - hatchHeight;
                cursorY = yTop;

                return (
                  <g key={`${s.key}-${bucket}`}>
                    <rect
                      x={barX}
                      y={yTop}
                      width={barWidth}
                      height={segHeight}
                      fill={s.color}
                      data-series-key={s.key}
                      data-bucket={bucket}
                      className={isPartial ? 'chart-bar-segment chart-bar-partial' : 'chart-bar-segment'}
                    />
                    {hatchHeight > 0 && (
                      <rect
                        x={barX}
                        y={hatchY}
                        width={barWidth}
                        height={hatchHeight}
                        fill={`url(#${hatchPatternId})`}
                        data-hatch-series={s.key}
                        data-bucket={bucket}
                        className="chart-bar-hatch"
                      />
                    )}
                  </g>
                );
              })}
            </g>
          );
        })}

        {overlayLine && linePoints.length > 0 && (
          <g>
            <polyline
              fill="none"
              stroke={overlayLine.color}
              points={linePoints}
              className="chart-overlay-line"
            />
            {buckets.map((bucket, b) => {
              if (allNullBuckets[b]) return null;
              const val = overlayLine.values[b] ?? 0;
              if (val <= 0 && hoveredBucket !== b) return null;
              const cx = MARGINS.left + b * slotWidth + slotWidth / 2;
              const cy = MARGINS.top + plotHeight - (Math.max(0, val) / yMax) * plotHeight;
              return (
                <circle
                  key={`dot-${bucket}`}
                  cx={cx}
                  cy={cy}
                  r={hoveredBucket === b ? 3.5 : 2.5}
                  fill={overlayLine.color}
                  className="chart-overlay-dot"
                />
              );
            })}
          </g>
        )}

        {buckets.map((bucket, b) => (
          <rect
            key={`hit-${bucket}`}
            x={MARGINS.left + b * slotWidth}
            y={MARGINS.top}
            width={slotWidth}
            height={plotHeight}
            className="chart-hit-band"
            onMouseEnter={() => setHoverIndex(b)}
          />
        ))}
      </svg>

      {hoveredBucket !== null && (
        <div
          className="chart-tooltip"
          style={{ left: `${hoverLeftPct}%` }}
          aria-hidden="true"
        >
          <div className="chart-tooltip-title">
            {formatBucketLabel(buckets[hoveredBucket], grain, 'full')}
            {series.some((s) => s.partialFlags?.[hoveredBucket]) && (
              <span className="chart-tooltip-partial"> (in progress)</span>
            )}
          </div>
          {allNullBuckets[hoveredBucket] ? (
            <div className="chart-tooltip-empty">{notRecordedLabel}</div>
          ) : (
            <ul className="chart-tooltip-list">
              {series.map((s) => {
                const val = s.values[hoveredBucket];
                if (val === null || val === undefined || val === 0) return null;
                const hatch = s.hatchValues?.[hoveredBucket] ?? 0;
                return (
                  <li key={s.key} className="chart-tooltip-row">
                    <span className="chart-legend-swatch" style={{ backgroundColor: s.color }} />
                    <span className="chart-tooltip-name">{s.label}</span>
                    <span className="chart-tooltip-value">
                      {valueFormat(val)}
                      {hatch > 0 ? ` (${valueFormat(hatch)} unk.)` : ''}
                    </span>
                  </li>
                );
              })}
              {bucketTotals[hoveredBucket] === 0 && (
                <li className="chart-tooltip-row">
                  <span className="chart-tooltip-name">Total</span>
                  <span className="chart-tooltip-value">{valueFormat(0)}</span>
                </li>
              )}
              {overlayLine && (
                <li className="chart-tooltip-row">
                  <span className="chart-legend-line" style={{ backgroundColor: overlayLine.color }} />
                  <span className="chart-tooltip-name">{overlayLine.label}</span>
                  <span className="chart-tooltip-value">
                    {valueFormat(overlayLine.values[hoveredBucket] ?? 0)}
                  </span>
                </li>
              )}
            </ul>
          )}
        </div>
      )}

      {(series.length > 0 || overlayLine || hasNotRecorded || hasUnknownHatch) && (
        <ul className="chart-legend" aria-label="Chart legend">
          {series.map((s) => (
            <li key={s.key} className="chart-legend-item">
              <span className="chart-legend-swatch" style={{ backgroundColor: s.color }} aria-hidden="true" />
              <span>{s.label}</span>
            </li>
          ))}
          {overlayLine && (
            <li className="chart-legend-item">
              <span className="chart-legend-line" style={{ backgroundColor: overlayLine.color }} aria-hidden="true" />
              <span>{overlayLine.label}</span>
            </li>
          )}
          {hasUnknownHatch && (
            <li className="chart-legend-item">
              <span className="chart-legend-swatch chart-legend-hatch" aria-hidden="true" />
              <span>{unknownHatchLabel}</span>
            </li>
          )}
          {hasNotRecorded && (
            <li className="chart-legend-item">
              <span className="chart-legend-swatch chart-legend-not-recorded" aria-hidden="true" />
              <span>{notRecordedLabel}</span>
            </li>
          )}
        </ul>
      )}
    </div>
  );
};
