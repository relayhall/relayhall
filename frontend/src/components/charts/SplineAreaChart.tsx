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
import type { OverlayLineSeries, StackedSeriesItem } from './StackedBars';
import './charts.css';

export type SplineChartMode = 'line' | 'area';

export interface SplineAreaChartProps {
  buckets: ReadonlyArray<string>;
  grain: TelemetrySeriesGrain;
  series: ReadonlyArray<StackedSeriesItem>;
  overlayLine?: OverlayLineSeries;
  ariaLabel: string;
  mode?: SplineChartMode;
  yFormat?: (value: number) => string;
  valueFormat?: (value: number) => string;
  unknownHatchLabel?: string;
  notRecordedLabel?: string;
  /** Controlled hover index for synchronized crosshairs across Trends charts. */
  hoveredIndex?: number | null;
  onHoverIndexChange?: (index: number | null) => void;
  /** Controlled isolated series key; clicking a legend chip toggles isolation. */
  isolatedKey?: string | null;
  onToggleIsolate?: (key: string) => void;
}

export interface SplinePoint {
  index: number;
  x: number;
  y: number;
  yBase: number;
  value: number;
  partial: boolean;
}

const CHART_WIDTH = 720;
const CHART_HEIGHT = 248;
const MARGINS: ChartMargins = {
  top: 16,
  right: 18,
  bottom: 28,
  left: 54,
  width: CHART_WIDTH,
  height: CHART_HEIGHT,
};

export interface SplineSegment {
  p0: { x: number; y: number };
  c1: { x: number; y: number };
  c2: { x: number; y: number };
  p1: { x: number; y: number };
}

/**
 * Fritsch-Carlson monotone cubic Hermite spline segments across contiguous points.
 * Never overshoots local extrema or dips below the baseline.
 */
export function computeMonotoneSplineSegments(
  points: ReadonlyArray<{ x: number; y: number }>,
): SplineSegment[] {
  const n = points.length;
  if (n < 2) return [];
  if (n === 2) {
    const p0 = points[0];
    const p1 = points[1];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    return [
      {
        p0,
        c1: { x: p0.x + dx / 3, y: p0.y + dy / 3 },
        c2: { x: p1.x - dx / 3, y: p1.y - dy / 3 },
        p1,
      },
    ];
  }

  const dx: number[] = [];
  const dy: number[] = [];
  const secants: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const h = points[i + 1].x - points[i].x;
    const d = points[i + 1].y - points[i].y;
    dx.push(h);
    dy.push(d);
    secants.push(h !== 0 ? d / h : 0);
  }

  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = secants[0];
  tangents[n - 1] = secants[n - 2];

  for (let i = 1; i < n - 1; i += 1) {
    if (secants[i - 1] * secants[i] <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tangents[i] = (w1 + w2) / (w1 / secants[i - 1] + w2 / secants[i]);
    }
  }

  // Clamp tangents to preserve monotonicity on steep transitions.
  for (let i = 0; i < n - 1; i += 1) {
    if (secants[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const alpha = tangents[i] / secants[i];
      const beta = tangents[i + 1] / secants[i];
      const hypot = Math.hypot(alpha, beta);
      if (hypot > 3) {
        const scale = 3 / hypot;
        tangents[i] = scale * alpha * secants[i];
        tangents[i + 1] = scale * beta * secants[i];
      }
    }
  }

  const segments: SplineSegment[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const step = dx[i] / 3;
    segments.push({
      p0: points[i],
      c1: { x: points[i].x + step, y: points[i].y + tangents[i] * step },
      c2: { x: points[i + 1].x - step, y: points[i + 1].y - tangents[i + 1] * step },
      p1: points[i + 1],
    });
  }
  return segments;
}

function formatSplineSegmentsForward(segments: ReadonlyArray<SplineSegment>): string {
  if (segments.length === 0) return '';
  let path = `M ${segments[0].p0.x.toFixed(1)} ${segments[0].p0.y.toFixed(1)}`;
  for (const s of segments) {
    path += ` C ${s.c1.x.toFixed(1)} ${s.c1.y.toFixed(1)}, ${s.c2.x.toFixed(1)} ${s.c2.y.toFixed(1)}, ${s.p1.x.toFixed(1)} ${s.p1.y.toFixed(1)}`;
  }
  return path;
}

