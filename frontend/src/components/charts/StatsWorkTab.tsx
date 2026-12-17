import React, { useId, useMemo, useState } from 'react';
import { SearchableSelect } from '../ui/SearchableSelect';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { authenticatedFetch } from '../../utils/auth';
import {
  formatBucketLabel,
  formatCount,
  formatWorkPartialHistoryNotice,
  TELEMETRY_POLL_MS,
  TelemetryApiError,
  WORK_STATS_BY_ESTATE,
  WORK_STATS_BY_OWN,
  type TelemetrySeriesGrain,
  type TelemetrySeriesRange,
  type WorkStatsBy,
  type WorkStatsResponse,
} from '../../utils/telemetryProjection';
import { StatsWorkUsageCostSection } from './StatsWorkUsageCostSection';
import type { KnowledgeSource } from '../knowledge/knowledgeModel';
import { loadContentStatistics, type OverviewLoadResult } from '../knowledge/knowledgeOverview';
import { KpiGrid } from '../ui/KpiGrid';
import { ScrollTable } from '../ui/ScrollTable';
import { colorForSeries, formatAxisCount } from './Axis';
import { ChartTable, type ChartTableColumn, type ChartTableRow } from './ChartTable';
import { SplineAreaChart } from './SplineAreaChart';
import type { StackedSeriesItem } from './StackedBars';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface StatsWorkTabProps {
  isEstate: boolean;
  workBy: WorkStatsBy;
  onWorkByChange: (nextBy: WorkStatsBy) => void;
  actionFilter: string | null;
  onActionFilterChange: (nextAction: string | null) => void;
  projectFilter: string | null;
  onProjectFilterChange: (nextProject: string | null) => void;
  workData?: WorkStatsResponse;
  isLoading: boolean;
  error: unknown;
  range?: TelemetrySeriesRange;
  selectedAccounts?: string[];
  selectedGroups?: string[];
  connectorFilter?: string | null;
  modelFilter?: string | null;
}

interface KnowledgeEstateItem {
  source: KnowledgeSource;
  result: OverviewLoadResult;
}

async function fetchEstateKnowledgeTotals(): Promise<KnowledgeEstateItem[]> {
  const srcRes = await authenticatedFetch(`${API_BASE_URL}/knowledge-sources`);
  if (!srcRes.ok) {
    throw new Error('Failed to load knowledge sources');
  }
  const srcJson = (await srcRes.json()) as { sources?: KnowledgeSource[] };
  const sources = Array.isArray(srcJson.sources) ? srcJson.sources : [];
  if (sources.length === 0) return [];
  const items = await Promise.all(
    sources.map(async (source) => ({
      source,
      result: await loadContentStatistics(source.id),
    })),
  );
  return items;
}

function seriesId(
  entry: { key: string | null; folded?: boolean; unstated?: boolean },
  index: number,
): string {
  if (entry.key) return entry.key;
  if (entry.folded) return '__other__';
  if (entry.unstated) return '__unstated__';
  return `work-series-${index}`;
}

function isBucketBackfilled(
  bucketIso: string,
  grain: TelemetrySeriesGrain,
  backfilledDays: Set<string>,
): boolean {
  if (backfilledDays.size === 0) return false;
  const startDay = bucketIso.slice(0, 10);
  if (grain === 'day' || grain === 'hour' || grain === '6h') {
    return backfilledDays.has(startDay);
  }
  const startMs = Date.parse(`${startDay}T00:00:00.000Z`);
  if (!Number.isFinite(startMs)) return false;
  if (grain === 'week') {
    for (let i = 0; i < 7; i += 1) {
      const day = new Date(startMs + i * 86_400_000).toISOString().slice(0, 10);
      if (backfilledDays.has(day)) return true;
    }
    return false;
  }
  const monthPrefix = startDay.slice(0, 7);
  for (const d of backfilledDays) {
    if (d.startsWith(monthPrefix)) return true;
  }
  return false;
}

function formatMcpCount(val: number | null): string {
  return val === null ? 'Not recorded' : formatCount(val);
}

