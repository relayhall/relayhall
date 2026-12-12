import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, TrendingUp, X } from 'lucide-react';
import { formatDate } from '../../utils/dateFormat';
import { HelpTip } from '../ui/HelpTip';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import {
  detectImportEvents,
  formatCount,
  normalizeGrowthSeries,
  type DetectedImportEvent,
  type GrowthBucket,
  type GrowthFacetItem,
  type GrowthQueryParams,
  type KnowledgeGrowthSeries,
} from './knowledgeOverview';

export interface KnowledgeOverviewGrowthCardProps {
  growth: KnowledgeGrowthSeries;
  audience: 'estate' | 'own';
  query: GrowthQueryParams;
  loading: boolean;
  onQueryChange: (next: GrowthQueryParams) => void;
  title?: string;
  noteTypeLabel?: string;
}

type ChartMode = 'cumulative' | 'new';
type BreakdownTab = 'compartments' | 'noteTypes' | 'authors';
type SortColumn = 'total' | 'window' | 'name';
type SortDir = 'asc' | 'desc';

const TOP_ROW_LIMIT = 8;

const MODE_OPTIONS: Array<SegmentedOption<ChartMode>> = [
  { value: 'cumulative', label: 'Cumulative' },
  { value: 'new', label: 'New' },
];

const WINDOW_OPTIONS: Array<SegmentedOption<'30' | '90' | '365'>> = [
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: '365', label: '1y' },
];

const buildBreakdownOptions = (noteTypeLabel: string): Array<SegmentedOption<BreakdownTab>> => [
  { value: 'compartments', label: 'Project' },
  { value: 'noteTypes', label: noteTypeLabel },
  { value: 'authors', label: 'Author' },
];

function windowLabel(days: number): string {
  if (days === 365) return '1y';
  return `${days}d`;
}

function defaultGranularityForWindow(windowDays: 30 | 90 | 365): 'day' | 'week' {
  return windowDays === 30 ? 'day' : 'week';
}

function formatGrowthAxisDate(raw: string | undefined): string {
  const safe = raw ?? '';
  const parsed = Date.parse(safe);
  if (Number.isFinite(parsed)) {
    return formatDate(parsed, safe.slice(0, 10));
  }
  return safe.slice(0, 10);
}

function niceAxisMax(maxVal: number): number {
  if (maxVal <= 0) return 10;
  if (maxVal <= 10) return Math.ceil(maxVal);
  const mag = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const scaled = maxVal / mag;
  if (scaled <= 1.2) return Math.ceil(1.2 * mag);
  if (scaled <= 1.5) return Math.ceil(1.5 * mag);
  if (scaled <= 2) return 2 * mag;
  if (scaled <= 4) return 4 * mag;
  if (scaled <= 6) return 6 * mag;
  return 10 * mag;
}