function formatSplineSegmentsReversed(segments: ReadonlyArray<SplineSegment>): string {
  if (segments.length === 0) return '';
  const tail = segments[segments.length - 1].p1;
  let path = `L ${tail.x.toFixed(1)} ${tail.y.toFixed(1)}`;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const s = segments[i];
    path += ` C ${s.c2.x.toFixed(1)} ${s.c2.y.toFixed(1)}, ${s.c1.x.toFixed(1)} ${s.c1.y.toFixed(1)}, ${s.p0.x.toFixed(1)} ${s.p0.y.toFixed(1)}`;
  }
  return path;
}

/**
 * Clamp stacked upper spline segments so their control points never cross below
 * the previous band's upper curve (SVG y increases downward), preventing inverted
 * slivers when a series is zero on one or both ends of a slope.
 */
function clampStackedSegmentsAbove(
  topSegments: ReadonlyArray<SplineSegment>,
  lowerSegments: ReadonlyArray<SplineSegment>,
): SplineSegment[] {
  return topSegments.map((seg, idx) => {
    const low = lowerSegments[idx];
    if (!low) return seg;
    const zeroThickness =
      Math.abs(seg.p0.y - low.p0.y) < 1e-6 && Math.abs(seg.p1.y - low.p1.y) < 1e-6;
    if (zeroThickness) {
      return {
        p0: seg.p0,
        c1: { x: seg.c1.x, y: low.c1.y },
        c2: { x: seg.c2.x, y: low.c2.y },
        p1: seg.p1,
      };
    }
    return {
      p0: seg.p0,
      c1: { x: seg.c1.x, y: Math.min(seg.c1.y, low.c1.y) },
      c2: { x: seg.c2.x, y: Math.min(seg.c2.y, low.c2.y) },
      p1: seg.p1,
    };
  });
}