export const StatsWorkTab: React.FC<StatsWorkTabProps> = ({
  isEstate,
  workBy,
  onWorkByChange,
  actionFilter,
  onActionFilterChange,
  projectFilter,
  onProjectFilterChange,
  workData,
  isLoading,
  error,
  range = '30d',
  selectedAccounts = [],
  selectedGroups = [],
  connectorFilter = null,
  modelFilter = null,
}) => {
  const baseId = useId();
  const [isolatedKey, setIsolatedKey] = useState<string | null>(null);
  const byOptions = isEstate ? WORK_STATS_BY_ESTATE : WORK_STATS_BY_OWN;

  const knowledgeEstateQuery = useQuery({
    queryKey: ['stats-work-knowledge-estate'],
    queryFn: fetchEstateKnowledgeTotals,
    enabled: isEstate,
    refetchInterval: isEstate ? TELEMETRY_POLL_MS : false,
    refetchIntervalInBackground: false,
    retry: false,
  });

  const workNotReady = error instanceof TelemetryApiError && error.code === 'WORK_ROLLUPS_NOT_READY';
  const workOtherError = !workNotReady && error instanceof Error ? error : null;

  const actionOptions = useMemo(() => {
    const names = new Set<string>();
    for (const row of workData?.actionsByTool ?? []) names.add(row.toolName);
    if (actionFilter) names.add(actionFilter);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [workData?.actionsByTool, actionFilter]);

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of workData?.projects ?? []) {
      if (row.projectId) map.set(row.projectId, row.name);
    }
    if (projectFilter && !map.has(projectFilter)) map.set(projectFilter, projectFilter);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [workData?.projects, projectFilter]);

  const backfilledDaysSet = useMemo(() => {
    const set = new Set<string>();
    for (const d of workData?.days ?? []) {
      if (d.origin === 'backfilled') set.add(d.day);
    }
    return set;
  }, [workData?.days]);

  const chartSeries: StackedSeriesItem[] = useMemo(() => {
    if (!workData) return [];
    return workData.series.map((entry, idx) => ({
      key: seriesId(entry, idx),
      label: entry.label,
      color: colorForSeries({ unstated: entry.unstated, folded: entry.folded }, idx),
      values: entry.points.map((pt) => pt.value),
      partialFlags: entry.points.map((pt) => pt.partial),
    }));
  }, [workData]);

  const tableColumns: ChartTableColumn[] = useMemo(
    () => chartSeries.map((s) => ({ key: s.key, label: s.label, numeric: true })),
    [chartSeries],
  );

  const tableRows: ChartTableRow[] = useMemo(() => {
    if (!workData) return [];
    return workData.buckets.map((bucket, b) => {
      const cells: Record<string, string> = {};
      let anyPartial = false;
      workData.series.forEach((entry, idx) => {
        const pt = entry.points[b];
        if (pt?.partial) anyPartial = true;
        const val = pt?.value ?? null;
        cells[seriesId(entry, idx)] = val === null ? 'Not recorded' : formatCount(val);
      });
      const baseLabel = formatBucketLabel(bucket, workData.grain, 'full');
      const tags: string[] = [];
      if (anyPartial) tags.push('in progress');
      if (isBucketBackfilled(bucket, workData.grain, backfilledDaysSet)) tags.push('backfilled');
      return {
        key: bucket,
        label: tags.length > 0 ? `${baseLabel} (${tags.join(', ')})` : baseLabel,
        cells,
      };
    });
  }, [workData, backfilledDaysSet]);

  return (
    <section className="stats-work-tab" aria-label="Work metrics">
      <div className="stats-work-toolbar">
        <fieldset className="stats-page-radio-group">
          <legend className="stats-page-radio-legend">Work by</legend>
          <div className="stats-page-radio-rail">
            {byOptions.map((opt) => {
              const active = workBy === opt.value;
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
                    name="stats-work-by"
                    value={opt.value}
                    checked={active}
                    onChange={() => onWorkByChange(opt.value)}
                    className="stats-page-radio-input"
                  />
                  <span>{opt.label}</span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="stats-work-selects">
          <div className="stats-select-field">
            <label htmlFor={`${baseId}-work-project`} className="stats-filter-label">
              Project
            </label>
            <SearchableSelect
              id={`${baseId}-work-project`}
              value={projectFilter ?? ''}
              onChange={(next) => onProjectFilterChange(next || null)}
              options={[
                { value: '', label: 'All projects' },
                ...projectOptions.map(([id, name]) => ({ value: id, label: name })),
              ]}
            />
          </div>

          <div className="stats-select-field">
            <label htmlFor={`${baseId}-work-action`} className="stats-filter-label">
              Action (W7 MCP)
            </label>
            <SearchableSelect
              id={`${baseId}-work-action`}
              value={actionFilter ?? ''}
              onChange={(next) => onActionFilterChange(next || null)}
              options={[
                { value: '', label: 'All MCP actions' },
                ...actionOptions.map((toolName) => ({ value: toolName, label: toolName })),
              ]}
            />
          </div>
        </div>
      </div>

      {actionFilter && (
        <p className="telemetry-note">
          Action filter (<code>{actionFilter}</code>) applies to Work MCP actions (W7) only; AI usage totals are unchanged.
        </p>
      )}

      {isLoading && !workData && !error && (
        <p className="telemetry-inline-status" role="status" aria-busy="true">
          Loading work metrics…
        </p>
      )}

      {workNotReady && (
        <section className="telemetry-section" aria-label="Work over time">
          <div className="chart-empty-card">
            <h2 className="chart-empty-card-title">Work over time</h2>
            <p className="telemetry-note">
              Work charts for 30 days or longer are available once work rollups are initialized by freeze or backfill.
            </p>
          </div>
        </section>
      )}

      {workOtherError && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Work metrics could not be read.</strong>
            <p>{workOtherError.message}</p>
          </div>
        </div>
      )}

      {workData && !error && (() => {
        const partialHistoryNotice = formatWorkPartialHistoryNotice(workData);
        return (
          <>
            <KpiGrid
              columns="auto"
              ariaLabel="Work totals W1-W12"
              items={[
                { key: 'tasks-created', label: 'Tasks created', value: formatCount(workData.totals.tasksCreated) },
                {
                  key: 'task-completions',
                  label: 'Task completions',
                  detail: 'repeats included',
                  value: formatCount(workData.totals.tasksCompleted),
                  title: 'A Task reopened and completed again counts each time',
                },
                { key: 'reports-created', label: 'Reports created', value: formatCount(workData.totals.reportsCreated) },
                { key: 'with-handover', label: 'With handover', value: formatCount(workData.totals.reportsWithHandover) },
                { key: 'comments', label: 'Comments', value: formatCount(workData.totals.comments) },
                { key: 'handovers', label: 'Handovers', value: formatCount(workData.totals.handovers) },
                { key: 'mcp-actions', label: 'MCP actions', value: formatMcpCount(workData.totals.mcpActions) },
                { key: 'mcp-errors', label: 'MCP action errors', value: formatMcpCount(workData.totals.mcpActionErrors) },
                { key: 'active-projects', label: 'Active projects', value: formatCount(workData.totals.activeProjects) },
                { key: 'open-projects', label: 'Open projects', value: formatCount(workData.totals.openProjects) },
              ]}
            />

          <div className="stats-work-notes">
            {partialHistoryNotice && (
              <p className="telemetry-note">{partialHistoryNotice}</p>
            )}
            {workData.hasBackfilledDays && (
              <p className="telemetry-note">
                <span className="stats-badge">Backfilled days included</span>{' '}
                Days before recording started were backfilled from current rows.
              </p>
            )}
            {workData.hasGapDays && (
              <p className="telemetry-note">
                <span className="stats-badge">MCP retention gap</span>{' '}
                Days older than the MCP action log retention window are marked as Not recorded, never zero.
              </p>
            )}
            {isEstate && workData.unattributedCount > 0 && (
              <p className="telemetry-note">
                Includes {formatCount(workData.unattributedCount)} unattributed work rows (shown to administrators only).
              </p>
            )}
          </div>

          <figure className="chart-card">
            <div className="chart-card-header">
              <div>
                <h2 className="chart-card-title">Work over time</h2>
                <p className="chart-card-subtitle">
                  Stacked W1–W10 activity by {workData.by}
                  {workData.hasBackfilledDays ? ' · includes backfilled buckets' : ''}
                </p>
              </div>
            </div>
            <SplineAreaChart
              buckets={workData.buckets}
              grain={workData.grain}
              series={chartSeries}
              mode="area"
              ariaLabel={`Work over time by ${workData.by}`}
              notRecordedLabel="Not recorded"
              yFormat={(v) => formatAxisCount(v)}
              valueFormat={(v) => formatCount(v)}
              isolatedKey={isolatedKey}
              onToggleIsolate={(k) => setIsolatedKey((prev) => (prev === k ? null : k))}
            />
            <ChartTable
              caption={`Work over time by ${workData.by}`}
              columns={tableColumns}
              rows={tableRows}
              note="A Task reopened and completed again counts each time. Group figures use current membership."
            />
          </figure>

          <div className="stats-breakdowns-masonry">
            <section className="telemetry-section stats-masonry-card" aria-labelledby="stats-work-actions-heading">
              <h2 id="stats-work-actions-heading">Actions by tool</h2>
              {workData.actionsByTool.length === 0 ? (
                <p className="telemetry-inline-status">No MCP actions recorded in this window.</p>
              ) : (
                <ScrollTable caption="Work MCP actions by tool">
                  <table className="telemetry-table">
                    <caption className="sr-only">MCP tool calls and errors</caption>
                    <thead>
                      <tr>
                        <th scope="col">Tool</th>
                        <th scope="col" className="telemetry-numeric">Actions</th>
                        <th scope="col" className="telemetry-numeric">Errors</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workData.actionsByTool.map((row) => (
                        <tr key={row.toolName}>
                          <th scope="row" className="telemetry-mono">{row.toolName}</th>
                          <td className="telemetry-numeric">{formatCount(row.actions)}</td>
                          <td className="telemetry-numeric">{formatCount(row.errors)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollTable>
              )}
            </section>

            <section className="telemetry-section stats-masonry-card" aria-labelledby="stats-work-knowledge-heading">
              <h2 id="stats-work-knowledge-heading">Knowledge</h2>
              <dl className="telemetry-stat-grid">
                <div className="telemetry-stat">
                  <dt>Notes committed</dt>
                  <dd>{formatCount(workData.totals.knowledgeNotes)}</dd>
                </div>
                <div className="telemetry-stat">
                  <dt>Documents committed</dt>
                  <dd>{formatCount(workData.totals.knowledgeDocuments)}</dd>
                </div>
                <div className="telemetry-stat">
                  <dt>Searches</dt>
                  <dd>{formatCount(workData.totals.knowledgeSearches)}</dd>
                </div>
              </dl>

              {isEstate && (
                <div className="stats-knowledge-estate">
                  <h3>Estate content totals</h3>
                  {knowledgeEstateQuery.isPending && (
                    <p className="telemetry-inline-status">Loading content statistics…</p>
                  )}
                  {knowledgeEstateQuery.isError && (
                    <p className="telemetry-inline-status">Content statistics unavailable.</p>
                  )}
                  {!knowledgeEstateQuery.isPending && !knowledgeEstateQuery.isError && (
                    (knowledgeEstateQuery.data ?? []).length === 0 ? (
                      <p className="telemetry-inline-status">No knowledge sources configured.</p>
                    ) : (
                      <ul className="stats-knowledge-source-list">
                        {(knowledgeEstateQuery.data ?? []).map(({ source, result }) => {
                          if (!result.ok) {
                            return (
                              <li key={source.id} className="stats-knowledge-source-item">
                                <strong>{source.name}</strong>: Content statistics unavailable
                              </li>
                            );
                          }
                          if (!result.data.supported) {
                            return (
                              <li key={source.id} className="stats-knowledge-source-item">
                                <strong>{source.name}</strong>: Content statistics not supported
                              </li>
                            );
                          }
                          if (result.data.audience !== 'estate' || 'mode' in result.data) {
                            return (
                              <li key={source.id} className="stats-knowledge-source-item">
                                <strong>{source.name}</strong>: Content statistics unavailable
                              </li>
                            );
                          }
                          if ('board' in result.data) {
                            const b = result.data.board;
                            return (
                              <li key={source.id} className="stats-knowledge-source-item">
                                <strong>{source.name}</strong>:{' '}
                                {`${formatCount(b.kpis.reports.active)} reports · ${formatCount(b.kpis.tasks.active)} tasks · ${formatCount(b.kpis.projects.active)} projects`}
                              </li>
                            );
                          }
                          const brokerNotes = result.data.broker.reachable
                            ? result.data.broker.vaultNotes?.total ?? null
                            : null;
                          const nativeNotes = result.data.native?.available
                            ? result.data.native.notes?.total ?? null
                            : null;
                          const nativeDocs = result.data.native?.available
                            ? result.data.native.notes?.documents ?? null
                            : null;
                          const nativeMocs = result.data.native?.available
                            ? result.data.native.notes?.mocs ?? null
                            : null;
                          const totalNotes = nativeNotes ?? brokerNotes;
                          if (totalNotes === null && !result.data.digestion.available) {
                            return (
                              <li key={source.id} className="stats-knowledge-source-item">
                                <strong>{source.name}</strong>: Content statistics unavailable
                              </li>
                            );
                          }
                          return (
                            <li key={source.id} className="stats-knowledge-source-item">
                              <strong>{source.name}</strong>:{' '}
                              {totalNotes !== null ? `${formatCount(totalNotes)} notes` : 'Notes unavailable'}
                              {nativeDocs !== null ? ` · ${formatCount(nativeDocs)} documents` : ''}
                              {nativeMocs !== null ? ` · ${formatCount(nativeMocs)} MOCs` : ''}
                              {result.data.digestion.available && typeof result.data.digestion.digested === 'number'
                                ? ` · ${formatCount(result.data.digestion.digested)} digested`
                                : ''}
                            </li>
                          );
                        })}
                      </ul>
                    )
                  )}
                </div>
              )}
            </section>

            <section
              className="telemetry-section stats-masonry-card stats-masonry-card--full"
              aria-labelledby="stats-work-projects-heading"
            >
              <h2 id="stats-work-projects-heading">Projects</h2>
              <p className="telemetry-note">
                {formatCount(workData.totals.activeProjects)} active project(s) with W1–W9 activity in window ·{' '}
                {formatCount(workData.totals.openProjects)} open project(s).
              </p>
              {workData.projects.length === 0 ? (
                <p className="telemetry-inline-status">No project-linked work recorded in this window.</p>
              ) : (
                <ScrollTable caption="Work metrics by project">
                  <table className="telemetry-table">
                    <caption className="sr-only">Project work totals</caption>
                    <thead>
                      <tr>
                        <th scope="col">Project</th>
                        <th scope="col" className="telemetry-numeric">Tasks</th>
                        <th scope="col" className="telemetry-numeric">Completions</th>
                        <th scope="col" className="telemetry-numeric">Reports</th>
                        <th scope="col" className="telemetry-numeric">Comments</th>
                        <th scope="col" className="telemetry-numeric">MCP</th>
                        <th scope="col" className="telemetry-numeric">Knowledge</th>
                        <th scope="col" className="telemetry-numeric">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workData.projects.map((p) => (
                        <tr key={p.projectId ?? '__none__'}>
                          <th scope="row">{p.name}</th>
                          <td className="telemetry-numeric">{formatCount(p.tasksCreated)}</td>
                          <td className="telemetry-numeric">{formatCount(p.tasksCompleted)}</td>
                          <td className="telemetry-numeric">{formatCount(p.reportsCreated)}</td>
                          <td className="telemetry-numeric">{formatCount(p.comments)}</td>
                          <td className="telemetry-numeric">{formatCount(p.mcpActions)}</td>
                          <td className="telemetry-numeric">
                            {formatCount(p.knowledgeNotes + p.knowledgeDocuments)}
                          </td>
                          <td className="telemetry-numeric">{formatCount(p.total)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollTable>
              )}
            </section>
          </div>
        </>
        );
      })()}

      <StatsWorkUsageCostSection
        workBy={workBy}
        isEstate={isEstate}
        range={range}
        selectedAccounts={selectedAccounts}
        selectedGroups={selectedGroups}
        connectorFilter={connectorFilter}
        modelFilter={modelFilter}
        projectFilter={projectFilter}
      />
    </section>
  );
};
