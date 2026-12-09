import React from 'react';
import {
  formatBucketLabel,
  type TelemetrySeriesGrain,
} from '../../utils/telemetryProjection';

const SERIES_COLORS = [
  'var(--chart-series-1)',
  'var(--chart-series-2)',
  'var(--chart-series-3)',
  'var(--chart-series-4)',
  'var(--chart-series-5)',
  'var(--chart-series-6)',
  'var(--chart-series-7)',
  'var(--chart-series-8)',
] as const;

export function colorForSeries(
  opts: { unstated?: boolean; folded?: boolean },
  index: number,
): string {
  if (opts.folded) return 'var(--chart-series-other)';
  if (opts.unstated) return 'var(--chart-series-unstated)';
  return SERIES_COLORS[index % SERIES_COLORS.length];
}

export function niceMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 1;
  const exponent = Math.floor(Math.log10(rawMax));
  const magnitude = Math.pow(10, exponent);
  const normalized = rawMax / magnitude;
  let step = 10;
  if (normalized <= 1) step = 1;
  else if (normalized <= 2) step = 2;
  else if (normalized <= 5) step = 5;
  return step * magnitude;
}

export function buildYTicks(maxValue: number, segments = 4): number[] {
  const ceiling = niceMax(maxValue);
  const ticks: number[] = [];
  for (let i = 0; i <= segments; i += 1) {
    ticks.push((ceiling * i) / segments);
  }
  return ticks;
}

export function pickXTicks(buckets: ReadonlyArray<string>, maxTicks = 6): number[] {
  const count = buckets.length;
  if (count === 0) return [];
  if (count <= maxTicks) return buckets.map((_, idx) => idx);
  const step = Math.ceil((count - 1) / (maxTicks - 1));
  const indices: number[] = [];
  for (let idx = 0; idx < count; idx += step) {
    indices.push(idx);
  }
  if (indices[indices.length - 1] !== count - 1) {
    if (count - 1 - indices[indices.length - 1] < Math.max(1, Math.floor(step / 2))) {
      indices[indices.length - 1] = count - 1;
    } else {
      indices.push(count - 1);
    }
  }
  return indices;
}

export function formatAxisCount(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    const scaled = value / 1_000_000;
    return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    const scaled = value / 1_000;
    return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}k`;
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export interface ChartMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

interface ChartGridAndAxesProps {
  margins: ChartMargins;
  yTicks: number[];
  yMax: number;
  buckets: ReadonlyArray<string>;
  grain: TelemetrySeriesGrain;
  formatY?: (value: number) => string;
}

export const ChartGridAndAxes: React.FC<ChartGridAndAxesProps> = ({
  margins,
  yTicks,
  yMax,
  buckets,
  grain,
  formatY = formatAxisCount,
}) => {
  const plotWidth = margins.width - margins.left - margins.right;
  const plotHeight = margins.height - margins.top - margins.bottom;
  const safeMax = yMax > 0 ? yMax : 1;
  const xTickIndices = pickXTicks(buckets, 6);
  const slotWidth = buckets.length > 0 ? plotWidth / buckets.length : plotWidth;

  return (
    <g aria-hidden="true">
      {yTicks.map((tick) => {
        const ratio = Math.min(1, Math.max(0, tick / safeMax));
        const y = margins.top + plotHeight - ratio * plotHeight;
        const isBaseline = tick === 0;
        return (
          <g key={tick}>
            <line
              x1={margins.left}
              x2={margins.left + plotWidth}
              y1={y}
              y2={y}
              className={isBaseline ? 'chart-axis-baseline' : 'chart-grid-line'}
            />
            <text
              x={margins.left - 8}
              y={y + 4}
              textAnchor="end"
              className="chart-axis-label"
            >
              {formatY(tick)}
            </text>
          </g>
        );
      })}
      {xTickIndices.map((idx) => {
        const x = margins.left + idx * slotWidth + slotWidth / 2;
        return (
          <text
            key={buckets[idx]}
            x={x}
            y={margins.top + plotHeight + 18}
            textAnchor="middle"
            className="chart-axis-label"
          >
            {formatBucketLabel(buckets[idx], grain, 'short')}
          </text>
        );
      })}
    </g>
  );
};
