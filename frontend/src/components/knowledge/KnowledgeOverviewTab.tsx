import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Brain,
  CheckCircle,
  Database,
  FileCheck,
  FileText,
  Gauge,
  GitBranch,
  HardDrive,
  Layers,
  RefreshCw,
  ShieldAlert,
  Target,
  XCircle,
} from 'lucide-react';
import { formatDate } from '../../utils/dateFormat';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { KpiGrid, type KpiTileItem } from '../ui/KpiGrid';
import { ScrollTable } from '../ui/ScrollTable';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import type { KnowledgeSource } from './knowledgeModel';
import {
  ALL_OVERVIEW_SOURCE_ID,
  buildVectorCollectionRows,
  formatAgeSeconds,
  formatBytes,
  formatBytesParts,
  formatCount,
  formatDecimal,
  formatPercent,
  loadContentStatistics,
  orderOverviewSources,
  resolveOverviewSelection,
  type AllSourcesContentStatisticsData,
  type BoardOverviewStats,
  type BoardPublicationStatus,
  type DigestionStatusCounts,
  type GrowthQueryParams,
  type OverviewLoadResult,
} from './knowledgeOverview';
import { KnowledgeOverviewGrowthCard } from './KnowledgeOverviewGrowthCard';
import { KnowledgeUnlinkedDialog } from './KnowledgeUnlinkedDialog';
import { KnowledgeProcessingSection } from './KnowledgeProcessingSection';
import './KnowledgeOverviewTab.css';

const EMPTY_GROWTH_QUERY: GrowthQueryParams = { granularity: 'week', windowDays: 90 };

interface KnowledgeOverviewTabProps {
  sources: readonly KnowledgeSource[];
  sourcesLoaded: boolean;
  initialSourceId?: string;
  onSourceChange?: (sourceId: string | undefined) => void;
  onOpenBrowseNotes?: (sourceId: string, show?: 'moc' | 'all') => void;
}

interface HealthPillProps {
  label: string;
  statusText: string;
  tone: 'ok' | 'warn' | 'down';
  age?: string;
}

function HealthPill({ label, statusText, tone, age }: HealthPillProps) {
  const pillClass = tone === 'ok'
    ? 'knowledge-overview-pill knowledge-overview-pill--ok'
    : tone === 'warn'
      ? 'knowledge-overview-pill knowledge-overview-pill--warn'
      : 'knowledge-overview-pill knowledge-overview-pill--down';
  return (
    <span className={pillClass}>
      {tone === 'ok' ? (
        <CheckCircle size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
      ) : tone === 'warn' ? (
        <AlertTriangle size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
      ) : (
        <XCircle size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
      )}
      <span>{label} {statusText}</span>
      {age ? <span className="knowledge-overview-pill-age">{age}</span> : null}
    </span>
  );
}

function DigestionPanel({ digestion }: { digestion: DigestionStatusCounts }) {
  if (!digestion.available) {
    return (
      <div className="knowledge-overview-digestion">
        <p className="knowledge-overview-card-note">Document digestion queue is unavailable for this source.</p>
      </div>
    );
  }
  return (
    <div className="knowledge-overview-digestion">
      <div className="knowledge-overview-digestion-grid">
        <div className="knowledge-overview-digestion-cell knowledge-overview-digestion-cell--ok">
          <div className="knowledge-overview-digestion-count">{formatCount(digestion.digested)}</div>
          <div className="knowledge-overview-digestion-label">Digested</div>
        </div>
        <div className="knowledge-overview-digestion-cell">
          <div className="knowledge-overview-digestion-count">{formatCount(digestion.working)}</div>
          <div className="knowledge-overview-digestion-label">Working / Digesting</div>
        </div>
        <div className="knowledge-overview-digestion-cell knowledge-overview-digestion-cell--warn">
          <div className="knowledge-overview-digestion-count">{formatCount(digestion.reviewPaused)}</div>
          <div className="knowledge-overview-digestion-label">Paused for Review</div>
        </div>
        <div className="knowledge-overview-digestion-cell knowledge-overview-digestion-cell--down">
          <div className="knowledge-overview-digestion-count">{formatCount(digestion.failed)}</div>
          <div className="knowledge-overview-digestion-label">Failed</div>
        </div>
      </div>
    </div>
  );
}


const ALL_MODE_OPTIONS: Array<SegmentedOption<'cumulative' | 'new'>> = [
  { value: 'cumulative', label: 'Cumulative' },
  { value: 'new', label: 'New' },
];

const ALL_WINDOW_OPTIONS: Array<SegmentedOption<'30' | '90' | '365'>> = [
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: '365', label: '1y' },
];

function allSeriesIndexClass(idx: number): string {
  return `s${idx % 4}`;
}

function niceAllAxisMax(maxVal: number): number {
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

function formatShortUtcDate(raw: string): string {
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return formatDate(parsed, raw.slice(0, 10));
  }
  return raw.slice(0, 10);
}

