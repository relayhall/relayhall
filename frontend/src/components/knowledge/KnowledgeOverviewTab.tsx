import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  TrendingUp,
  XCircle,
} from 'lucide-react';
import { Button } from '../Button';
import type { KnowledgeSource } from './knowledgeModel';
import {
  buildSourceAndTierBars,
  buildVectorCollectionRows,
  formatAgeSeconds,
  formatBytes,
  formatChartDate,
  formatCount,
  formatDecimal,
  loadContentStatistics,
  selectPreferredOverviewSource,
  type DigestionStatusCounts,
  type EstateBrokerReachableStats,
  type OverviewBarRow,
  type OverviewLoadResult,
} from './knowledgeOverview';
import './KnowledgeOverviewTab.css';

interface KnowledgeOverviewTabProps {
  sources: readonly KnowledgeSource[];
  sourcesLoaded: boolean;
  initialSourceId?: string;
  onSourceChange?: (sourceId: string | undefined) => void;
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

function barFillClass(kind: OverviewBarRow['kind'] | 'issue'): string {
  if (kind === 'tier') return 'knowledge-overview-bar-fill knowledge-overview-bar-fill--tier';
  if (kind === 'personal') return 'knowledge-overview-bar-fill knowledge-overview-bar-fill--personal';
  if (kind === 'issue') return 'knowledge-overview-bar-fill knowledge-overview-bar-fill--issue';
  return 'knowledge-overview-bar-fill knowledge-overview-bar-fill--source';
}

function DigestionPanel({ digestion, showTitle = true }: { digestion: DigestionStatusCounts; showTitle?: boolean }) {
  if (!digestion.available) {
    return (
      <div className="knowledge-overview-digestion">
        {showTitle ? <h4 className="knowledge-overview-digestion-title">Document Digestion Status</h4> : null}
        <p className="knowledge-overview-card-note">Document digestion queue is unavailable for this source.</p>
      </div>
    );
  }
  return (
    <div className="knowledge-overview-digestion">
      {showTitle ? <h4 className="knowledge-overview-digestion-title">Document Digestion Status</h4> : null}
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

function NotesOverTimeChart({ series }: { series: EstateBrokerReachableStats['notesOverTime'] }) {
  if (!series.length) {
    return (
      <p className="knowledge-overview-card-note">
        Daily vault growth history is not available yet.
      </p>
    );
  }

  const width = 520;
  const height = 210;
  const padLeft = 48;
  const padRight = 16;
  const padTop = 14;
  const padBottom = 28;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  const maxVal = Math.max(
    1,
    ...series.map((pt) => Math.max(pt.notes, pt.orphans)),
  );
  const niceMax = Math.ceil(maxVal / 1000) * 1000 || maxVal;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(niceMax * f));

  const xAt = (i: number) => (
    series.length === 1
      ? padLeft + innerW / 2
      : padLeft + (i / (series.length - 1)) * innerW
  );
  const yAt = (v: number) => padTop + innerH - (v / niceMax) * innerH;

  const notesPoints = series.map((pt, i) => `${xAt(i).toFixed(1)},${yAt(pt.notes).toFixed(1)}`).join(' ');
  const orphansPoints = series.map((pt, i) => `${xAt(i).toFixed(1)},${yAt(pt.orphans).toFixed(1)}`).join(' ');
  const firstX = xAt(0).toFixed(1);
  const lastX = xAt(series.length - 1).toFixed(1);
  const baseY = (padTop + innerH).toFixed(1);
  const areaPoints = `${firstX},${baseY} ${notesPoints} ${lastX},${baseY}`;

  const labelIndices = series.length <= 5
    ? series.map((_, i) => i)
    : [0, Math.floor((series.length - 1) * 0.25), Math.floor((series.length - 1) * 0.5), Math.floor((series.length - 1) * 0.75), series.length - 1];
  const uniqueLabels = [...new Set(labelIndices)];

  return (
    <>
      <svg
        className="knowledge-overview-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Notes over time chart across ${series.length} dates`}
      >
        {ticks.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={tick}>
              <line x1={padLeft} y1={y} x2={width - padRight} y2={y} className="knowledge-overview-chart-grid" />
              <text x={padLeft - 6} y={y + 4} textAnchor="end" className="knowledge-overview-chart-axis">
                {tick}
              </text>
            </g>
          );
        })}
        <polygon points={areaPoints} className="knowledge-overview-chart-area" />
        <polyline points={notesPoints} className="knowledge-overview-chart-notes" />
        <polyline points={orphansPoints} className="knowledge-overview-chart-orphans" />
        {uniqueLabels.map((idx) => (
          <text
            key={idx}
            x={xAt(idx)}
            y={height - 6}
            textAnchor="middle"
            className="knowledge-overview-chart-axis"
          >
            {formatChartDate(series[idx].date)}
          </text>
        ))}
      </svg>
      <div className="knowledge-overview-legend">
        <span className="knowledge-overview-legend-item">
          <span className="knowledge-overview-legend-swatch knowledge-overview-legend-swatch--notes" aria-hidden="true" />
          notes in vault
        </span>
        <span className="knowledge-overview-legend-item">
          <span className="knowledge-overview-legend-swatch knowledge-overview-legend-swatch--orphans" aria-hidden="true" />
          orphans
        </span>
      </div>
    </>
  );
}