function GrowthSvgChart({
  buckets,
  mode,
  windowDays,
  importEvents,
  activeIndex,
  onSelectIndex,
  chartWidth,
}: {
  buckets: GrowthBucket[];
  mode: ChartMode;
  windowDays: number;
  importEvents: readonly DetectedImportEvent[];
  activeIndex: number | null;
  onSelectIndex: (idx: number | null) => void;
  chartWidth: number;
}) {
  if (!buckets.length) {
    return (
      <p className="knowledge-overview-card-note">
        No knowledge additions recorded in this scope and window.
      </p>
    );
  }

  const W = Math.max(360, Math.min(920, Math.round(chartWidth)));
  const H = W < 520 ? 190 : 240;
  const padL = W < 520 ? 48 : 58;
  const padR = 16;
  const padT = 28;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rawMax = mode === 'cumulative'
    ? Math.max(1, ...buckets.map((b) => b.cumulativeTotal))
    : Math.max(1, ...buckets.map((b) => b.newTotal));
  const maxVal = niceAxisMax(rawMax);

  const yAt = (val: number) => padT + plotH - (Math.max(0, val) / maxVal) * plotH;
  const xAt = (idx: number) => (
    buckets.length === 1
      ? padL + plotW / 2
      : padL + (idx / (buckets.length - 1)) * plotW
  );

  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const maxLabels = W < 520 ? 3 : 5;
  const labelIndices = buckets.length <= maxLabels
    ? buckets.map((_, i) => i)
    : maxLabels === 3
      ? [0, Math.floor((buckets.length - 1) * 0.5), buckets.length - 1]
      : [
          0,
          Math.floor((buckets.length - 1) * 0.25),
          Math.floor((buckets.length - 1) * 0.5),
          Math.floor((buckets.length - 1) * 0.75),
          buckets.length - 1,
        ];
  const uniqueLabelIndices = [...new Set(labelIndices)];

  const totalLinePoints = buckets.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.cumulativeTotal).toFixed(1)}`).join(' ');
  const areaPoints = `${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${totalLinePoints} ${xAt(buckets.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)}`;

  const slotW = plotW / Math.max(1, buckets.length);
  const barW = Math.max(4, Math.min(28, slotW * 0.64));
  const barXAt = (idx: number) => padL + idx * slotW + (slotW - barW) / 2;

  const last = buckets[buckets.length - 1];
  const periodSumTotal = buckets.reduce((sum, b) => sum + b.newTotal, 0);
  const importIndexSet = new Set(importEvents.map((ev) => ev.index));

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="knowledge-overview-chart knowledge-overview-chart--wide"
      role="img"
      aria-label={`Knowledge growth ${mode} chart over ${windowLabel(windowDays)}: latest ${last.cumulativeTotal} total items, ${periodSumTotal} added in window`}
      onMouseLeave={() => onSelectIndex(null)}
    >
      {ticks.map((frac) => {
        const y = padT + plotH * (1 - frac);
        const tickVal = Math.round(maxVal * frac);
        return (
          <g key={frac}>
            <line x1={padL} y1={y} x2={W - padR} y2={y} className="knowledge-overview-chart-grid" />
            <text x={padL - 8} y={y + 4} textAnchor="end" className="knowledge-overview-chart-axis">
              {formatCount(tickVal)}
            </text>
          </g>
        );
      })}

      {uniqueLabelIndices.map((idx) => {
        const x = mode === 'cumulative' ? xAt(idx) : barXAt(idx) + barW / 2;
        const anchor = idx === 0 ? 'start' : idx === buckets.length - 1 ? 'end' : 'middle';
        return (
          <text
            key={idx}
            x={x}
            y={H - 8}
            textAnchor={anchor}
            className="knowledge-overview-chart-axis"
          >
            {formatGrowthAxisDate(buckets[idx].bucketStart)}
          </text>
        );
      })}

      {importEvents.map((ev) => {
        const markerX = mode === 'cumulative' ? xAt(ev.index) : barXAt(ev.index) + barW / 2;
        const clampedLabelX = Math.max(padL + 64, Math.min(W - padR - 64, markerX));
        return (
          <g key={`import-${ev.index}`}>
            <line
              x1={markerX}
              y1={padT - 2}
              x2={markerX}
              y2={padT + plotH}
              className="knowledge-overview-import-line"
            />
            <rect
              x={clampedLabelX - 62}
              y={3}
              width={124}
              height={18}
              rx={9}
              className="knowledge-overview-import-pill"
            />
            <text
              x={clampedLabelX}
              y={15}
              textAnchor="middle"
              className="knowledge-overview-import-text"
            >
              {`Import (+${formatCount(ev.added)})`}
            </text>
          </g>
        );
      })}

      {mode === 'cumulative' ? (
        <>
          <polygon points={areaPoints} className="knowledge-overview-growth-area" />
          <polyline points={totalLinePoints} className="knowledge-overview-growth-line-total" />
          {buckets.map((b, idx) => {
            const cx = xAt(idx);
            const cy = yAt(b.cumulativeTotal);
            const isActive = activeIndex === idx;
            const isImport = importIndexSet.has(idx);
            return (
              <g key={b.bucketStart}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={isActive ? 5.5 : isImport ? 4.5 : 3.2}
                  className={
                    isImport
                      ? 'knowledge-overview-growth-dot knowledge-overview-growth-dot--import'
                      : isActive
                        ? 'knowledge-overview-growth-dot knowledge-overview-growth-dot--active'
                        : 'knowledge-overview-growth-dot'
                  }
                />
                <rect
                  x={padL + idx * slotW}
                  y={padT}
                  width={Math.max(4, slotW)}
                  height={plotH}
                  className="knowledge-overview-growth-hit"
                  onMouseEnter={() => onSelectIndex(idx)}
                />
              </g>
            );
          })}
        </>
      ) : (
        buckets.map((b, idx) => {
          const x = barXAt(idx);
          const val = Math.max(0, b.newTotal);
          const barH = val > 0 ? Math.max(2, (val / maxVal) * plotH) : 0;
          const barY = padT + plotH - barH;
          const isActive = activeIndex === idx;
          const isImport = importIndexSet.has(idx);
          return (
            <g key={b.bucketStart}>
              {val > 0 && (
                <rect
                  x={x}
                  y={barY}
                  width={barW}
                  height={barH}
                  rx={2}
                  className={
                    isImport
                      ? 'knowledge-overview-growth-bar-import'
                      : isActive
                        ? 'knowledge-overview-growth-bar-notes knowledge-overview-growth-bar--active'
                        : 'knowledge-overview-growth-bar-notes'
                  }
                />
              )}
              <rect
                x={padL + idx * slotW}
                y={padT}
                width={Math.max(4, slotW)}
                height={plotH}
                className="knowledge-overview-growth-hit"
                onMouseEnter={() => onSelectIndex(idx)}
              />
            </g>
          );
        })
      )}

      <title>{`+${formatCount(periodSumTotal)} added in ${windowLabel(windowDays)}`}</title>
    </svg>
  );
}

export const KnowledgeOverviewGrowthCard: React.FC<KnowledgeOverviewGrowthCardProps> = ({
  growth: rawGrowth,
  audience,
  query,
  loading,
  onQueryChange,
  title = 'Knowledge growth',
  noteTypeLabel = 'Type',
}) => {
  const growth = useMemo(() => normalizeGrowthSeries(rawGrowth), [rawGrowth]);
  const [mode, setMode] = useState<ChartMode>('cumulative');
  const [breakdownBy, setBreakdownBy] = useState<BreakdownTab>('compartments');
  const [sortCol, setSortCol] = useState<SortColumn>('total');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [showAllRows, setShowAllRows] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [chartWidth, setChartWidth] = useState<number>(840);
  const chartPaneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = chartPaneRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 120) setChartWidth(Math.round(w));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveWindow = String(query.windowDays ?? growth.windowDays ?? 90) as '30' | '90' | '365';
  const facets = growth.facets ?? { compartments: [], noteTypes: [], authors: [] };

  const rawRows: GrowthFacetItem[] = useMemo(() => {
    if (breakdownBy === 'compartments') return facets.compartments;
    if (breakdownBy === 'noteTypes') return facets.noteTypes;
    return facets.authors;
  }, [facets, breakdownBy]);

  const hasWindowDeltas = useMemo(
    () => rawRows.some((r) => typeof r.windowNewCount === 'number' && Number.isFinite(r.windowNewCount)),
    [rawRows],
  );

  const sortedRows = useMemo(() => {
    const copy = [...rawRows];
    const dir = sortDir === 'asc' ? 1 : -1;
    copy.sort((a, b) => {
      if (sortCol === 'name') {
        const cmp = a.label.localeCompare(b.label);
        if (cmp !== 0) return cmp * dir;
      } else if (sortCol === 'window' && hasWindowDeltas) {
        const diff = (a.windowNewCount ?? -1) - (b.windowNewCount ?? -1);
        if (diff !== 0) return diff * dir;
      } else {
        const countDiff = a.count - b.count;
        if (countDiff !== 0) return countDiff * dir;
      }
      return a.label.localeCompare(b.label);
    });
    return copy;
  }, [rawRows, sortCol, sortDir, hasWindowDeltas]);

  const handleSortClick = (col: SortColumn) => {
    if (sortCol === col) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortCol(col);
      setSortDir(col === 'name' ? 'asc' : 'desc');
    }
  };

  const handleBreakdownChange = (nextTab: BreakdownTab) => {
    setBreakdownBy(nextTab);
    setShowAllRows(false);
    if (sortCol === 'window' && !hasWindowDeltas) {
      setSortCol('total');
      setSortDir('desc');
    }
  };

  const hasMoreThanTop = sortedRows.length > TOP_ROW_LIMIT;
  const visibleRows = useMemo(
    () => (showAllRows || !hasMoreThanTop ? sortedRows : sortedRows.slice(0, TOP_ROW_LIMIT)),
    [sortedRows, showAllRows, hasMoreThanTop],
  );

  const otherSummary = useMemo(() => {
    if (showAllRows || !hasMoreThanTop) return null;
    const rest = sortedRows.slice(TOP_ROW_LIMIT);
    const totalCount = rest.reduce((sum, item) => sum + item.count, 0);
    const windowSum = hasWindowDeltas
      ? rest.reduce((sum, item) => sum + (item.windowNewCount ?? 0), 0)
      : undefined;
    return {
      remainingCount: rest.length,
      totalCount,
      windowSum,
    };
  }, [sortedRows, showAllRows, hasMoreThanTop, hasWindowDeltas]);

  const activeFilterSummary = useMemo(() => {
    if (query.compartment) {
      const found = facets.compartments.find((c) => c.key === query.compartment);
      return { dimension: 'Project', label: found?.label ?? query.compartment };
    }
    if (query.noteType) {
      const found = facets.noteTypes.find((nt) => nt.key === query.noteType);
      return { dimension: noteTypeLabel, label: found?.label ?? query.noteType };
    }
    if (query.author) {
      const found = facets.authors.find((a) => a.key === query.author);
      return { dimension: 'Author', label: found?.label ?? query.author };
    }
    return null;
  }, [query.compartment, query.noteType, query.author, facets]);

  const lastBucket = growth.buckets[growth.buckets.length - 1];
  const windowAddedTotal = useMemo(
    () => growth.buckets.reduce((sum, b) => sum + b.newTotal, 0),
    [growth.buckets],
  );
  const windowAddedDocs = useMemo(
    () => growth.buckets.reduce((sum, b) => sum + b.newDocuments, 0),
    [growth.buckets],
  );
  const cumulativeTotalEnd = lastBucket?.cumulativeTotal ?? growth.priorBaselineTotal;
  const cumulativeDocsEnd = lastBucket?.cumulativeDocuments ?? 0;
  const cumulativeNotesOnlyEnd = Math.max(0, cumulativeTotalEnd - cumulativeDocsEnd);

  const importEvents = useMemo(
    () => detectImportEvents(growth.buckets, growth.priorBaselineTotal),
    [growth.buckets, growth.priorBaselineTotal],
  );

  const activeBucket = activeIndex !== null ? growth.buckets[activeIndex] ?? null : null;
  // Shown always (the latest bucket when nothing is hovered) so the card keeps its height under the pointer.
  const readoutBucket = activeBucket ?? growth.buckets[growth.buckets.length - 1] ?? null;

  const handleRowFilterClick = (item: GrowthFacetItem) => {
    const windowDays = query.windowDays ?? growth.windowDays;
    const granularity = query.granularity ?? defaultGranularityForWindow(windowDays);
    if (breakdownBy === 'compartments') {
      const next = query.compartment === item.key ? undefined : item.key;
      onQueryChange({ windowDays, granularity, ...(next ? { compartment: next } : {}) });
    } else if (breakdownBy === 'noteTypes') {
      const next = query.noteType === item.key ? undefined : item.key;
      onQueryChange({ windowDays, granularity, ...(next ? { noteType: next } : {}) });
    } else {
      const next = query.author === item.key ? undefined : item.key;
      onQueryChange({ windowDays, granularity, ...(next ? { author: next } : {}) });
    }
  };

  const isRowSelected = (item: GrowthFacetItem): boolean => {
    if (breakdownBy === 'compartments') return query.compartment === item.key;
    if (breakdownBy === 'noteTypes') return query.noteType === item.key;
    return query.author === item.key;
  };

  const clearAllFilters = () => {
    const windowDays = query.windowDays ?? growth.windowDays;
    onQueryChange({
      windowDays,
      granularity: query.granularity ?? defaultGranularityForWindow(windowDays),
    });
  };

  const tableColumnHeader = breakdownBy === 'compartments'
    ? 'Project'
    : breakdownBy === 'noteTypes'
      ? noteTypeLabel
      : 'Author';

  const sortIcon = (col: SortColumn) => {
    if (sortCol !== col) return <ArrowUpDown size={16} className="knowledge-overview-sort-icon" aria-hidden="true" />;
    return sortDir === 'asc'
      ? <ArrowUp size={16} className="knowledge-overview-sort-icon knowledge-overview-sort-icon--active" aria-hidden="true" />
      : <ArrowDown size={16} className="knowledge-overview-sort-icon knowledge-overview-sort-icon--active" aria-hidden="true" />;
  };

  const ariaSortValue = (col: SortColumn): 'ascending' | 'descending' | 'none' => {
    if (sortCol !== col) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  };

  const documentsHiddenOnPrimaryAxis = query.noteType !== 'document' && cumulativeDocsEnd > 0;

  return (
    <section
      className="knowledge-overview-card knowledge-overview-growth-card"
      aria-labelledby="ko-growth-heading"
    >
      <div className="knowledge-overview-growth-header">
        <div className="knowledge-overview-growth-title-group">
          <TrendingUp size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
          <h3 id="ko-growth-heading" className="knowledge-overview-card-title">
            {title}
          </h3>
          <HelpTip label="Help: Knowledge growth" title="About Knowledge growth">
            Shows growth over time across readable knowledge. Click any row in the table below to filter the chart by project, type, or author.
          </HelpTip>
          {activeFilterSummary ? (
            <button
              type="button"
              className="knowledge-overview-filter-clear"
              onClick={clearAllFilters}
              aria-label={`Clear ${activeFilterSummary.dimension} filter: ${activeFilterSummary.label}`}
            >
              <span>{`${activeFilterSummary.dimension}: ${activeFilterSummary.label}`}</span>
              <X size={16} aria-hidden="true" />
            </button>
          ) : null}
          {loading ? (
            <span className="knowledge-overview-scope-badge" role="status">
              Updating…
            </span>
          ) : null}
        </div>

        <div className="knowledge-overview-growth-dials" role="group" aria-label="Growth controls">
          <SegmentedControl
            ariaLabel="Growth series mode"
            options={MODE_OPTIONS}
            value={mode}
            onChange={setMode}
          />
          <SegmentedControl
            ariaLabel="Growth time window"
            options={WINDOW_OPTIONS}
            value={effectiveWindow}
            onChange={(val) => {
              const nextWindow = Number(val) as 30 | 90 | 365;
              onQueryChange({
                ...query,
                windowDays: nextWindow,
                granularity: defaultGranularityForWindow(nextWindow),
              });
            }}
          />
          <div className="knowledge-overview-growth-breakdown-control">
            <span className="knowledge-overview-control-label">Break down by</span>
            <SegmentedControl
              ariaLabel="Break down by"
              options={buildBreakdownOptions(noteTypeLabel)}
              value={breakdownBy}
              onChange={handleBreakdownChange}
            />
          </div>
        </div>
      </div>

      {/* Full-width Growth Chart */}
      <div className="knowledge-overview-growth-chart-pane" ref={chartPaneRef}>
        <GrowthSvgChart
          buckets={growth.buckets}
          mode={mode}
          windowDays={growth.windowDays}
          importEvents={importEvents}
          activeIndex={activeIndex}
          onSelectIndex={setActiveIndex}
          chartWidth={chartWidth}
        />

        <div className="knowledge-overview-growth-meta">
          <div className="knowledge-overview-legend">
            {mode === 'cumulative' ? (
              <span className="knowledge-overview-legend-item">
                <span className="knowledge-overview-legend-swatch knowledge-overview-legend-swatch--growth-total" aria-hidden="true" />
                {query.noteType === 'document'
                  ? `Cumulative documents (${formatCount(cumulativeDocsEnd)})`
                  : `Cumulative total (${formatCount(cumulativeTotalEnd)})`}
              </span>
            ) : (
              <span className="knowledge-overview-legend-item">
                <span className="knowledge-overview-legend-swatch knowledge-overview-legend-swatch--growth-total" aria-hidden="true" />
                {`Added in ${windowLabel(growth.windowDays)} (+${formatCount(windowAddedTotal)})`}
              </span>
            )}
            {documentsHiddenOnPrimaryAxis ? (
              <span
                className="knowledge-overview-scope-badge"
                title="Shown separately so small document counts stay legible alongside total notes"
              >
                {`Documents: ${formatCount(cumulativeDocsEnd)}${windowAddedDocs > 0 ? ` (+${formatCount(windowAddedDocs)} in ${windowLabel(growth.windowDays)})` : ''} · Notes: ${formatCount(cumulativeNotesOnlyEnd)}`}
              </span>
            ) : null}
            {importEvents.length > 0 ? (
              <span className="knowledge-overview-legend-item">
                <span className="knowledge-overview-legend-swatch knowledge-overview-legend-swatch--import" aria-hidden="true" />
                Bulk import event
              </span>
            ) : null}
          </div>

          {readoutBucket ? (
            <p className="knowledge-overview-growth-readout" role="status">
              <strong>{activeBucket ? formatGrowthAxisDate(readoutBucket.bucketStart) : `Latest (${formatGrowthAxisDate(readoutBucket.bucketStart)})`}:</strong>{' '}
              {mode === 'cumulative'
                ? `${formatCount(readoutBucket.cumulativeTotal)} total (${formatCount(readoutBucket.newTotal)} added)`
                : `+${formatCount(readoutBucket.newTotal)} added`}
            </p>
          ) : null}
        </div>
      </div>

      {/* Single-line table underneath: top 8 + Other (N) + Show all fixed-height scroll */}
      <div className="knowledge-overview-growth-table-wrap">
        {sortedRows.length ? (
          <>
            <div className={showAllRows ? 'knowledge-overview-growth-scroll knowledge-overview-growth-scroll--expanded' : 'knowledge-overview-growth-scroll'}>
              <table
                className="knowledge-overview-table knowledge-overview-growth-table"
                aria-label={`Knowledge growth ${tableColumnHeader.toLowerCase()} breakdown`}
              >
                <thead>
                  <tr>
                    <th scope="col" aria-sort={ariaSortValue('name')}>
                      <button
                        type="button"
                        className="knowledge-overview-th-btn"
                        onClick={() => handleSortClick('name')}
                      >
                        <span>{tableColumnHeader}</span>
                        {sortIcon('name')}
                      </button>
                    </th>
                    <th scope="col" className="knowledge-overview-table-num" aria-sort={ariaSortValue('total')}>
                      <button
                        type="button"
                        className="knowledge-overview-th-btn knowledge-overview-th-btn--num"
                        onClick={() => handleSortClick('total')}
                      >
                        <span>Total</span>
                        {sortIcon('total')}
                      </button>
                    </th>
                    {hasWindowDeltas ? (
                      <th scope="col" className="knowledge-overview-table-num" aria-sort={ariaSortValue('window')}>
                        <button
                          type="button"
                          className="knowledge-overview-th-btn knowledge-overview-th-btn--num"
                          onClick={() => handleSortClick('window')}
                        >
                          <span>{`+${windowLabel(growth.windowDays)}`}</span>
                          {sortIcon('window')}
                        </button>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((item) => {
                    const selected = isRowSelected(item);
                    return (
                      <tr
                        key={item.key}
                        className={selected ? 'knowledge-overview-growth-row knowledge-overview-growth-row--selected' : 'knowledge-overview-growth-row'}
                      >
                        <td className="knowledge-overview-growth-cell-name">
                          <button
                            type="button"
                            aria-pressed={selected}
                            className="knowledge-overview-growth-row-btn"
                            title={item.kind ? `${item.label} (${item.kind})` : item.label}
                            onClick={() => handleRowFilterClick(item)}
                          >
                            <span className="knowledge-overview-growth-row-label">{item.label}</span>
                            {item.kind ? (
                              <span className="knowledge-overview-growth-row-kind">{item.kind}</span>
                            ) : null}
                          </button>
                        </td>
                        <td className="knowledge-overview-table-num">{formatCount(item.count)}</td>
                        {hasWindowDeltas ? (
                          <td className="knowledge-overview-table-num knowledge-overview-growth-delta">
                            {typeof item.windowNewCount === 'number' ? `+${formatCount(item.windowNewCount)}` : '—'}
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                  {otherSummary ? (
                    <tr className="knowledge-overview-growth-row knowledge-overview-growth-row--other">
                      <td className="knowledge-overview-growth-cell-name">
                        <div className="knowledge-overview-growth-other-row">
                          <span className="knowledge-overview-growth-row-label">
                            {`Other (${otherSummary.remainingCount})`}
                          </span>
                          <button
                            type="button"
                            className="knowledge-overview-showall-btn"
                            onClick={() => setShowAllRows(true)}
                          >
                            {`Show all (${sortedRows.length})`}
                          </button>
                        </div>
                      </td>
                      <td className="knowledge-overview-table-num">{formatCount(otherSummary.totalCount)}</td>
                      {hasWindowDeltas ? (
                        <td className="knowledge-overview-table-num knowledge-overview-growth-delta">
                          {typeof otherSummary.windowSum === 'number' ? `+${formatCount(otherSummary.windowSum)}` : '—'}
                        </td>
                      ) : null}
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            {showAllRows && hasMoreThanTop ? (
              <div className="knowledge-overview-growth-table-footer">
                <span className="knowledge-overview-card-note">
                  {`Showing all ${sortedRows.length} ${tableColumnHeader.toLowerCase()} entries`}
                </span>
                <button
                  type="button"
                  className="knowledge-overview-showall-btn"
                  onClick={() => setShowAllRows(false)}
                >
                  Show top 8
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <p className="knowledge-overview-card-note">
            No breakdown entries for this scope.
          </p>
        )}
      </div>

      <p className="knowledge-overview-card-note">
        {importEvents.length > 0
          ? `Marked import events reflect bulk imports where original creation timestamps were not preserved; earlier points use preserved creation dates. ${audience === 'estate' ? 'Estate view' : 'Reader-scoped view'}: prior baseline ${formatCount(growth.priorBaselineTotal)} + ${windowLabel(growth.windowDays)} (+${formatCount(windowAddedTotal)}).`
          : `Dates reflect original creation timestamps where preserved. ${audience === 'estate' ? 'Estate view' : 'Reader-scoped view'}: prior baseline ${formatCount(growth.priorBaselineTotal)} + ${windowLabel(growth.windowDays)} (+${formatCount(windowAddedTotal)}).`}
      </p>
    </section>
  );
};