export function buildMonotoneSplinePath(points: ReadonlyArray<{ x: number; y: number }>): string {
  const n = points.length;
  if (n === 0) return '';
  if (n === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  if (n === 2) {
    return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)} L ${points[1].x.toFixed(1)} ${points[1].y.toFixed(1)}`;
  }
  return formatSplineSegmentsForward(computeMonotoneSplineSegments(points));
}

function buildClosedBandPathFromSegments(
  topPoints: ReadonlyArray<{ x: number; y: number }>,
  topSegments: ReadonlyArray<SplineSegment>,
  bottomPoints: ReadonlyArray<{ x: number; y: number }>,
  bottomSegments: ReadonlyArray<SplineSegment> | null,
): string {
  if (topPoints.length === 0) return '';
  if (topPoints.length === 1) {
    const p = topPoints[0];
    const b = bottomPoints[0];
    return `M ${(p.x - 4).toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 4).toFixed(1)} ${p.y.toFixed(1)} L ${(b.x + 4).toFixed(1)} ${b.y.toFixed(1)} L ${(b.x - 4).toFixed(1)} ${b.y.toFixed(1)} Z`;
  }
  const topCurve = formatSplineSegmentsForward(topSegments);
  if (bottomSegments && bottomSegments.length === topSegments.length) {
    return `${topCurve} ${formatSplineSegmentsReversed(bottomSegments)} Z`;
  }
  const lastBottom = bottomPoints[bottomPoints.length - 1];
  const firstBottom = bottomPoints[0];
  return `${topCurve} L ${lastBottom.x.toFixed(1)} ${lastBottom.y.toFixed(1)} L ${firstBottom.x.toFixed(1)} ${firstBottom.y.toFixed(1)} Z`;
}

function splitRuns(points: ReadonlyArray<SplinePoint | null>): SplinePoint[][] {
  const runs: SplinePoint[][] = [];
  let current: SplinePoint[] = [];
  for (const pt of points) {
    if (pt === null) {
      if (current.length > 0) {
        runs.push(current);
        current = [];
      }
    } else {
      current.push(pt);
    }
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/**
 * Split a stacked run's visible stroke into contiguous sub-runs containing ONLY
 * segments where at least one endpoint has `value > 0`, so zero-thickness
 * stretches never overdraw the stroke of active bands beneath them.
 */
function splitPositiveStrokeSubRuns(
  run: ReadonlyArray<SplinePoint>,
  topSegments: ReadonlyArray<SplineSegment>,
): Array<{ points: SplinePoint[]; segments: SplineSegment[] }> {
  if (run.length === 0) return [];
  if (run.length === 1) {
    return run[0].value > 0 ? [{ points: [run[0]], segments: [] }] : [];
  }
  const subRuns: Array<{ points: SplinePoint[]; segments: SplineSegment[] }> = [];
  let currentPoints: SplinePoint[] = [];
  let currentSegs: SplineSegment[] = [];
  for (let i = 0; i < run.length - 1; i += 1) {
    const a = run[i];
    const b = run[i + 1];
    const seg = topSegments[i];
    if (seg && (a.value > 0 || b.value > 0)) {
      if (currentPoints.length === 0) currentPoints.push(a);
      currentPoints.push(b);
      currentSegs.push(seg);
    } else if (currentPoints.length > 0) {
      subRuns.push({ points: currentPoints, segments: currentSegs });
      currentPoints = [];
      currentSegs = [];
    }
  }
  if (currentPoints.length > 0) {
    subRuns.push({ points: currentPoints, segments: currentSegs });
  }
  return subRuns;
}

export const SplineAreaChart: React.FC<SplineAreaChartProps> = ({
  buckets,
  grain,
  series,
  overlayLine,
  ariaLabel,
  mode = 'line',
  yFormat = formatAxisCount,
  valueFormat = formatCount,
  unknownHatchLabel = 'Unknown convention (subset)',
  notRecordedLabel = 'Not recorded',
  hoveredIndex: controlledHover,
  onHoverIndexChange,
  isolatedKey: controlledIsolated,
  onToggleIsolate,
}) => {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const hatchPatternId = `chart-hatch-${safeId}`;

  const [internalHover, setInternalHover] = useState<number | null>(null);
  const [internalIsolated, setInternalIsolated] = useState<string | null>(null);

  const hoverIndex = controlledHover !== undefined ? controlledHover : internalHover;
  const setHoverIndex = (next: number | null) => {
    if (onHoverIndexChange) onHoverIndexChange(next);
    else setInternalHover(next);
  };

  const isolatedKey = controlledIsolated !== undefined ? controlledIsolated : internalIsolated;
  const handleToggleIsolate = (key: string) => {
    if (onToggleIsolate) onToggleIsolate(key);
    else setInternalIsolated((prev) => (prev === key ? null : key));
  };

  const plotWidth = MARGINS.width - MARGINS.left - MARGINS.right;
  const plotHeight = MARGINS.height - MARGINS.top - MARGINS.bottom;
  const baselineY = MARGINS.top + plotHeight;

  const hasIsolatedSeries = Boolean(
    isolatedKey && series.some((entry) => entry.key === isolatedKey),
  );

  const activeSeries = useMemo(() => {
    if (!hasIsolatedSeries || !isolatedKey) return series;
    return series.filter((entry) => entry.key === isolatedKey);
  }, [series, isolatedKey, hasIsolatedSeries]);

  const {
    bucketTotals,
    allNullBuckets,
    nullRuns,
    hasNotRecorded,
    hasUnknownHatch,
    yTicks,
    yMax,
    newestPartialBucket,
  } = useMemo(() => {
    const totals: number[] = [];
    const nulls: boolean[] = [];
    let rawMax = 0;
    let foundNotRecorded = false;
    let foundUnknown = false;
    let lastPartial = -1;

    for (let b = 0; b < buckets.length; b += 1) {
      let sum = 0;
      let seriesMax = 0;
      let anyNonNull = false;
      let anyPartial = false;
      for (const s of activeSeries) {
        const val = s.values[b];
        if (val !== null && val !== undefined) {
          anyNonNull = true;
          if (val > 0) {
            sum += val;
            if (val > seriesMax) seriesMax = val;
          }
        }
        const hatch = s.hatchValues?.[b] ?? 0;
        if (hatch > 0) foundUnknown = true;
        if (s.partialFlags?.[b]) anyPartial = true;
      }
      if (!anyNonNull && activeSeries.length > 0) foundNotRecorded = true;
      if (anyPartial && anyNonNull) lastPartial = b;
      const isAllNull = activeSeries.length > 0 ? !anyNonNull : false;
      nulls.push(isAllNull);
      totals.push(sum);
      const bucketPeak = mode === 'area' ? sum : seriesMax;
      if (bucketPeak > rawMax) rawMax = bucketPeak;
      if (overlayLine && !hasIsolatedSeries) {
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
      newestPartialBucket: lastPartial,
    };
  }, [buckets, activeSeries, overlayLine, mode, hasIsolatedSeries]);

  const slotWidth = buckets.length > 0 ? plotWidth / buckets.length : plotWidth;
  const xForBucket = (b: number) => MARGINS.left + b * slotWidth + slotWidth / 2;
  const yForValue = (val: number) => baselineY - (Math.max(0, val) / yMax) * plotHeight;

  const renderedSeries = useMemo(() => {
    const cumulative = new Array<number>(buckets.length).fill(0);
    let prevRunSegmentsByKey = new Map<string, SplineSegment[]>();

    return activeSeries.map((s) => {
      const points: Array<SplinePoint | null> = [];
      const basePoints: Array<{ x: number; y: number } | null> = [];
      const hatchPoints: Array<SplinePoint | null> = [];
      let hasAnyHatch = false;

      for (let b = 0; b < buckets.length; b += 1) {
        const raw = s.values[b];
        if (raw === null || raw === undefined || allNullBuckets[b]) {
          points.push(null);
          basePoints.push(null);
          hatchPoints.push(null);
          continue;
        }
        const value = Math.max(0, raw);
        const baseVal = mode === 'area' ? cumulative[b] : 0;
        const topVal = baseVal + value;
        if (mode === 'area') cumulative[b] = topVal;

        const x = xForBucket(b);
        const y = yForValue(topVal);
        const yBase = yForValue(baseVal);
        points.push({ index: b, x, y, yBase, value, partial: Boolean(s.partialFlags?.[b]) });
        basePoints.push({ x, y: yBase });

        const hatchRaw = Math.min(value, Math.max(0, s.hatchValues?.[b] ?? 0));
        if (hatchRaw > 0) hasAnyHatch = true;
        hatchPoints.push({
          index: b,
          x,
          y: yForValue(baseVal + hatchRaw),
          yBase,
          value: hatchRaw,
          partial: Boolean(s.partialFlags?.[b]),
        });
      }

      const runs = splitRuns(points);
      const baseRuns = runs.map((run) =>
        run.map((pt) => basePoints[pt.index] ?? { x: pt.x, y: baselineY }),
      );
      const hatchRuns = hasAnyHatch
        ? runs.map((run) => run.map((pt) => hatchPoints[pt.index] ?? { x: pt.x, y: pt.yBase }))
        : [];

      const nextRunSegmentsByKey = new Map<string, SplineSegment[]>();
      const topSegmentsPerRun: SplineSegment[][] = [];
      const lowerSegmentsPerRun: Array<SplineSegment[] | null> = [];
      const hatchSegmentsPerRun: SplineSegment[][] = [];

      runs.forEach((run, rIdx) => {
        const runKey = run.map((pt) => pt.index).join(',');
        const lowerSegs =
          mode === 'area' ? (prevRunSegmentsByKey.get(runKey) ?? null) : null;
        const rawTopSegs = computeMonotoneSplineSegments(run);
        const topSegs = lowerSegs
          ? clampStackedSegmentsAbove(rawTopSegs, lowerSegs)
          : rawTopSegs;
        topSegmentsPerRun.push(topSegs);
        lowerSegmentsPerRun.push(lowerSegs);
        if (mode === 'area' && topSegs.length > 0) {
          nextRunSegmentsByKey.set(runKey, topSegs);
        }
        if (hasAnyHatch && hatchRuns[rIdx]) {
          const rawHatchSegs = computeMonotoneSplineSegments(hatchRuns[rIdx]);
          const clampedHatchSegs = lowerSegs
            ? clampStackedSegmentsAbove(rawHatchSegs, lowerSegs)
            : rawHatchSegs;
          hatchSegmentsPerRun.push(clampedHatchSegs);
        }
      });

      if (mode === 'area') {
        prevRunSegmentsByKey = nextRunSegmentsByKey;
      }

      return {
        item: s,
        points,
        runs,
        baseRuns,
        hatchRuns,
        topSegmentsPerRun,
        lowerSegmentsPerRun,
        hatchSegmentsPerRun,
        hasAnyHatch,
      };
    });
  }, [activeSeries, buckets, allNullBuckets, mode, baselineY, slotWidth, plotHeight, yMax]);

  const overlayRuns = useMemo(() => {
    if (!overlayLine || hasIsolatedSeries || buckets.length === 0) return [];
    const pts: Array<SplinePoint | null> = buckets.map((_, b) => {
      if (allNullBuckets[b]) return null;
      const val = Math.max(0, overlayLine.values[b] ?? 0);
      return {
        index: b,
        x: xForBucket(b),
        y: yForValue(val),
        yBase: baselineY,
        value: val,
        partial: false,
      };
    });
    return splitRuns(pts);
  }, [overlayLine, isolatedKey, buckets, allNullBuckets, slotWidth, plotHeight, yMax, baselineY]);

  const hoveredBucket =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < buckets.length ? hoverIndex : null;

  const hoverLeftPct =
    hoveredBucket !== null && buckets.length > 0
      ? Math.min(82, Math.max(18, (xForBucket(hoveredBucket) / CHART_WIDTH) * 100))
      : 50;

  const handleCanvasKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (buckets.length === 0) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setHoverIndex(hoveredBucket === null ? 0 : Math.min(buckets.length - 1, hoveredBucket + 1));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setHoverIndex(hoveredBucket === null ? buckets.length - 1 : Math.max(0, hoveredBucket - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHoverIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setHoverIndex(buckets.length - 1);
    } else if (event.key === 'Escape' && hoveredBucket !== null) {
      event.preventDefault();
      setHoverIndex(null);
    }
  };

  return (
    <div className="chart-svg-region">
      <div
        className="chart-canvas-focus"
        tabIndex={buckets.length > 0 ? 0 : undefined}
        role={buckets.length > 0 ? 'group' : undefined}
        aria-label={buckets.length > 0 ? `${ariaLabel} — use Left or Right arrow keys to move crosshair` : undefined}
        onMouseLeave={() => setHoverIndex(null)}
        onFocus={() => {
          if (hoverIndex === null && buckets.length > 0) setHoverIndex(0);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setHoverIndex(null);
          }
        }}
        onKeyDown={handleCanvasKeyDown}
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
          {activeSeries.map((s) => {
            const gradId = `chart-grad-${safeId}-${s.key.replace(/[^a-zA-Z0-9_-]/g, '')}`;
            return (
              <linearGradient key={gradId} id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="0%"
                  stopColor={s.color}
                  stopOpacity={mode === 'area' ? 0.56 : isolatedKey === s.key ? 0.36 : 0.26}
                />
                <stop
                  offset="100%"
                  stopColor={s.color}
                  stopOpacity={mode === 'area' ? 0.14 : 0.02}
                />
              </linearGradient>
            );
          })}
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

        {renderedSeries.map(({
          item,
          runs,
          baseRuns,
          hatchRuns,
          topSegmentsPerRun,
          lowerSegmentsPerRun,
          hatchSegmentsPerRun,
          hasAnyHatch,
        }) => {
          const gradId = `chart-grad-${safeId}-${item.key.replace(/[^a-zA-Z0-9_-]/g, '')}`;
          const hideZeroInStackedArea = mode === 'area' && !hasIsolatedSeries;
          return (
            <g key={item.key} data-series-key={item.key}>
              {runs.map((run, rIdx) => {
                // Skip zero-only runs in non-isolated stacked area mode so empty
                // series never draw phantom slivers or paint over lower strokes.
                if (hideZeroInStackedArea && run.every((pt) => pt.value === 0)) {
                  return null;
                }
                const base = baseRuns[rIdx];
                const topSegs = topSegmentsPerRun[rIdx] ?? [];
                const lowerSegs = lowerSegmentsPerRun[rIdx] ?? null;
                const areaPath = buildClosedBandPathFromSegments(run, topSegs, base, lowerSegs);
                const strokeSubRuns = hideZeroInStackedArea
                  ? splitPositiveStrokeSubRuns(run, topSegs)
                  : [{ points: run, segments: topSegs }];
                return (
                  <g key={`${item.key}-run-${rIdx}`}>
                    <path
                      d={areaPath}
                      fill={`url(#${gradId})`}
                      data-series-area={item.key}
                      className="chart-spline-area"
                    />
                    {hasAnyHatch && hatchRuns[rIdx] && (
                      <path
                        d={buildClosedBandPathFromSegments(
                          hatchRuns[rIdx],
                          hatchSegmentsPerRun[rIdx] ?? [],
                          base,
                          lowerSegs,
                        )}
                        fill={`url(#${hatchPatternId})`}
                        data-hatch-series={item.key}
                        className="chart-spline-hatch"
                      />
                    )}
                    {strokeSubRuns.map((subRun, sIdx) => {
                      if (subRun.points.length > 1) {
                        const strokePath =
                          subRun.points.length === 2 && !lowerSegs
                            ? `M ${subRun.points[0].x.toFixed(1)} ${subRun.points[0].y.toFixed(1)} L ${subRun.points[1].x.toFixed(1)} ${subRun.points[1].y.toFixed(1)}`
                            : formatSplineSegmentsForward(subRun.segments);
                        return (
                          <path
                            key={`${item.key}-stroke-${rIdx}-${sIdx}`}
                            d={strokePath}
                            fill="none"
                            stroke={item.color}
                            pathLength={1}
                            data-series-stroke={item.key}
                            className="chart-spline-stroke"
                          />
                        );
                      }
                      return (
                        <circle
                          key={`${item.key}-dot-${rIdx}-${sIdx}`}
                          cx={subRun.points[0].x}
                          cy={subRun.points[0].y}
                          r={4}
                          fill={item.color}
                          className="chart-spline-dot"
                        />
                      );
                    })}
                  </g>
                );
              })}

              {newestPartialBucket >= 0 && (() => {
                const pt = runs
                  .flatMap((r) => r)
                  .find((p) => p.index === newestPartialBucket);
                if (!pt || (hideZeroInStackedArea && pt.value === 0)) return null;
                return (
                  <g className="chart-live-indicator" data-live-bucket={buckets[pt.index]}>
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={7}
                      stroke={item.color}
                      fill="none"
                      className="chart-live-pulse-ring"
                    />
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={3.5}
                      fill={item.color}
                      className="chart-live-dot"
                    />
                  </g>
                );
              })()}
            </g>
          );
        })}

        {overlayRuns.length > 0 && overlayLine && (
          <g>
            {overlayRuns.map((run, rIdx) => (
              <path
                key={`overlay-${rIdx}`}
                d={buildMonotoneSplinePath(run)}
                fill="none"
                stroke={overlayLine.color}
                pathLength={1}
                className="chart-overlay-line chart-spline-stroke"
              />
            ))}
            {overlayRuns.flatMap((r) => r).map((pt) => (
              <circle
                key={`overlay-dot-${pt.index}`}
                cx={pt.x}
                cy={pt.y}
                r={hoveredBucket === pt.index ? 4 : 2.5}
                fill={overlayLine.color}
                className="chart-overlay-dot"
              />
            ))}
          </g>
        )}

        {hoveredBucket !== null && (
          <g className="chart-crosshair-group" aria-hidden="true">
            <line
              x1={xForBucket(hoveredBucket)}
              x2={xForBucket(hoveredBucket)}
              y1={MARGINS.top}
              y2={baselineY}
              className="chart-crosshair-line"
            />
            {renderedSeries.map(({ item, points }) => {
              const pt = points[hoveredBucket];
              if (!pt || (mode === 'area' && !hasIsolatedSeries && pt.value === 0)) return null;
              return (
                <circle
                  key={`crosshair-dot-${item.key}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={4.5}
                  fill={item.color}
                  className="chart-crosshair-dot"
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
            {activeSeries.some((s) => s.partialFlags?.[hoveredBucket]) && (
              <span className="chart-tooltip-partial"> (in progress)</span>
            )}
          </div>
          {allNullBuckets[hoveredBucket] ? (
            <div className="chart-tooltip-empty">{notRecordedLabel}</div>
          ) : (
            <ul className="chart-tooltip-list">
              {activeSeries.map((s) => {
                const val = s.values[hoveredBucket];
                if (val === null || val === undefined) return null;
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
              {overlayLine && !hasIsolatedSeries && (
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
      </div>

      {(series.length > 0 || overlayLine || hasNotRecorded || hasUnknownHatch) && (
        <ul className="chart-legend" aria-label="Chart legend">
          {series.map((s) => {
            const isIsolated = hasIsolatedSeries && isolatedKey === s.key;
            const isDimmed = Boolean(hasIsolatedSeries && isolatedKey !== s.key);
            return (
              <li key={s.key} className="chart-legend-item">
                {series.length > 1 ? (
                  <button
                    type="button"
                    aria-pressed={isIsolated}
                    onClick={() => handleToggleIsolate(s.key)}
                    className={`chart-legend-chip${isIsolated ? ' chart-legend-chip--active' : ''}${isDimmed ? ' chart-legend-chip--dimmed' : ''}`}
                    title={isIsolated ? `Show all series (currently isolating ${s.label})` : `Isolate ${s.label}`}
                  >
                    <span className="chart-legend-swatch" style={{ backgroundColor: s.color }} aria-hidden="true" />
                    <span>{s.label}</span>
                  </button>
                ) : (
                  <>
                    <span className="chart-legend-swatch" style={{ backgroundColor: s.color }} aria-hidden="true" />
                    <span>{s.label}</span>
                  </>
                )}
              </li>
            );
          })}
          {overlayLine && !hasIsolatedSeries && (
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