export function KnowledgeOverviewTab({
  sources,
  sourcesLoaded,
  initialSourceId,
  onSourceChange,
}: KnowledgeOverviewTabProps) {
  const [selectedId, setSelectedId] = useState<string | undefined>(initialSourceId);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<OverviewLoadResult | null>(null);

  const activeSource = useMemo(
    () => selectPreferredOverviewSource(sources, selectedId),
    [sources, selectedId],
  );

  useEffect(() => {
    if (!sourcesLoaded) return;
    const nextId = activeSource?.id;
    if (nextId !== selectedId) {
      setSelectedId(nextId);
    }
    onSourceChange?.(nextId);
  }, [sourcesLoaded, activeSource, selectedId, onSourceChange]);

  useEffect(() => {
    if (!sourcesLoaded || !activeSource) {
      setResult(null);
      return;
    }
    let live = true;
    setLoading(true);
    void loadContentStatistics(activeSource.id).then((res) => {
      if (!live) return;
      setResult(res);
      setLoading(false);
    });
    return () => { live = false; };
  }, [sourcesLoaded, activeSource, attempt]);

  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const handleSourceSelect = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const next = event.target.value || undefined;
    setSelectedId(next);
    onSourceChange?.(next);
  };

  const data = result && result.ok ? result.data : null;

  return (
    <section className="knowledge-overview" aria-labelledby="knowledge-overview-heading">
      <div className="knowledge-overview-toolbar">
        <div className="knowledge-overview-title-group">
          <Brain size={20} className="knowledge-overview-title-icon" aria-hidden="true" />
          <h2 id="knowledge-overview-heading" className="knowledge-overview-title">Second Brain</h2>
          {data ? (
            <span className="knowledge-overview-scope-badge">
              {data.audience === 'estate' ? 'Estate overview' : 'Your readable view'}
            </span>
          ) : null}
        </div>
        <div className="knowledge-overview-actions">
          {sources.length > 1 && activeSource ? (
            <>
              <label htmlFor="knowledge-overview-source" className="knowledge-overview-source-label">
                Source
              </label>
              <select
                id="knowledge-overview-source"
                className="knowledge-overview-select"
                value={activeSource.id}
                onChange={handleSourceSelect}
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </>
          ) : null}
          <Button
            variant="secondary"
            size="compact"
            icon={<RefreshCw size={16} aria-hidden="true" />}
            disabled={!activeSource || loading}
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

      {sourcesLoaded && activeSource && loading && !data ? (
        <p role="status" className="knowledge-overview-banner">Loading Second Brain overview for {activeSource.name}…</p>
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
            {data.sourceName} does not expose Second Brain content or digestion statistics.
          </p>
        </section>
      ) : null}

      {data && data.supported && data.audience === 'estate' ? (
        <>
          {!data.broker.reachable ? (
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
                Knowledge Fabric broker is currently unreachable; vault metrics are unavailable until the broker responds.
              </p>
              <section className="knowledge-overview-card">
                <div className="knowledge-overview-card-head">
                  <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                  <h3 className="knowledge-overview-card-title">Document Digestion Status</h3>
                </div>
                <DigestionPanel digestion={data.digestion} showTitle={false} />
              </section>
            </>
          ) : (
            (() => {
              const b = data.broker;
              const bars = buildSourceAndTierBars(b.vaultNotes);
              const maxBar = Math.max(1, ...bars.map((r) => r.count));
              const vectorRows = buildVectorCollectionRows(b.vectors);
              const healthIssues = b.vaultHealth ? [
                { key: 'brokenLinks', label: 'broken links', count: b.vaultHealth.brokenLinks ?? 0, hasValue: b.vaultHealth.brokenLinks !== null },
                { key: 'missingFrontmatter', label: 'missing frontmatter', count: b.vaultHealth.missingFrontmatter ?? 0, hasValue: b.vaultHealth.missingFrontmatter !== null },
                { key: 'staleNotes', label: 'stale notes', count: b.vaultHealth.staleNotes ?? 0, hasValue: b.vaultHealth.staleNotes !== null },
                { key: 'duplicates', label: 'duplicates', count: b.vaultHealth.duplicates ?? 0, hasValue: b.vaultHealth.duplicates !== null },
              ] : [];
              const maxIssue = Math.max(1, ...healthIssues.map((h) => h.count));

              return (
                <>
                  <div className="knowledge-overview-pills" role="region" aria-label="System health">
                    <HealthPill label="Broker" statusText="OK" tone="ok" />
                    <HealthPill
                      label="LiveSync"
                      statusText={b.sync?.ok ? 'OK' : 'Down'}
                      tone={b.sync?.ok ? 'ok' : 'down'}
                    />
                    <HealthPill
                      label="Backup"
                      statusText={b.backup?.ok ? 'OK' : 'Warn'}
                      tone={b.backup?.ok ? 'ok' : 'warn'}
                      age={formatAgeSeconds(b.backup?.ageSeconds)}
                    />
                    <HealthPill
                      label="Restore test"
                      statusText={b.restoreTest?.ok ? 'OK' : 'Warn'}
                      tone={b.restoreTest?.ok ? 'ok' : 'warn'}
                      age={formatAgeSeconds(b.restoreTest?.ageSeconds)}
                    />
                    <HealthPill
                      label="Privacy canary"
                      statusText={b.privacyCanary?.clean ? 'clean' : 'alert'}
                      tone={b.privacyCanary?.clean ? 'ok' : 'down'}
                      age={formatAgeSeconds(b.privacyCanary?.ageSeconds)}
                    />
                    <HealthPill
                      label="Git snapshot"
                      statusText={b.gitSnapshot?.ok ? 'OK' : 'Down'}
                      tone={b.gitSnapshot?.ok ? 'ok' : 'down'}
                      age={formatAgeSeconds(b.gitSnapshot?.ageSeconds)}
                    />
                  </div>

                  <div className="knowledge-overview-kpis" role="region" aria-label="Key metrics">
                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--brand" aria-hidden="true">
                        <FileText size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(b.vaultNotes?.total)}</div>
                        <div className="knowledge-overview-kpi-label">Notes in the vault</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--idea" aria-hidden="true">
                        <Layers size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(b.vectors?.ledgerChunks)}</div>
                        <div className="knowledge-overview-kpi-label">Vector chunks indexed</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--positive" aria-hidden="true">
                        <Target size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatDecimal(b.retrievalEval?.hybridMrr)}</div>
                        <div className="knowledge-overview-kpi-label">
                          {b.retrievalEval?.evalDate ? `Hybrid MRR (eval ${b.retrievalEval.evalDate})` : 'Hybrid MRR'}
                        </div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--positive" aria-hidden="true">
                        <Gauge size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatDecimal(b.retrievalEval?.recallAt5)}</div>
                        <div className="knowledge-overview-kpi-label">Recall@5 (hybrid)</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--notice" aria-hidden="true">
                        <Database size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatBytes(b.sync?.couchdbVaultSizeBytes)}</div>
                        <div className="knowledge-overview-kpi-label">CouchDB vault size</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--brand" aria-hidden="true">
                        <HardDrive size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">
                          {b.storage?.usedBytes != null && b.storage?.totalBytes != null
                            ? `${formatBytes(b.storage.usedBytes)} / ${formatBytes(b.storage.totalBytes)}`
                            : '—'}
                        </div>
                        <div className="knowledge-overview-kpi-label">
                          {b.storage?.usedPercent != null
                            ? `Vault storage used (${Math.round(b.storage.usedPercent)}%)`
                            : 'Vault storage used'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="knowledge-overview-grid-top">
                    <section className="knowledge-overview-card" aria-labelledby="ko-notes-by-source">
                      <div className="knowledge-overview-card-head">
                        <FileText size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-notes-by-source" className="knowledge-overview-card-title">Notes by source &amp; save tier</h3>
                      </div>
                      {bars.length ? (
                        <div className="knowledge-overview-bars">
                          {bars.map((row) => (
                            <div className="knowledge-overview-bar-row" key={row.key}>
                              <span className="knowledge-overview-bar-label">{row.label}</span>
                              <div className="knowledge-overview-bar-track" aria-hidden="true">
                                <div
                                  className={barFillClass(row.kind)}
                                  style={{ width: `${Math.max(2, Math.round((row.count / maxBar) * 100))}%` }}
                                />
                              </div>
                              <span className="knowledge-overview-bar-value">{formatCount(row.count)}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="knowledge-overview-card-note">No note breakdown reported.</p>
                      )}
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-vector-index">
                      <div className="knowledge-overview-card-head">
                        <Database size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-vector-index" className="knowledge-overview-card-title">Vector index (per collection)</h3>
                      </div>
                      {vectorRows.length ? (
                        <div className="knowledge-overview-table-wrap">
                          <table className="knowledge-overview-table" aria-label="Vector index per collection">
                            <thead>
                              <tr>
                                <th scope="col">Collection</th>
                                <th scope="col" className="knowledge-overview-table-num">Notes</th>
                                <th scope="col" className="knowledge-overview-table-num">Chunks (ledger)</th>
                                <th scope="col" className="knowledge-overview-table-num">Points (live qdrant)</th>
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
                        </div>
                      ) : (
                        <p className="knowledge-overview-card-note">Vector collection counts are unavailable.</p>
                      )}
                      <p className="knowledge-overview-card-note">
                        Ledger counts are authoritative; live points can drift slightly above (superseded chunks).
                      </p>
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-pipelines">
                      <div className="knowledge-overview-card-head">
                        <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-pipelines" className="knowledge-overview-card-title">Ingestion &amp; Document Digestion Pipelines</h3>
                      </div>
                      {b.pipelines.length ? (
                        <div className="knowledge-overview-table-wrap">
                          <table className="knowledge-overview-table" aria-label="Ingestion pipelines">
                            <thead>
                              <tr>
                                <th scope="col">Pipeline</th>
                                <th scope="col">Last run</th>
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
                                    <td>{formatAgeSeconds(pipe.ageSeconds) || '—'}</td>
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
                        </div>
                      ) : (
                        <p className="knowledge-overview-card-note">No pipeline runs reported.</p>
                      )}
                      <DigestionPanel digestion={data.digestion} />
                    </section>
                  </div>

                  <div className="knowledge-overview-grid-bottom">
                    <section className="knowledge-overview-card" aria-labelledby="ko-vault-health">
                      <div className="knowledge-overview-card-head">
                        <ShieldAlert size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-vault-health" className="knowledge-overview-card-title">Vault health issues</h3>
                      </div>
                      {healthIssues.length ? (
                        <div className="knowledge-overview-bars">
                          {healthIssues.map((issue) => (
                            <div className="knowledge-overview-bar-row" key={issue.key}>
                              <span className="knowledge-overview-bar-label">{issue.label}</span>
                              <div className="knowledge-overview-bar-track" aria-hidden="true">
                                <div
                                  className={barFillClass('issue')}
                                  style={{ width: `${issue.hasValue && issue.count > 0 ? Math.max(2, Math.round((issue.count / maxIssue) * 100)) : 0}%` }}
                                />
                              </div>
                              <span className="knowledge-overview-bar-value">
                                {issue.hasValue ? formatCount(issue.count) : '—'}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="knowledge-overview-card-note">Vault health breakdown unavailable.</p>
                      )}
                      {b.vaultHealth ? (
                        <p className="knowledge-overview-card-note">
                          {formatCount(b.vaultHealth.notesScanned)} notes scanned &middot; {formatCount(b.vaultHealth.orphans)} orphans &middot; {formatCount(b.vaultHealth.wikilinkEdges)} wikilink edges (import-heavy vault — links accrue as notes get curated).
                        </p>
                      ) : null}
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-notes-over-time">
                      <div className="knowledge-overview-card-head">
                        <TrendingUp size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-notes-over-time" className="knowledge-overview-card-title">Notes over time</h3>
                      </div>
                      <NotesOverTimeChart series={b.notesOverTime} />
                      <p className="knowledge-overview-card-note">
                        Vault growth from the health cron&apos;s gauges. A sudden jump usually means a connector import; a dip means notes were removed or a scan failed.
                      </p>
                    </section>
                  </div>
                </>
              );
            })()
          )}
        </>
      ) : null}

      {data && data.supported && data.audience === 'own' ? (
        <>
          {!data.indexComplete || !data.readable ? (
            <p role="status" className="knowledge-overview-banner">
              Your readable vault index is still updating; counts will appear once the index completes.
            </p>
          ) : (
            (() => {
              const r = data.readable;
              const ownBars: OverviewBarRow[] = [
                { key: 'shared', label: 'shared', count: r.byTier.shared, kind: 'tier' },
                { key: 'public', label: 'public', count: r.byTier.public, kind: 'tier' },
                { key: 'groups', label: 'groups', count: r.byTier.groups, kind: 'tier' },
                { key: 'projects', label: 'projects', count: r.byTier.projects, kind: 'tier' },
                { key: 'sources', label: 'sources', count: r.byTier.sources, kind: 'source' },
                { key: 'personal', label: 'personal (yours)', count: r.byTier.personal, kind: 'personal' },
              ];
              const maxOwn = Math.max(1, ...ownBars.map((row) => row.count));

              return (
                <>
                  <div className="knowledge-overview-kpis--own" role="region" aria-label="Your readable metrics">
                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--brand" aria-hidden="true">
                        <FileText size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(r.notes)}</div>
                        <div className="knowledge-overview-kpi-label">Readable notes</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--idea" aria-hidden="true">
                        <Layers size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(r.mocs)}</div>
                        <div className="knowledge-overview-kpi-label">Maps of content</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--positive" aria-hidden="true">
                        <FileCheck size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(r.documents)}</div>
                        <div className="knowledge-overview-kpi-label">Readable documents</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--brand" aria-hidden="true">
                        <GitBranch size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(r.wikilinkEdges)}</div>
                        <div className="knowledge-overview-kpi-label">Wikilink edges</div>
                      </div>
                    </div>

                    <div className="knowledge-overview-kpi">
                      <span className="knowledge-overview-kpi-icon knowledge-overview-kpi-icon--notice" aria-hidden="true">
                        <AlertTriangle size={20} />
                      </span>
                      <div className="knowledge-overview-kpi-body">
                        <div className="knowledge-overview-kpi-value">{formatCount(r.orphans)}</div>
                        <div className="knowledge-overview-kpi-label">Readable orphans</div>
                      </div>
                    </div>
                  </div>

                  <div className="knowledge-overview-grid-bottom">
                    <section className="knowledge-overview-card" aria-labelledby="ko-own-tiers">
                      <div className="knowledge-overview-card-head">
                        <FileText size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-own-tiers" className="knowledge-overview-card-title">Readable notes by save tier</h3>
                      </div>
                      <div className="knowledge-overview-bars">
                        {ownBars.map((row) => (
                          <div className="knowledge-overview-bar-row" key={row.key}>
                            <span className="knowledge-overview-bar-label">{row.label}</span>
                            <div className="knowledge-overview-bar-track" aria-hidden="true">
                              <div
                                className={barFillClass(row.kind)}
                                style={{ width: `${row.count > 0 ? Math.max(2, Math.round((row.count / maxOwn) * 100)) : 0}%` }}
                              />
                            </div>
                            <span className="knowledge-overview-bar-value">{formatCount(row.count)}</span>
                          </div>
                        ))}
                      </div>
                      {data.indexUpdatedAt ? (
                        <p className="knowledge-overview-card-note">Index as of {data.indexUpdatedAt}</p>
                      ) : null}
                    </section>

                    <section className="knowledge-overview-card" aria-labelledby="ko-own-digestion">
                      <div className="knowledge-overview-card-head">
                        <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                        <h3 id="ko-own-digestion" className="knowledge-overview-card-title">Your Document Digestion Status</h3>
                      </div>
                      <DigestionPanel digestion={data.digestion} showTitle={false} />
                    </section>
                  </div>
                </>
              );
            })()
          )}
          {(!data.indexComplete || !data.readable) ? (
            <section className="knowledge-overview-card">
              <div className="knowledge-overview-card-head">
                <Activity size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                <h3 className="knowledge-overview-card-title">Your Document Digestion Status</h3>
              </div>
              <DigestionPanel digestion={data.digestion} showTitle={false} />
            </section>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