function AllSourcesGrowthCard({
  data,
  query,
  loading,
  onQueryChange,
}: {
  data: AllSourcesContentStatisticsData;
  query: GrowthQueryParams;
  loading: boolean;
  onQueryChange: (next: GrowthQueryParams) => void;
}) {
  const [mode, setMode] = useState<'cumulative' | 'new'>('cumulative');
  const [hiddenSourceIds, setHiddenSourceIds] = useState<Record<string, boolean>>({});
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

  const dates = data.growth.bucketDates;
  const effectiveWindow = String(query.windowDays ?? data.growth.windowDays ?? 90) as '30' | '90' | '365';
  const visibleAvailableSeries = useMemo(
    () => data.growth.series.filter((s) => s.available && !hiddenSourceIds[s.sourceId]),
    [data.growth.series, hiddenSourceIds],
  );

  const toggleSource = (sourceId: string) => {
    setHiddenSourceIds((prev) => ({ ...prev, [sourceId]: !prev[sourceId] }));
  };

  const W = Math.max(360, Math.min(920, Math.round(chartWidth)));
  const H = W < 520 ? 190 : 240;
  const padL = W < 520 ? 48 : 58;
  const padR = 16;
  const padT = 20;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rawMax = useMemo(() => {
    let peak = 0;
    for (const s of visibleAvailableSeries) {
      for (const b of s.buckets) {
        const v = mode === 'cumulative' ? b.cumulativeTotal : b.newTotal;
        if (v > peak) peak = v;
      }
    }
    return peak;
  }, [visibleAvailableSeries, mode]);

  const maxVal = niceAllAxisMax(rawMax);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const count = Math.max(1, dates.length);
  const xAt = (idx: number) => (count <= 1 ? padL + plotW / 2 : padL + (idx / (count - 1)) * plotW);
  const yAt = (val: number) => padT + plotH - (Math.max(0, val) / maxVal) * plotH;

  const labelStep = Math.max(1, Math.ceil(dates.length / (W < 520 ? 3 : 5)));
  const uniqueLabelIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < dates.length; i += labelStep) out.push(i);
    if (dates.length > 1 && out[out.length - 1] !== dates.length - 1) out.push(dates.length - 1);
    return out;
  }, [dates.length, labelStep]);

  // With no point hovered the readout shows the latest bucket, so the line is always there and the card never
  // changes height as the pointer moves over the chart.
  const readoutIndex = activeIndex ?? (dates.length > 0 ? dates.length - 1 : null);
  const activeDate = readoutIndex !== null ? dates[readoutIndex] ?? null : null;

  return (
    <section
      className="knowledge-overview-card knowledge-overview-growth-card"
      aria-labelledby="ko-all-growth-heading"
    >
      <div className="knowledge-overview-growth-header">
        <div className="knowledge-overview-growth-title-group">
          <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
          <h3 id="ko-all-growth-heading" className="knowledge-overview-card-title">
            Knowledge growth across sources
          </h3>
          <HelpTip label="Help: Cross-source growth" title="About Cross-source growth">
            Shows one line per reachable knowledge source over UTC day or week buckets using recorded created timestamps.
          </HelpTip>
          {loading ? (
            <span className="knowledge-overview-scope-badge" role="status">
              Updating…
            </span>
          ) : null}
        </div>

        <div className="knowledge-overview-growth-dials" role="group" aria-label="Cross-source growth controls">
          <SegmentedControl<'cumulative' | 'new'>
            ariaLabel="Cross-source series mode"
            options={ALL_MODE_OPTIONS}
            value={mode}
            onChange={setMode}
          />
          <SegmentedControl<'30' | '90' | '365'>
            ariaLabel="Cross-source time window"
            options={ALL_WINDOW_OPTIONS}
            value={effectiveWindow}
            onChange={(val) => {
              const nextWindow = Number(val) as 30 | 90 | 365;
              onQueryChange({
                windowDays: nextWindow,
                granularity: nextWindow === 30 ? 'day' : 'week',
              });
            }}
          />
        </div>
      </div>

      <div className="knowledge-overview-all-legend" role="group" aria-label="Toggle sources in growth chart">
        {data.growth.series.map((series, idx) => {
          const slot = allSeriesIndexClass(idx);
          const hidden = Boolean(hiddenSourceIds[series.sourceId]);
          if (series.status !== 'ok' || !series.available) {
            return (
              <span
                key={series.sourceId}
                className="knowledge-overview-all-legend-static"
              >
                <span className={`knowledge-overview-all-swatch knowledge-overview-all-swatch--${slot}`} aria-hidden="true" />
                <span>{series.sourceName}</span>
                <span className="knowledge-overview-status-chip knowledge-overview-status-chip--warn">
                  {series.status === 'unavailable' ? 'Unavailable' : 'No growth series'}
                </span>
              </span>
            );
          }
          return (
            <button
              key={series.sourceId}
              type="button"
              aria-pressed={!hidden}
              className={hidden ? 'knowledge-overview-all-toggle knowledge-overview-all-toggle--hidden' : 'knowledge-overview-all-toggle'}
              onClick={() => toggleSource(series.sourceId)}
            >
              <span className={`knowledge-overview-all-swatch knowledge-overview-all-swatch--${slot}`} aria-hidden="true" />
              <span>{series.sourceName}</span>
              <span className="knowledge-overview-all-toggle-count">{formatCount(series.latestTotal)}</span>
            </button>
          );
        })}
      </div>

      <div className="knowledge-overview-growth-chart-pane" ref={chartPaneRef}>
        {dates.length > 0 && visibleAvailableSeries.length > 0 ? (
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="knowledge-overview-chart knowledge-overview-chart--wide"
            role="img"
            aria-label={`Cross-source growth ${mode} chart over ${effectiveWindow === '365' ? '1y' : `${effectiveWindow}d`} covering ${visibleAvailableSeries.length} sources`}
            onMouseLeave={() => setActiveIndex(null)}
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
              const x = xAt(idx);
              const anchor = idx === 0 ? 'start' : idx === dates.length - 1 ? 'end' : 'middle';
              return (
                <text key={idx} x={x} y={H - 8} textAnchor={anchor} className="knowledge-overview-chart-axis">
                  {formatShortUtcDate(dates[idx])}
                </text>
              );
            })}

            {data.growth.series.map((series, idx) => {
              if (!series.available || hiddenSourceIds[series.sourceId]) return null;
              const slot = allSeriesIndexClass(idx);
              const points = series.buckets
                .map((b, bIdx) => `${xAt(bIdx).toFixed(1)},${yAt(mode === 'cumulative' ? b.cumulativeTotal : b.newTotal).toFixed(1)}`)
                .join(' ');
              return (
                <g key={series.sourceId}>
                  <polyline
                    points={points}
                    className={`knowledge-overview-all-line knowledge-overview-all-line--${slot}`}
                  />
                  {activeIndex !== null && series.buckets[activeIndex] ? (
                    <circle
                      cx={xAt(activeIndex)}
                      cy={yAt(mode === 'cumulative' ? series.buckets[activeIndex].cumulativeTotal : series.buckets[activeIndex].newTotal)}
                      r={4}
                      className={`knowledge-overview-all-dot knowledge-overview-all-dot--${slot}`}
                    />
                  ) : null}
                </g>
              );
            })}

            {dates.map((d, idx) => {
              const slotW = plotW / Math.max(1, dates.length);
              return (
                <rect
                  key={d}
                  x={padL + idx * slotW}
                  y={padT}
                  width={Math.max(4, slotW)}
                  height={plotH}
                  className="knowledge-overview-growth-hit"
                  tabIndex={0}
                  aria-label={`${formatShortUtcDate(d)} bucket details`}
                  onFocus={() => setActiveIndex(idx)}
                  onMouseEnter={() => setActiveIndex(idx)}
                />
              );
            })}
          </svg>
        ) : (
          <p className="knowledge-overview-card-note">
            No reachable growth series selected for this window.
          </p>
        )}

        {activeDate && readoutIndex !== null ? (
          <p className="knowledge-overview-growth-readout" role="status">
            <strong>{activeIndex === null ? `Latest (${formatShortUtcDate(activeDate)})` : formatShortUtcDate(activeDate)}:</strong>{' '}
            {visibleAvailableSeries
              .map((s) => {
                const pt = s.buckets[readoutIndex];
                if (!pt) return null;
                return mode === 'cumulative'
                  ? `${s.sourceName} ${formatCount(pt.cumulativeTotal)} (+${formatCount(pt.newTotal)})`
                  : `${s.sourceName} +${formatCount(pt.newTotal)}`;
              })
              .filter(Boolean)
              .join(' · ')}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function BoardPublicationCard({
  publication,
}: {
  publication?: BoardPublicationStatus;
}) {
  const effective: BoardPublicationStatus = publication ?? {
    enabled: false,
    state: 'off',
    contractTaskId: '778bb8e5-31af-48f7-a036-081325fed4af',
    designReportId: '21e3ecbe-cf28-4eeb-b437-44ce3db5ce49',
    lastSuccessfulSyncAt: null,
    pendingChanges: null,
    exclusionReasons: [
      'Automatic Board-to-RelayBrain publication (v2) is off until Task 778bb8e5 authorization and isolated boundary rehearsal (Report 21e3ecbe) complete.',
      'Private, assignment-only, and ambiguously linked Board records remain excluded from shared project publication.',
    ],
    lastError: null,
    nextStep: 'Keep Board-to-RelayBrain publication off; authorize and rehearse the isolated project-inherited pilot in Task 778bb8e5.',
  };

  const badgeClass = effective.state === 'active'
    ? 'knowledge-overview-status-chip knowledge-overview-status-chip--ok'
    : effective.state === 'unavailable'
      ? 'knowledge-overview-status-chip knowledge-overview-status-chip--down'
      : 'knowledge-overview-status-chip knowledge-overview-status-chip--warn';

  const stateLabel = effective.state === 'active'
    ? 'Active'
    : effective.state === 'unavailable'
      ? 'Unavailable'
      : 'Off';

  return (
    <section className="knowledge-overview-card" aria-labelledby="ko-board-publication">
      <div className="knowledge-overview-card-head">
        <GitBranch size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
        <h3 id="ko-board-publication" className="knowledge-overview-card-title">Board-to-RelayBrain publication</h3>
        <span className={badgeClass}>{stateLabel}</span>
      </div>
      <p className="knowledge-overview-card-note">
        Separate from Board SQL search indexing. Creating a Board Report does not copy it into RelayBrain; project notes created manually do not indicate an automatic feed.
      </p>
      <div className="knowledge-overview-pipeline-meta">
        <span><strong>Last successful sync:</strong> {effective.lastSuccessfulSyncAt ?? 'None (publication off)'}</span>
        <span><strong>Pending changes:</strong> {effective.pendingChanges !== null ? formatCount(effective.pendingChanges) : 'Not queued while off'}</span>
        <span><strong>Errors:</strong> {effective.lastError ?? 'None'}</span>
        <span><strong>Exclusion reasons:</strong> {effective.exclusionReasons.join(' ')}</span>
        <span><strong>Next step:</strong> {effective.nextStep}</span>
      </div>
    </section>
  );
}

function PipelineAndConnectivitySection({
  boardIndexingText,
  boardIndexingTone,
  digestion,
  notesCount,
  documentsCount,
  unlinkedCount,
  audience,
  onInspectUnlinked,
}: {
  boardIndexingText: string;
  boardIndexingTone: 'ok' | 'warn';
  digestion: DigestionStatusCounts;
  notesCount: number | null;
  documentsCount: number | null;
  unlinkedCount: number | null;
  audience: 'estate' | 'own';
  onInspectUnlinked: () => void;
}) {
  const totalLive = typeof notesCount === 'number' && typeof documentsCount === 'number'
    ? notesCount + documentsCount
    : notesCount;
  const connectedCount = typeof totalLive === 'number' && typeof unlinkedCount === 'number'
    ? Math.max(0, totalLive - unlinkedCount)
    : null;

  return (
    <section className="knowledge-overview-card" aria-labelledby="ko-pipelines-separation">
      <div className="knowledge-overview-card-head">
        <Layers size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
        <h3 id="ko-pipelines-separation" className="knowledge-overview-card-title">
          Indexing, publication, digestion &amp; graph connectivity
        </h3>
      </div>
      <div className="knowledge-overview-pipeline-grid">
        <article className="knowledge-overview-pipeline-lane">
          <div className="knowledge-overview-pipeline-head">
            <strong>Board indexing</strong>
            <span className={boardIndexingTone === 'ok'
              ? 'knowledge-overview-status-chip knowledge-overview-status-chip--ok'
              : 'knowledge-overview-status-chip knowledge-overview-status-chip--warn'}
            >
              {boardIndexingText}
            </span>
          </div>
          <p className="knowledge-overview-card-note">
            Covers eligible Board Reports, Tasks, and Skills in Core SQL search. Does not copy items to RelayBrain.
          </p>
          <p className="knowledge-overview-card-note">
            <strong>Next step:</strong> Switch source to Board to inspect trigram index details, or search Board items directly.
          </p>
        </article>

        <article className="knowledge-overview-pipeline-lane">
          <div className="knowledge-overview-pipeline-head">
            <strong>Board-to-RelayBrain publication</strong>
            <span className="knowledge-overview-status-chip knowledge-overview-status-chip--warn">Off</span>
          </div>
          <p className="knowledge-overview-card-note">
            Off pending Task 778bb8e5 &amp; Report 21e3ecbe. Last sync: None · Pending: Not queued · Private/assigned items stay excluded.
          </p>
          <p className="knowledge-overview-card-note">
            <strong>Next step:</strong> Keep automatic publication off until isolated rehearsal &amp; reader checks pass on 778bb8e5.
          </p>
        </article>

        <article className="knowledge-overview-pipeline-lane">
          <div className="knowledge-overview-pipeline-head">
            <strong>Document processing</strong>
            <span className={digestion.available
              ? 'knowledge-overview-status-chip knowledge-overview-status-chip--ok'
              : 'knowledge-overview-status-chip knowledge-overview-status-chip--warn'}
            >
              {digestion.available ? 'Available' : 'Unavailable'}
            </span>
          </div>
          <p className="knowledge-overview-card-note">
            {digestion.available
              ? `Digested: ${formatCount(digestion.digested)} · Working: ${formatCount(digestion.working)} · Paused: ${formatCount(digestion.reviewPaused)} · Failed: ${formatCount(digestion.failed)}. Measures uploaded documents only, not missing Board Reports.`
              : 'Document digestion queue is unavailable for this source.'}
          </p>
          <p className="knowledge-overview-card-note">
            <strong>Next step:</strong> Review failed or paused uploads separately from graph link counts.
          </p>
        </article>

        <article className="knowledge-overview-pipeline-lane">
          <div className="knowledge-overview-pipeline-head">
            <strong>Graph connectivity</strong>
            <span className="knowledge-overview-status-chip knowledge-overview-status-chip--warn">
              {typeof unlinkedCount === 'number' ? `${formatCount(unlinkedCount)} unlinked` : 'Predicate v3'}
            </span>
          </div>
          <p className="knowledge-overview-card-note">
            {audience === 'estate'
              ? `Estate live records: ${formatCount(notesCount)} notes + ${formatCount(documentsCount)} documents (${connectedCount !== null ? `${formatCount(connectedCount)} connected` : 'resolved links'}).`
              : `Your readable scope: ${formatCount(notesCount)} records (${formatCount(documentsCount)} documents; ${connectedCount !== null ? `${formatCount(connectedCount)} connected` : 'resolved links'}).`}
          </p>
          <div>
            <Button variant="secondary" size="compact" onClick={onInspectUnlinked}>
              Inspect unlinked items &amp; reasons
            </Button>
          </div>
        </article>
      </div>
    </section>
  );
}

function AllSourcesOverviewSection({
  data,
  growthQuery,
  loading,
  onQueryChange,
  onSelectSource,
}: {
  data: AllSourcesContentStatisticsData;
  growthQuery: GrowthQueryParams;
  loading: boolean;
  onQueryChange: (next: GrowthQueryParams) => void;
  onSelectSource: (sourceId: string) => void;
}) {
  const c = data.combined;
  const cov = c.boardSearchCoverage;
  const externalUnavailable = c.externalNotes === null;
  const externalValue = externalUnavailable
    ? 'Unavailable'
    : formatCount((c.externalNotes ?? 0) + (c.externalDocuments ?? 0));
  const externalDetail = externalUnavailable
    ? `${formatCount(c.externalSourcesUnavailable)} external source${c.externalSourcesUnavailable === 1 ? '' : 's'} unreachable`
    : c.externalSourcesUnavailable > 0
      ? `${formatCount(c.externalNotes)} notes · ${formatCount(c.externalSourcesUnavailable)} unavailable`
      : `${formatCount(c.externalNotes)} notes · ${formatCount(c.externalDocuments ?? 0)} docs`;

  const allKpis: KpiTileItem[] = [
    {
      key: 'searchable',
      label: 'Searchable objects',
      value: formatCount(c.searchableObjects),
      detail: `${formatCount(c.sourcesOnline)}/${formatCount(c.sourcesTotal)} sources online`,
      icon: <Layers size={20} />,
      tone: 'brand',
    },
    {
      key: 'reports',
      label: 'Board reports',
      value: formatCount(c.boardReports),
      detail: `${formatCount(c.boardReportsPinned)} pinned`,
      icon: <FileText size={20} />,
      tone: 'brand',
    },
    {
      key: 'tasks',
      label: 'Board tasks',
      value: formatCount(c.boardTasks),
      detail: `${formatCount(c.boardTasksOpen)} open · ${formatCount(c.boardTasksCompleted)} completed`,
      icon: <CheckCircle size={20} />,
      tone: 'positive',
    },
    {
      key: 'projects',
      label: 'Board projects',
      value: formatCount(c.boardProjects),
      detail: typeof c.boardProjectsArchived === 'number'
        ? `${formatCount(c.boardProjectsArchived)} archived`
        : 'active readable',
      icon: <Target size={20} />,
      tone: 'idea',
    },
    {
      key: 'external',
      label: 'External knowledge',
      value: externalValue,
      detail: externalDetail,
      icon: <Brain size={20} />,
      tone: externalUnavailable || c.externalSourcesUnavailable > 0 ? 'notice' : 'idea',
    },
    {
      key: 'coverage',
      label: 'Board search coverage',
      value: cov
        ? (typeof cov.overallCoverageRatio === 'number' ? formatPercent(cov.overallCoverageRatio) : formatCount(cov.readableIndexed))
        : '—',
      detail: cov
        ? (cov.extensionInstalled
          ? (typeof cov.overallCoverageRatio === 'number' ? 'pg_trgm active' : `${formatCount(cov.readableIndexed)} readable indexed`)
          : 'pg_trgm unavailable')
        : 'Unavailable',
      icon: <Gauge size={20} />,
      tone: cov && !cov.extensionInstalled ? 'notice' : 'positive',
    },
  ];

  return (
    <>
      <KpiGrid items={allKpis} columns={6} ariaLabel="All sources summary metrics" />

      <AllSourcesGrowthCard
        data={data}
        query={growthQuery}
        loading={loading}
        onQueryChange={onQueryChange}
      />

      <section className="knowledge-overview-card" aria-labelledby="ko-all-sources-strip">
        <div className="knowledge-overview-card-head">
          <Database size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
          <h3 id="ko-all-sources-strip" className="knowledge-overview-card-title">Sources comparison</h3>
        </div>
        <div className="knowledge-overview-source-strip">
          {data.sources.map((src) => {
            const toneClass = src.status === 'ok'
              ? 'knowledge-overview-status-chip knowledge-overview-status-chip--ok'
              : src.status === 'unavailable'
                ? 'knowledge-overview-status-chip knowledge-overview-status-chip--down'
                : 'knowledge-overview-status-chip knowledge-overview-status-chip--warn';
            const statusText = src.status === 'ok'
              ? 'Online'
              : src.status === 'unavailable'
                ? 'Unavailable'
                : 'Unsupported';
            return (
              <article key={src.sourceId} className="knowledge-overview-source-card">
                <div className="knowledge-overview-source-card-top">
                  <div className="knowledge-overview-source-card-titles">
                    <h4 className="knowledge-overview-source-card-name">
                      {src.inProcess ? `${src.sourceName} (Board)` : src.sourceName}
                    </h4>
                    <span className="knowledge-overview-source-card-kind">
                      {src.inProcess ? 'In-process board' : 'External source'}
                    </span>
                  </div>
                  <span className={toneClass}>{statusText}</span>
                </div>
                <div className="knowledge-overview-source-card-metrics">
                  <div className="knowledge-overview-source-card-count">
                    {src.summaryCount !== null ? formatCount(src.summaryCount) : 'Unavailable'}
                  </div>
                  <div className="knowledge-overview-source-card-detail">
                    {src.status === 'ok' ? (
                      <>
                        {src.inProcess
                          ? `${src.searchEngine ?? 'pg_trgm'}${typeof src.indexedShare === 'number' ? ` · ${formatPercent(src.indexedShare)}` : ''}`
                          : `${formatCount(src.notesCount)} notes${typeof src.documentsCount === 'number' ? ` · ${formatCount(src.documentsCount)} docs` : ''}${src.mirroredCount ? ` · ${formatCount(src.mirroredCount)} board items` : ''}`}
                        {typeof src.windowAddedTotal === 'number' ? ` · +${formatCount(src.windowAddedTotal)} in ${data.growth.windowDays}d` : ''}
                      </>
                    ) : (
                      src.errorMessage ?? 'Content statistics unavailable'
                    )}
                  </div>
                </div>
                <div className="knowledge-overview-source-card-actions">
                  <Button
                    variant="secondary"
                    size="compact"
                    onClick={() => onSelectSource(src.sourceId)}
                  >
                    {`Open ${src.sourceName} overview`}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
        <p className="knowledge-overview-card-note">
          Board indexing covers eligible Board items in SQL search. Automatic Board-to-RelayBrain publication is Off (Task 778bb8e5); external RelayBrain totals count native notes and documents separately from Board objects.
        </p>
      </section>
    </>
  );
}

function BoardOverviewSection({
  board,
  audience,
  growthQuery,
  loading,
  onQueryChange,
}: {
  board: BoardOverviewStats;
  audience: 'estate' | 'own';
  growthQuery: GrowthQueryParams;
  loading: boolean;
  onQueryChange: (next: GrowthQueryParams) => void;
}) {
  const cov = board.searchCoverage;
  const searchableTotal = cov.compartments.reduce((sum, item) => sum + item.readableCount, 0);
  const indexedTotal = cov.compartments.reduce((sum, item) => sum + (item.indexedCount ?? 0), 0);
  const windowAdded = board.growth.buckets.reduce((sum, b) => sum + b.newTotal, 0);
  const openTasks = board.kpis.tasks.todo + board.kpis.tasks.inProgress + board.kpis.tasks.review + board.kpis.tasks.stuck;
  const validIndexes = cov.indexes ? cov.indexes.filter((idx) => idx.valid).length : 0;

  const boardKpis: KpiTileItem[] = [
    {
      key: 'reports',
      label: 'Reports',
      value: formatCount(board.kpis.reports.active),
      detail: typeof board.kpis.reports.archived === 'number'
        ? `${formatCount(board.kpis.reports.archived)} archived · ${formatCount(board.kpis.reports.pinned)} pinned`
        : `${formatCount(board.kpis.reports.pinned)} pinned`,
      icon: <FileText size={20} />,
      tone: 'brand',
    },
    {
      key: 'tasks',
      label: 'Tasks',
      value: formatCount(board.kpis.tasks.active),
      detail: `${formatCount(openTasks)} open · ${formatCount(board.kpis.tasks.completed)} completed`,
      icon: <CheckCircle size={20} />,
      tone: 'positive',
    },
    {
      key: 'projects',
      label: 'Projects',
      value: formatCount(board.kpis.projects.active),
      detail: typeof board.kpis.projects.archived === 'number'
        ? `${formatCount(board.kpis.projects.archived)} archived`
        : 'readable',
      icon: <Target size={20} />,
      tone: 'idea',
    },
    {
      key: 'skills',
      label: 'Skills',
      value: formatCount(board.kpis.skills.total),
      detail: 'code compartment',
      icon: <Layers size={20} />,
      tone: 'brand',
    },
    {
      key: 'searchable',
      label: 'Searchable items',
      value: formatCount(searchableTotal),
      detail: typeof cov.overallCoverageRatio === 'number'
        ? `${formatPercent(cov.overallCoverageRatio)} indexed`
        : `${formatCount(indexedTotal)} readable indexed`,
      icon: <Gauge size={20} />,
      tone: cov.extensionInstalled ? 'positive' : 'notice',
    },
    {
      key: 'growth',
      label: `Added (${board.growth.windowDays}d)`,
      value: `+${formatCount(windowAdded)}`,
      detail: `reports · tasks · projects`,
      icon: <Activity size={20} />,
      tone: 'notice',
    },
  ];

  const compartmentLabel = (c: 'reports' | 'tasks' | 'skills') => (
    c === 'reports' ? 'Reports' : c === 'tasks' ? 'Tasks' : 'Skills'
  );

  return (
    <>
      <KpiGrid items={boardKpis} columns={6} ariaLabel="RelayHall board metrics" />

      <KnowledgeOverviewGrowthCard
        growth={board.growth}
        audience={audience}
        query={growthQuery}
        loading={loading}
        onQueryChange={onQueryChange}
        title="Board object growth"
        noteTypeLabel="Kind"
      />

      <div className="knowledge-overview-grid-bottom">
        <section className="knowledge-overview-card" aria-labelledby="ko-board-summary">
          <div className="knowledge-overview-card-head">
            <Layers size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
            <h3 id="ko-board-summary" className="knowledge-overview-card-title">Kind & status summary</h3>
          </div>
          <ScrollTable caption="Kind and status summary">
            <table className="knowledge-overview-table" aria-label="Board object kind and status summary">
            <thead>
              <tr>
                <th scope="col">Object</th>
                <th scope="col" className="knowledge-overview-table-num">Active</th>
                <th scope="col" className="knowledge-overview-table-detail">Details</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Reports</th>
                <td className="knowledge-overview-table-num">{formatCount(board.kpis.reports.active)}</td>
                <td className="knowledge-overview-table-detail">
                  {typeof board.kpis.reports.archived === 'number'
                    ? `${formatCount(board.kpis.reports.archived)} archived · ${formatCount(board.kpis.reports.pinned)} pinned`
                    : `${formatCount(board.kpis.reports.pinned)} pinned`}
                </td>
              </tr>
              <tr>
                <th scope="row">Tasks</th>
                <td className="knowledge-overview-table-num">{formatCount(board.kpis.tasks.active)}</td>
                <td className="knowledge-overview-table-detail">
                  {`${formatCount(board.kpis.tasks.todo)} todo · ${formatCount(board.kpis.tasks.inProgress)} active · ${formatCount(board.kpis.tasks.review)} review · ${formatCount(board.kpis.tasks.stuck)} stuck`}
                </td>
              </tr>
              <tr>
                <th scope="row">Projects</th>
                <td className="knowledge-overview-table-num">{formatCount(board.kpis.projects.active)}</td>
                <td className="knowledge-overview-table-detail">
                  {typeof board.kpis.projects.archived === 'number'
                    ? `${formatCount(board.kpis.projects.archived)} archived`
                    : 'scoped read'}
                </td>
              </tr>
              <tr>
                <th scope="row">Skills</th>
                <td className="knowledge-overview-table-num">{formatCount(board.kpis.skills.total)}</td>
                <td className="knowledge-overview-table-detail">published &amp; draft</td>
              </tr>
            </tbody>
            </table>
          </ScrollTable>
        </section>

        <section className="knowledge-overview-card" aria-labelledby="ko-board-search-coverage">
          <div className="knowledge-overview-card-head">
            <ShieldAlert size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
            <h3 id="ko-board-search-coverage" className="knowledge-overview-card-title">Search-index coverage</h3>
            <span className={cov.extensionInstalled
              ? 'knowledge-overview-status-chip knowledge-overview-status-chip--ok'
              : 'knowledge-overview-status-chip knowledge-overview-status-chip--warn'}
            >
              {cov.extensionInstalled ? `${cov.engine} ready` : `${cov.engine} missing`}
            </span>
          </div>

          <ScrollTable caption="Search-index coverage">
            <table className="knowledge-overview-table" aria-label="Search-index coverage by board compartment">
            <thead>
              <tr>
                <th scope="col">Compartment</th>
                <th scope="col" className="knowledge-overview-table-num">Readable</th>
                {cov.indexes ? (
                  <>
                    <th scope="col" className="knowledge-overview-table-num">Estate active</th>
                    <th scope="col" className="knowledge-overview-table-num">Coverage</th>
                  </>
                ) : (
                  <th scope="col" className="knowledge-overview-table-num">Indexed</th>
                )}
              </tr>
            </thead>
            <tbody>
              {cov.compartments.map((c) => (
                <tr key={c.compartment}>
                  <th scope="row">{compartmentLabel(c.compartment)}</th>
                  <td className="knowledge-overview-table-num">{formatCount(c.readableCount)}</td>
                  {cov.indexes ? (
                    <>
                      <td className="knowledge-overview-table-num">{formatCount(c.totalActiveCount)}</td>
                      <td className="knowledge-overview-table-num">{formatPercent(c.coverageRatio)}</td>
                    </>
                  ) : (
                    <td className="knowledge-overview-table-num">{formatCount(c.indexedCount)}</td>
                  )}
                </tr>
              ))}
            </tbody>
            </table>
          </ScrollTable>

          {cov.indexes && cov.indexes.length > 0 ? (
            <div className="knowledge-overview-index-list-wrap">
              <p className="knowledge-overview-card-note">
                {`${validIndexes}/${cov.indexes.length} PostgreSQL trigram & active-order indexes valid (`}
                {typeof cov.overallCoverageRatio === 'number' ? formatPercent(cov.overallCoverageRatio) : '—'}
                {' estate coverage).'}
              </p>
              <ul className="knowledge-overview-index-list" aria-label="Board search indexes">
                {cov.indexes.map((idx) => (
                  <li key={idx.name} className="knowledge-overview-index-item">
                    <span className="knowledge-overview-index-name">{idx.name}</span>
                    <span className={idx.valid
                      ? 'knowledge-overview-status-chip knowledge-overview-status-chip--ok'
                      : 'knowledge-overview-status-chip knowledge-overview-status-chip--down'}
                    >
                      {idx.valid ? 'Valid' : 'Invalid'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="knowledge-overview-card-note">
              {`Live SQL search covers ${formatCount(searchableTotal)} readable objects across Reports, Tasks, and Skills.`}
            </p>
          )}
        </section>
      </div>

      <BoardPublicationCard publication={board.boardPublication} />
    </>
  );
}

export function KnowledgeOverviewTab({
  sources,
  sourcesLoaded,
  initialSourceId,
  onSourceChange,
  onOpenBrowseNotes,
}: KnowledgeOverviewTabProps) {
  const [selectedId, setSelectedId] = useState<string | undefined>(initialSourceId ?? ALL_OVERVIEW_SOURCE_ID);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<OverviewLoadResult | null>(null);
  const [growthQuery, setGrowthQuery] = useState<GrowthQueryParams>(EMPTY_GROWTH_QUERY);
  const [orphansOpen, setOrphansOpen] = useState(false);

  const orderedSources = useMemo(() => orderOverviewSources(sources), [sources]);

  const activeTargetId = useMemo(
    () => resolveOverviewSelection(orderedSources, selectedId),
    [orderedSources, selectedId],
  );

  const activeSource = useMemo(() => {
    if (!activeTargetId || activeTargetId === ALL_OVERVIEW_SOURCE_ID) return null;
    return orderedSources.find((s) => s.id.toLowerCase() === activeTargetId.toLowerCase()) ?? null;
  }, [orderedSources, activeTargetId]);

  useEffect(() => {
    if (!sourcesLoaded) return;
    if (activeTargetId === null) {
      if (selectedId !== undefined) setSelectedId(undefined);
      return;
    }
    if (activeTargetId !== selectedId) {
      setSelectedId(activeTargetId);
      setGrowthQuery(EMPTY_GROWTH_QUERY);
    }
    const urlValue = activeTargetId === ALL_OVERVIEW_SOURCE_ID ? undefined : activeTargetId;
    onSourceChange?.(urlValue);
  }, [sourcesLoaded, activeTargetId, selectedId, onSourceChange]);

  useEffect(() => {
    if (!sourcesLoaded || !activeTargetId) {
      setResult(null);
      return;
    }
    let live = true;
    setLoading(true);
    const requestQuery: GrowthQueryParams = activeSource?.inProcess === true
      ? {
          ...growthQuery,
          ...(growthQuery.compartment ? { project: growthQuery.compartment } : {}),
          ...(growthQuery.noteType ? { kind: growthQuery.noteType } : {}),
        }
      : growthQuery;
    void loadContentStatistics(activeTargetId, requestQuery).then((res) => {
      if (!live) return;
      setResult(res);
      setLoading(false);
    });
    return () => { live = false; };
  }, [sourcesLoaded, activeTargetId, activeSource, attempt, growthQuery]);

  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const selectSourceTarget = useCallback((nextTarget: string) => {
    setSelectedId(nextTarget);
    setGrowthQuery(EMPTY_GROWTH_QUERY);
    setOrphansOpen(false);
    onSourceChange?.(nextTarget === ALL_OVERVIEW_SOURCE_ID ? undefined : nextTarget);
  }, [onSourceChange]);

  const handleSourceSelect = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const next = event.target.value || ALL_OVERVIEW_SOURCE_ID;
    selectSourceTarget(next);
  };

  const data = result && result.ok ? result.data : null;

  const openOrphanModal = useCallback(() => {
    setOrphansOpen(true);
  }, []);

  const headingText = !sourcesLoaded || orderedSources.length === 0
    ? 'Knowledge overview'
    : activeTargetId === ALL_OVERVIEW_SOURCE_ID || !activeSource
      ? 'Knowledge overview — All sources'
      : activeSource.inProcess === true
        ? `${activeSource.name} (Board)`
        : activeSource.name;

  return (
    <section className="knowledge-overview" aria-labelledby="knowledge-overview-heading">
      <div className="knowledge-overview-toolbar">
        <div className="knowledge-overview-title-group">
          {activeTargetId === ALL_OVERVIEW_SOURCE_ID || activeSource?.inProcess === true ? (
            <Layers size={20} className="knowledge-overview-title-icon" aria-hidden="true" />
          ) : (
            <Brain size={20} className="knowledge-overview-title-icon" aria-hidden="true" />
          )}
          <h2 id="knowledge-overview-heading" className="knowledge-overview-title">{headingText}</h2>
          {data ? (
            <span className="knowledge-overview-scope-badge">
              {data.audience === 'estate' ? 'Estate overview' : 'Your readable view'}
            </span>
          ) : null}
        </div>
        <div className="knowledge-overview-actions">
          {orderedSources.length > 0 && activeTargetId ? (
            <>
              <label htmlFor="knowledge-overview-source" className="knowledge-overview-source-label">
                Source
              </label>
              <select
                id="knowledge-overview-source"
                className="knowledge-overview-select"
                value={activeTargetId}
                onChange={handleSourceSelect}
              >
                <option value={ALL_OVERVIEW_SOURCE_ID}>All sources</option>
                {orderedSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.inProcess ? `${s.name} (Board)` : s.name}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <Button
            variant="secondary"
            size="compact"
            icon={<RefreshCw size={16} aria-hidden="true" />}
            disabled={!activeTargetId || loading}
            onClick={refresh}
          >
            Refresh
          </Button>
        </div>
      </div>

      {!sourcesLoaded ? (
        <p role="status" className="knowledge-overview-banner">Loading knowledge sources…</p>
      ) : null}

      {sourcesLoaded && sources.length === 0 ? (
        <section className="knowledge-overview-card">
          <h3 className="knowledge-overview-card-title">No knowledge sources available</h3>
          <p className="knowledge-overview-card-note">Ask an administrator to configure a knowledge source and grant read access.</p>
        </section>
      ) : null}

      {sourcesLoaded && activeTargetId && loading && !data ? (
        <p role="status" className="knowledge-overview-banner">
          {activeTargetId === ALL_OVERVIEW_SOURCE_ID || !activeSource
            ? 'Loading knowledge overview across sources…'
            : `Loading knowledge overview for ${activeSource.name}…`}
        </p>
      ) : null}

      {result && !result.ok ? (
        <div role="alert" className="knowledge-overview-alert">
          <p>{result.message}</p>
          <Button variant="secondary" size="compact" onClick={refresh}>Retry</Button>
        </div>
      ) : null}

      {data && !data.supported ? (
        <section className="knowledge-overview-card">
          <h3 className="knowledge-overview-card-title">Content statistics not available</h3>
          <p className="knowledge-overview-card-note">
            {data.sourceName} does not expose overview content statistics.
          </p>
        </section>
      ) : null}

      {data && 'mode' in data ? (
        <AllSourcesOverviewSection
          data={data}
          growthQuery={growthQuery}
          loading={loading}
          onQueryChange={setGrowthQuery}
          onSelectSource={selectSourceTarget}
        />
      ) : null}

      {data && 'board' in data ? (
        <BoardOverviewSection
          board={data.board}
          audience={data.audience}
          growthQuery={growthQuery}
          loading={loading}
          onQueryChange={setGrowthQuery}
        />
      ) : null}

      {data && data.supported && !('mode' in data) && !('board' in data) && data.audience === 'estate' ? (
        <>
          {!data.broker.reachable && data.native?.available ? (
            (() => {
              const n = data.native;
              const casParts = formatBytesParts(n.storage?.casBytes);
              const vectorPartial = Boolean(
                n.vectors?.available
                && typeof n.vectors.coverageRatio === 'number'
                && n.vectors.coverageRatio < 0.9,
              );
              const vectorStatus = !n.vectors?.available
                ? 'Keyword only'
                : vectorPartial
                  ? `Partial (${formatPercent(n.vectors.coverageRatio)})`
                  : typeof n.vectors.coverageRatio === 'number'
                    ? `OK (${formatPercent(n.vectors.coverageRatio)})`
                    : 'OK';
              const vectorTone = n.vectors?.available && !vectorPartial ? 'ok' : 'warn';

              const nativeKpiItems: KpiTileItem[] = [
                {
                  key: 'notes',
                  label: 'Notes in RelayBrain',
                  value: formatCount(n.notes?.total),
                  icon: <FileText size={20} />,
                  tone: 'brand',
                },
                {
                  key: 'mocs',
                  label: 'Maps of content',
                  value: formatCount(n.notes?.mocs),
                  icon: <Layers size={20} />,
                  tone: 'idea',
                },
                {
                  key: 'documents',
                  label: 'Documents',
                  value: formatCount(n.notes?.documents),
                  icon: <FileCheck size={20} />,
                  tone: 'positive',
                },
                {
                  key: 'links',
                  label: 'Wikilink edges',
                  value: formatCount(n.notes?.links),
                  icon: <GitBranch size={20} />,
                  tone: 'brand',
                },
                {
                  key: 'orphans',
                  label: 'Unlinked items',
                  value: formatCount(n.notes?.orphans),
                  detail: typeof n.notes?.orphans === 'number'
                    ? 'Notes & docs · Inspect list'
                    : 'View predicate & breakdowns',
                  icon: <AlertTriangle size={20} />,
                  tone: 'notice',
                  onClick: openOrphanModal,
                  ariaLabel: typeof n.notes?.orphans === 'number'
                    ? `Unlinked items: ${formatCount(n.notes.orphans)} (notes and documents). Open unlinked items breakdown and list`
                    : 'Unlinked items breakdown and list',
                },
                {
                  key: 'cas-storage',
                  label: 'CAS storage',
                  value: casParts.value,
                  unit: casParts.unit,
                  detail: n.storage ? `${formatCount(n.storage.casObjects)} objects` : undefined,
                  icon: <HardDrive size={20} />,
                  tone: 'brand',
                },
              ];

              return (
                <>
                  <KpiGrid items={nativeKpiItems} columns={6} ariaLabel="Key metrics" />

                  {n.growth ? (
                    <KnowledgeOverviewGrowthCard
                      growth={n.growth}
                      audience="estate"
                      query={growthQuery}
                      loading={loading}
                      onQueryChange={setGrowthQuery}
                    />
                  ) : null}

                  <div className="knowledge-overview-grid-bottom-3">
                    <section className="knowledge-overview-card" aria-labelledby="ko-native-vectors">
                      <div className="knowledge-overview-card-head">
                        <Database size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-native-vectors" className="knowledge-overview-card-title">Vector index</h3>
                      </div>
                      {n.vectors?.available ? (
                        <ScrollTable caption="Native vector index">
                          <table className="knowledge-overview-table" aria-label="Native vector index">
                            <tbody>
                              <tr>
                                <th scope="row">Embedder model</th>
                                <td className="knowledge-overview-table-num">{n.vectors.modelId ?? '—'}</td>
                              </tr>
                              <tr>
                                <th scope="row">Dimensions</th>
                                <td className="knowledge-overview-table-num">{formatCount(n.vectors.dimensions)}</td>
                              </tr>
                              <tr>
                                <th scope="row">Metric</th>
                                <td className="knowledge-overview-table-num">{n.vectors.metric ?? '—'}</td>
                              </tr>
                              <tr>
                                <th scope="row">Active generation</th>
                                <td className="knowledge-overview-table-num">{n.vectors.activeGeneration ?? '—'}</td>
                              </tr>
                              <tr>
                                <th scope="row">Indexed items</th>
                                <td className="knowledge-overview-table-num">{formatCount(n.vectors.indexedItems)}</td>
                              </tr>
                              <tr>
                                <th scope="row">Coverage</th>
                                <td className="knowledge-overview-table-num">{formatPercent(n.vectors.coverageRatio)}</td>
                              </tr>
                              <tr>
                                <th scope="row">Vector chunks</th>
                                <td className="knowledge-overview-table-num">{formatCount(n.vectors.chunks)}</td>
                              </tr>
                              <tr>
                                <th scope="row">Projections</th>
                                <td className="knowledge-overview-table-num">{formatCount(n.vectors.projections)}</td>
                              </tr>
                              <tr>
                                <th scope="row">HNSW index</th>
                                <td className="knowledge-overview-table-num">{n.vectors.available ? 'Ready' : 'Keyword only'}</td>
                              </tr>
                            </tbody>
                          </table>
                        </ScrollTable>
                      ) : (
                        <p className="knowledge-overview-card-note">
                          Vector embeddings are disabled or not yet indexed (keyword search active).
                        </p>
                      )}
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-native-digestion">
                      <div className="knowledge-overview-card-head">
                        <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-native-digestion" className="knowledge-overview-card-title">Digestion status</h3>
                      </div>
                      <DigestionPanel digestion={data.digestion} />
                      {data.processing?.available ? (
                        <p className="knowledge-overview-card-note">
                          Counts uploaded documents only. Board reports, tasks and notes are under Processing below.
                        </p>
                      ) : null}
                    </section>

                    <section className="knowledge-overview-card" role="region" aria-label="System health">
                      <div className="knowledge-overview-card-head">
                        <ShieldAlert size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-native-health" className="knowledge-overview-card-title">Health</h3>
                      </div>
                      <div className="knowledge-overview-pills">
                        <HealthPill label="RelayBrain" statusText="OK" tone="ok" />
                        <HealthPill label="Vector search" statusText={vectorStatus} tone={vectorTone} />
                        <HealthPill
                          label="Digestion"
                          statusText={data.digestion.available ? 'OK' : 'Unavailable'}
                          tone={data.digestion.available ? 'ok' : 'warn'}
                        />
                        {typeof n.notes?.compartments === 'number' ? (
                          <span className="knowledge-overview-pill knowledge-overview-pill--accent">
                            <Layers size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
                            <span>Compartments &middot; <strong>{formatCount(n.notes.compartments)} active</strong></span>
                          </span>
                        ) : null}
                      </div>
                      {n.asOf ? (
                        <p className="knowledge-overview-card-note">{`Updated ${n.asOf}`}</p>
                      ) : null}
                    </section>
                  </div>
                  {data.processing ? (
                    <KnowledgeProcessingSection key={data.sourceId} sourceId={data.sourceId} initial={data.processing} />
                  ) : null}
                  <PipelineAndConnectivitySection
                    boardIndexingText="Board SQL (separate)"
                    boardIndexingTone="ok"
                    digestion={data.digestion}
                    notesCount={n.notes?.total ?? null}
                    documentsCount={n.notes?.documents ?? null}
                    unlinkedCount={n.notes?.orphans ?? null}
                    audience="estate"
                    onInspectUnlinked={openOrphanModal}
                  />
                </>
              );
            })()
          ) : !data.broker.reachable ? (
            <>
              <div className="knowledge-overview-pills" role="region" aria-label="System health">
                <HealthPill label="Broker" statusText="DOWN" tone="down" />
                <HealthPill label="LiveSync" statusText="Unavailable" tone="warn" />
                <HealthPill label="Backup" statusText="Unavailable" tone="warn" />
                <HealthPill label="Restore test" statusText="Unavailable" tone="warn" />
                <HealthPill label="Privacy canary" statusText="Unavailable" tone="warn" />
                <HealthPill label="Git snapshot" statusText="Unavailable" tone="warn" />
              </div>
              <p role="status" className="knowledge-overview-banner">
                The knowledge broker is currently unreachable; vault metrics are unavailable until the broker responds.
              </p>
              <section className="knowledge-overview-card" aria-labelledby="ko-unreachable-digestion">
                <div className="knowledge-overview-card-head">
                  <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                  <h3 id="ko-unreachable-digestion" className="knowledge-overview-card-title">Digestion status</h3>
                </div>
                <DigestionPanel digestion={data.digestion} />
              </section>
            </>
          ) : (
            (() => {
              const b = data.broker;
              const vectorRows = buildVectorCollectionRows(b.vectors);
              const storageParts = formatBytesParts(b.storage?.usedBytes);
              const couchParts = b.sync?.couchdbVaultSizeBytes != null
                ? formatBytesParts(b.sync.couchdbVaultSizeBytes)
                : null;
              const brokerOrphans = b.vaultHealth?.orphans ?? null;

              const brokerKpis: KpiTileItem[] = [
                {
                  key: 'notes',
                  label: 'Notes in vault',
                  value: formatCount(b.vaultNotes?.total),
                  icon: <FileText size={20} />,
                  tone: 'brand',
                },
                {
                  key: 'chunks',
                  label: 'Vector chunks indexed',
                  value: formatCount(b.vectors?.ledgerChunks),
                  icon: <Layers size={20} />,
                  tone: 'idea',
                },
                {
                  key: 'mrr',
                  label: 'Hybrid MRR',
                  value: formatDecimal(b.retrievalEval?.hybridMrr),
                  detail: b.retrievalEval?.evalDate ? `eval ${b.retrievalEval.evalDate}` : undefined,
                  icon: <Target size={20} />,
                  tone: 'positive',
                },
                {
                  key: 'recall',
                  label: 'Recall@5 (hybrid)',
                  value: formatDecimal(b.retrievalEval?.recallAt5),
                  icon: <Gauge size={20} />,
                  tone: 'positive',
                },
                ...(couchParts
                  ? [{
                      key: 'couchdb',
                      label: 'CouchDB vault size',
                      value: couchParts.value,
                      unit: couchParts.unit,
                      icon: <Database size={20} />,
                      tone: 'notice' as const,
                    }]
                  : [{
                      key: 'orphans',
                      label: 'Unlinked items',
                      value: formatCount(brokerOrphans),
                      detail: 'Inspect list & reasons',
                      icon: <AlertTriangle size={20} />,
                      tone: 'notice' as const,
                      onClick: openOrphanModal,
                      ariaLabel: `Unlinked items: ${formatCount(brokerOrphans)}. Open unlinked items breakdown and list`,
                    }]),
                {
                  key: 'storage',
                  label: 'Vault storage used',
                  value: storageParts.value,
                  unit: storageParts.unit,
                  detail: b.storage?.totalBytes != null
                    ? `of ${formatBytes(b.storage.totalBytes)}${b.storage.usedPercent != null ? ` (${Math.round(b.storage.usedPercent)}%)` : ''}`
                    : undefined,
                  icon: <HardDrive size={20} />,
                  tone: 'brand',
                },
              ];

              const healthIssues = b.vaultHealth ? [
                { key: 'brokenLinks', label: 'Broken links', count: b.vaultHealth.brokenLinks },
                { key: 'missingFrontmatter', label: 'Missing frontmatter', count: b.vaultHealth.missingFrontmatter },
                { key: 'staleNotes', label: 'Stale notes', count: b.vaultHealth.staleNotes },
                { key: 'duplicates', label: 'Duplicates', count: b.vaultHealth.duplicates },
              ] : [];

              return (
                <>
                  <KpiGrid items={brokerKpis} columns={6} ariaLabel="Key metrics" />

                  <div className="knowledge-overview-grid-bottom-3">
                    <section className="knowledge-overview-card" aria-labelledby="ko-vector-index">
                      <div className="knowledge-overview-card-head">
                        <Database size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-vector-index" className="knowledge-overview-card-title">Vector index</h3>
                      </div>
                      {vectorRows.length ? (
                        <ScrollTable caption="Vector index per collection">
                          <table className="knowledge-overview-table" aria-label="Vector index per collection">
                            <thead>
                              <tr>
                                <th scope="col">Collection</th>
                                <th scope="col" className="knowledge-overview-table-num">Notes</th>
                                <th scope="col" className="knowledge-overview-table-num">Chunks</th>
                                <th scope="col" className="knowledge-overview-table-num">Live pts</th>
                              </tr>
                            </thead>
                            <tbody>
                              {vectorRows.map((row) => (
                                <tr key={row.key}>
                                  <th scope="row">{row.label}</th>
                                  <td className="knowledge-overview-table-num">{formatCount(row.notes)}</td>
                                  <td className="knowledge-overview-table-num">{formatCount(row.chunks)}</td>
                                  <td className="knowledge-overview-table-num">{formatCount(row.livePoints)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </ScrollTable>
                      ) : (
                        <p className="knowledge-overview-card-note">Vector collection counts are unavailable.</p>
                      )}
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-broker-digestion">
                      <div className="knowledge-overview-card-head">
                        <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-broker-digestion" className="knowledge-overview-card-title">Digestion status</h3>
                      </div>
                      <DigestionPanel digestion={data.digestion} />
                      {b.pipelines.length ? (
                        <ScrollTable caption="Ingestion pipelines">
                          <table className="knowledge-overview-table" aria-label="Ingestion pipelines">
                            <thead>
                              <tr>
                                <th scope="col">Pipeline</th>
                                <th scope="col" className="knowledge-overview-table-num">Items</th>
                                <th scope="col">Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {b.pipelines.map((pipe) => {
                                const isOk = pipe.status.toLowerCase() === 'ok';
                                return (
                                  <tr key={pipe.id}>
                                    <th scope="row">{pipe.label}</th>
                                    <td className="knowledge-overview-table-num">{formatCount(pipe.items)}</td>
                                    <td>
                                      <span
                                        className={isOk
                                          ? 'knowledge-overview-pipe-status knowledge-overview-pipe-status--ok'
                                          : 'knowledge-overview-pipe-status knowledge-overview-pipe-status--down'}
                                      >
                                        {pipe.status}
                                      </span>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </ScrollTable>
                      ) : null}
                    </section>

                    <section className="knowledge-overview-card" role="region" aria-label="System health">
                      <div className="knowledge-overview-card-head">
                        <ShieldAlert size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-vault-health" className="knowledge-overview-card-title">Health</h3>
                      </div>
                      <div className="knowledge-overview-pills">
                        <HealthPill label="Broker" statusText="OK" tone="ok" />
                        <HealthPill
                          label="LiveSync"
                          statusText={!b.sync ? 'Not reported' : b.sync.ok ? 'OK' : 'Down'}
                          tone={!b.sync ? 'warn' : b.sync.ok ? 'ok' : 'down'}
                        />
                        <HealthPill
                          label="Backup"
                          statusText={!b.backup ? 'Not reported' : b.backup.ok ? 'OK' : 'Warn'}
                          tone={!b.backup ? 'warn' : b.backup.ok ? 'ok' : 'warn'}
                          age={formatAgeSeconds(b.backup?.ageSeconds)}
                        />
                        <HealthPill
                          label="Restore test"
                          statusText={!b.restoreTest ? 'Not reported' : b.restoreTest.ok ? 'OK' : 'Warn'}
                          tone={!b.restoreTest ? 'warn' : b.restoreTest.ok ? 'ok' : 'warn'}
                          age={formatAgeSeconds(b.restoreTest?.ageSeconds)}
                        />
                        <HealthPill
                          label="Privacy canary"
                          statusText={!b.privacyCanary ? 'Not reported' : b.privacyCanary.clean ? 'clean' : 'alert'}
                          tone={!b.privacyCanary ? 'warn' : b.privacyCanary.clean ? 'ok' : 'down'}
                          age={formatAgeSeconds(b.privacyCanary?.ageSeconds)}
                        />
                        <HealthPill
                          label="Git snapshot"
                          statusText={!b.gitSnapshot ? 'Not reported' : b.gitSnapshot.ok ? 'OK' : 'Down'}
                          tone={!b.gitSnapshot ? 'warn' : b.gitSnapshot.ok ? 'ok' : 'down'}
                          age={formatAgeSeconds(b.gitSnapshot?.ageSeconds)}
                        />
                      </div>
                      {healthIssues.length ? (
                        <ul className="knowledge-overview-health-list">
                          {healthIssues.map((issue) => (
                            <li key={issue.key} className="knowledge-overview-health-item">
                              <span>{issue.label}</span>
                              <strong>{formatCount(issue.count)}</strong>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {b.vaultHealth ? (
                        <p className="knowledge-overview-card-note">
                          {`${formatCount(b.vaultHealth.notesScanned)} scanned · ${formatCount(b.vaultHealth.orphans)} orphans · ${formatCount(b.vaultHealth.wikilinkEdges)} edges`}
                        </p>
                      ) : null}
                    </section>
                  </div>
                </>
              );
            })()
          )}
        </>
      ) : null}

      {data && data.supported && !('mode' in data) && !('board' in data) && data.audience === 'own' ? (
        <>
          {!data.indexComplete || !data.readable ? (
            <p role="status" className="knowledge-overview-banner">
              Your readable vault index is still updating; counts will appear once the index completes.
            </p>
          ) : (
            (() => {
              const r = data.readable;
              const hasOwnCompartments = typeof r.compartments === 'number';

              const ownKpis: KpiTileItem[] = [
                {
                  key: 'notes',
                  label: 'Readable notes',
                  value: formatCount(r.notes),
                  icon: <FileText size={20} />,
                  tone: 'brand',
                },
                {
                  key: 'mocs',
                  label: 'Maps of content',
                  value: formatCount(r.mocs),
                  icon: <Layers size={20} />,
                  tone: 'idea',
                },
                {
                  key: 'documents',
                  label: 'Readable documents',
                  value: formatCount(r.documents),
                  icon: <FileCheck size={20} />,
                  tone: 'positive',
                },
                {
                  key: 'edges',
                  label: 'Wikilink edges',
                  value: formatCount(r.wikilinkEdges),
                  icon: <GitBranch size={20} />,
                  tone: 'brand',
                },
                {
                  key: 'orphans',
                  label: 'Readable unlinked',
                  value: formatCount(r.orphans),
                  detail: 'Notes & docs · Inspect list',
                  icon: <AlertTriangle size={20} />,
                  tone: 'notice',
                  onClick: openOrphanModal,
                  ariaLabel: `Readable unlinked items: ${formatCount(r.orphans)} (notes and documents). Open unlinked items breakdown and list`,
                },
                ...(hasOwnCompartments
                  ? [{
                      key: 'compartments',
                      label: 'Compartments',
                      value: formatCount(r.compartments),
                      icon: <Target size={20} />,
                      tone: 'brand' as const,
                    }]
                  : []),
              ];

              return (
                <>
                  <KpiGrid
                    items={ownKpis}
                    columns={hasOwnCompartments ? 6 : 'auto'}
                    ariaLabel="Your readable metrics"
                  />

                  {r.growth ? (
                    <KnowledgeOverviewGrowthCard
                      growth={r.growth}
                      audience="own"
                      query={growthQuery}
                      loading={loading}
                      onQueryChange={setGrowthQuery}
                    />
                  ) : null}

                  <div className="knowledge-overview-grid-bottom">
                    <section className="knowledge-overview-card" aria-labelledby="ko-own-digestion">
                      <div className="knowledge-overview-card-head">
                        <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-own-digestion" className="knowledge-overview-card-title">Digestion status</h3>
                      </div>
                      <DigestionPanel digestion={data.digestion} />
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-own-health">
                      <div className="knowledge-overview-card-head">
                        <ShieldAlert size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-own-health" className="knowledge-overview-card-title">Readable index health</h3>
                      </div>
                      <div className="knowledge-overview-pills">
                        <HealthPill label="Readable index" statusText="Complete" tone="ok" />
                        <HealthPill
                          label="Digestion"
                          statusText={data.digestion.available ? 'OK' : 'Unavailable'}
                          tone={data.digestion.available ? 'ok' : 'warn'}
                        />
                        {hasOwnCompartments ? (
                          <span className="knowledge-overview-pill knowledge-overview-pill--accent">
                            <Layers size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
                            <span>{`Compartments · ${formatCount(r.compartments)} readable`}</span>
                          </span>
                        ) : null}
                      </div>
                      {data.indexUpdatedAt ? (
                        <p className="knowledge-overview-card-note">{`Index as of ${data.indexUpdatedAt}`}</p>
                      ) : null}
                    </section>
                  </div>

                  <PipelineAndConnectivitySection
                    boardIndexingText="Board SQL (separate)"
                    boardIndexingTone="ok"
                    digestion={data.digestion}
                    notesCount={r.notes}
                    documentsCount={r.documents}
                    unlinkedCount={r.orphans}
                    audience="own"
                    onInspectUnlinked={openOrphanModal}
                  />
                </>
              );
            })()
          )}
          {(!data.indexComplete || !data.readable) ? (
            <section className="knowledge-overview-card" aria-labelledby="ko-own-digestion-pending">
              <div className="knowledge-overview-card-head">
                <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                <h3 id="ko-own-digestion-pending" className="knowledge-overview-card-title">Digestion status</h3>
              </div>
              <DigestionPanel digestion={data.digestion} />
            </section>
          ) : null}
        </>
      ) : null}

      {orphansOpen && activeSource && data && !('mode' in data) && !('board' in data) ? (
        <KnowledgeUnlinkedDialog
          sourceId={activeSource.id}
          sourceName={activeSource.name}
          audience={data.audience}
          estateCount={data.audience === 'estate' && data.supported ? (data.native?.notes?.orphans ?? (data.broker.reachable ? data.broker.vaultHealth?.orphans ?? null : null)) : null}
          estateNotesCount={data.audience === 'estate' && data.supported ? (data.native?.notes?.total ?? (data.broker.reachable ? data.broker.vaultNotes?.total ?? null : null)) : null}
          estateDocumentsCount={data.audience === 'estate' && data.supported ? (data.native?.notes?.documents ?? null) : null}
          ownReadable={data.audience === 'own' && data.supported ? data.readable : null}
          estateGrowth={data.audience === 'estate' && data.supported ? (data.native?.growth ?? null) : null}
          estateByNoteType={data.audience === 'estate' && data.supported ? (data.native?.notes?.byNoteType ?? null) : null}
          graphPredicateVersion={data.supported ? (data.audience === 'estate' ? data.native?.graphPredicateVersion : data.readable?.graphPredicateVersion) : undefined}
          onClose={() => setOrphansOpen(false)}
          onOpenBrowseNotes={onOpenBrowseNotes}
        />
      ) : null}
    </section>
  );
}
