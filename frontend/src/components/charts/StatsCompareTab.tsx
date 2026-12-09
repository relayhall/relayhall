import React, { useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Search, X } from 'lucide-react';
import {
  fetchCompareStats,
  formatAmount,
  formatCount,
  formatSharePercent,
  seriesStaleTimeMs,
  TelemetryApiError,
  type StatsSubjectsResponse,
  type TelemetrySeriesRange,
} from '../../utils/telemetryProjection';
import { ScrollTable } from '../ui/ScrollTable';
import { colorForSeries } from './Axis';

export interface StatsCompareTabProps {
  subjects: StatsSubjectsResponse;
  range: TelemetrySeriesRange;
  selectedCompareSubjects: string[];
  onCompareSubjectsChange: (next: string[]) => void;
}

export const StatsCompareTab: React.FC<StatsCompareTabProps> = ({
  subjects,
  range,
  selectedCompareSubjects,
  onCompareSubjectsChange,
}) => {
  const baseId = useId();
  const [search, setSearch] = useState('');

  const labelByRef = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of subjects.accounts) {
      const label = a.displayName && a.handle && a.displayName !== a.handle
        ? `${a.displayName} (@${a.handle})`
        : a.displayName || (a.handle ? `@${a.handle}` : a.id);
      map.set(`account:${a.id.toLowerCase()}`, label);
    }
    for (const g of subjects.groups) {
      map.set(`group:${g.id.toLowerCase()}`, `${g.name} (${g.memberCount} members)`);
    }
    return map;
  }, [subjects]);

  const query = search.trim().toLowerCase();
  const filteredGroups = useMemo(
    () =>
      subjects.groups
        .filter((g) => !query || g.name.toLowerCase().includes(query) || g.id.toLowerCase().includes(query))
        .slice(0, 30),
    [subjects.groups, query],
  );
  const filteredAccounts = useMemo(
    () =>
      subjects.accounts
        .filter((a) => {
          if (!query) return true;
          return (
            (a.displayName ?? '').toLowerCase().includes(query)
            || (a.handle ?? '').toLowerCase().includes(query)
            || a.id.toLowerCase().includes(query)
          );
        })
        .slice(0, 30),
    [subjects.accounts, query],
  );

  const selectedSet = new Set(selectedCompareSubjects.map((s) => s.toLowerCase()));
  const toggleRef = (ref: string) => {
    const normalized = ref.toLowerCase();
    if (selectedSet.has(normalized)) {
      onCompareSubjectsChange(selectedCompareSubjects.filter((s) => s.toLowerCase() !== normalized));
    } else if (selectedCompareSubjects.length < 6) {
      onCompareSubjectsChange([...selectedCompareSubjects, normalized]);
    }
  };

  const canQuery = selectedCompareSubjects.length >= 2 && selectedCompareSubjects.length <= 6;
  const compareQuery = useQuery({
    queryKey: ['stats-compare', range, ...selectedCompareSubjects],
    queryFn: () => fetchCompareStats(selectedCompareSubjects, range),
    enabled: canQuery,
    staleTime: seriesStaleTimeMs(range),
    retry: (failureCount, err) => {
      if (err instanceof TelemetryApiError && (err.status === 503 || err.status === 404)) return false;
      return failureCount < 1;
    },
  });

  const compareNotReady = compareQuery.error instanceof TelemetryApiError
    && compareQuery.error.code === 'WORK_ROLLUPS_NOT_READY';
  const compareOtherError = !compareNotReady && compareQuery.error instanceof Error
    ? compareQuery.error
    : null;
  const data = compareQuery.data;

  const aiTotalEvents = (data?.subjects ?? []).reduce((acc, s) => acc + s.ai.events, 0);
  const workTotalScore = (s: NonNullable<typeof data>['subjects'][number]): number =>
    s.work.tasksCreated
    + s.work.tasksCompleted
    + s.work.reportsCreated
    + s.work.comments
    + s.work.handovers
    + (s.work.mcpActions ?? 0)
    + s.work.knowledgeNotes
    + s.work.knowledgeDocuments
    + s.work.knowledgeSearches;
  const sumWorkScore = (data?.subjects ?? []).reduce((acc, s) => acc + workTotalScore(s), 0);

  return (
    <section className="stats-compare-tab" aria-label="Compare subjects">
      <div className="stats-compare-picker">
        <div className="stats-compare-picker-header">
          <div>
            <h2>Compare subjects (2 to 6)</h2>
            <p className="telemetry-note">
              Pick 2 to 6 Accounts or Groups to compare AI usage and Work (W1–W12) side by side.
            </p>
          </div>
          <div className="stats-subject-search-box">
            <Search size={16} aria-hidden="true" className="stats-subject-search-icon" />
            <input
              id={`${baseId}-compare-search`}
              type="search"
              aria-label="Search subjects to compare"
              className="stats-subject-search-input"
              placeholder="Filter accounts or groups…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        {selectedCompareSubjects.length > 0 && (
          <ul className="stats-subject-chips" aria-label="Selected subjects to compare">
            {selectedCompareSubjects.map((ref) => {
              const label = labelByRef.get(ref.toLowerCase()) ?? ref;
              return (
                <li key={ref}>
                  <span className="stats-subject-chip">
                    <span>{label}</span>
                    <button
                      type="button"
                      className="stats-subject-chip-remove"
                      aria-label={`Remove ${label} from compare`}
                      onClick={() => toggleRef(ref)}
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}

        <div className="stats-compare-lists">
          {filteredGroups.length > 0 && (
            <div className="stats-subject-dropdown-group">
              <div className="stats-subject-dropdown-heading">Groups</div>
              <ul className="stats-compare-option-grid">
                {filteredGroups.map((g) => {
                  const ref = `group:${g.id.toLowerCase()}`;
                  const checked = selectedSet.has(ref);
                  const disabled = !checked && selectedCompareSubjects.length >= 6;
                  return (
                    <li key={ref}>
                      <label className="stats-subject-option">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleRef(ref)}
                        />
                        <span>{g.name}</span>
                        <span className="stats-subject-meta">{g.memberCount} members</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {filteredAccounts.length > 0 && (
            <div className="stats-subject-dropdown-group">
              <div className="stats-subject-dropdown-heading">Accounts</div>
              <ul className="stats-compare-option-grid">
                {filteredAccounts.map((a) => {
                  const ref = `account:${a.id.toLowerCase()}`;
                  const checked = selectedSet.has(ref);
                  const disabled = !checked && selectedCompareSubjects.length >= 6;
                  return (
                    <li key={ref}>
                      <label className="stats-subject-option">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleRef(ref)}
                        />
                        <span>{labelByRef.get(ref) ?? a.id}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>

      {!canQuery && (
        <div className="chart-empty-card">
          <h3 className="chart-empty-card-title">Select subjects to compare</h3>
          <p className="telemetry-note">
            Select 2 to 6 Accounts or Groups above to view side-by-side AI usage and Work metrics.
          </p>
        </div>
      )}

      {canQuery && compareQuery.isPending && (
        <p className="telemetry-inline-status" role="status" aria-busy="true">
          Loading comparison…
        </p>
      )}

      {compareNotReady && (
        <div className="chart-empty-card">
          <h3 className="chart-empty-card-title">Comparison not ready</h3>
          <p className="telemetry-note">
            Comparison charts for 30 days or longer are available once work rollups are initialized by freeze or backfill.
          </p>
        </div>
      )}

      {compareOtherError && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Comparison could not be read.</strong>
            <p>{compareOtherError.message}</p>
          </div>
        </div>
      )}

      {data && (
        <div className="stats-compare-results">
          <div className="stats-work-notes">
            <p className="telemetry-note">{data.membershipNote}</p>
            {data.overlap && data.overlapNote && (
              <p className="telemetry-note stats-overlap-note" role="status">
                <strong>Member overlap:</strong> {data.overlapNote}
              </p>
            )}
            {data.hasBackfilledDays && (
              <p className="telemetry-note">
                <span className="stats-badge">Backfilled days included</span>{' '}
                Days before recording started were backfilled from current rows.
              </p>
            )}
            {data.hasGapDays && (
              <p className="telemetry-note">
                <span className="stats-badge">MCP retention gap</span>{' '}
                MCP actions on expired retention days are marked Not recorded, never zero.
              </p>
            )}
          </div>

          <figure className="chart-card">
            <div className="chart-card-header">
              <h3 className="chart-card-title">AI usage comparison</h3>
              <p className="chart-card-subtitle">{formatCount(aiTotalEvents)} total events across subjects</p>
            </div>
            {aiTotalEvents > 0 && (
              <div
                className="chart-compare-bar"
                role="img"
                aria-label={`AI usage share: ${data.subjects
                  .filter((s) => s.ai.events > 0)
                  .map((s) => `${s.label} ${formatSharePercent(s.ai.events, aiTotalEvents)}`)
                  .join(', ')}`}
              >
                {data.subjects.map((s, idx) => {
                  if (s.ai.events <= 0) return null;
                  const pct = (s.ai.events / aiTotalEvents) * 100;
                  return (
                    <div
                      key={s.subject}
                      className="chart-compare-segment"
                      style={{ width: `${pct}%`, backgroundColor: colorForSeries({}, idx) }}
                      title={`${s.label}: ${formatCount(s.ai.events)} (${formatSharePercent(s.ai.events, aiTotalEvents)})`}
                    />
                  );
                })}
              </div>
            )}
            <ScrollTable caption="AI usage comparison by subject">
              <table className="telemetry-table">
                <caption className="sr-only">AI usage totals per compared subject</caption>
                <thead>
                  <tr>
                    <th scope="col">Subject</th>
                    <th scope="col" className="telemetry-numeric">Share</th>
                    <th scope="col" className="telemetry-numeric">Events</th>
                    <th scope="col" className="telemetry-numeric">Sessions</th>
                    <th scope="col" className="telemetry-numeric">All tokens</th>
                    <th scope="col" className="telemetry-numeric">Errors</th>
                    <th scope="col">Cost (with basis)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.subjects.map((s, idx) => (
                    <tr key={s.subject}>
                      <th scope="row">
                        <span className="chart-legend-item">
                          <span
                            className="chart-legend-swatch"
                            style={{ backgroundColor: colorForSeries({}, idx) }}
                            aria-hidden="true"
                          />
                          <span>
                            {s.label}
                            {s.memberCount !== null ? ` (${s.memberCount})` : ''}
                          </span>
                        </span>
                      </th>
                      <td className="telemetry-numeric">{formatSharePercent(s.ai.events, aiTotalEvents)}</td>
                      <td className="telemetry-numeric">{formatCount(s.ai.events)}</td>
                      <td className="telemetry-numeric">{formatCount(s.ai.sessions)}</td>
                      <td className="telemetry-numeric">{formatCount(s.ai.allTokens)}</td>
                      <td className="telemetry-numeric">{formatCount(s.ai.errors)}</td>
                      <td>
                        {s.ai.cost.length === 0
                          ? '—'
                          : s.ai.cost
                              .map((c) => `${formatAmount(c.amount)} ${(c.currency ?? '').toUpperCase()} (${c.basis})`.trim())
                              .join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollTable>
          </figure>

          <figure className="chart-card">
            <div className="chart-card-header">
              <h3 className="chart-card-title">Work comparison (W1–W12)</h3>
              <p className="chart-card-subtitle">{formatCount(sumWorkScore)} total tracked work acts</p>
            </div>
            {sumWorkScore > 0 && (
              <div
                className="chart-compare-bar"
                role="img"
                aria-label={`Work activity share: ${data.subjects
                  .map((s) => `${s.label} ${formatSharePercent(workTotalScore(s), sumWorkScore)}`)
                  .join(', ')}`}
              >
                {data.subjects.map((s, idx) => {
                  const score = workTotalScore(s);
                  if (score <= 0) return null;
                  const pct = (score / sumWorkScore) * 100;
                  return (
                    <div
                      key={s.subject}
                      className="chart-compare-segment"
                      style={{ width: `${pct}%`, backgroundColor: colorForSeries({}, idx) }}
                      title={`${s.label}: ${formatCount(score)} (${formatSharePercent(score, sumWorkScore)})`}
                    />
                  );
                })}
              </div>
            )}
            <ScrollTable caption="Work metrics comparison by subject">
              <table className="telemetry-table">
                <caption className="sr-only">W1-W12 work metrics per compared subject</caption>
                <thead>
                  <tr>
                    <th scope="col">Subject</th>
                    <th scope="col" className="telemetry-numeric">Tasks</th>
                    <th scope="col" className="telemetry-numeric">Completions</th>
                    <th scope="col" className="telemetry-numeric">Reports</th>
                    <th scope="col" className="telemetry-numeric">Handovers</th>
                    <th scope="col" className="telemetry-numeric">Comments</th>
                    <th scope="col" className="telemetry-numeric">MCP</th>
                    <th scope="col" className="telemetry-numeric">Notes</th>
                    <th scope="col" className="telemetry-numeric">Docs</th>
                    <th scope="col" className="telemetry-numeric">Searches</th>
                    <th scope="col" className="telemetry-numeric">Active proj.</th>
                    <th scope="col" className="telemetry-numeric">Open proj.</th>
                  </tr>
                </thead>
                <tbody>
                  {data.subjects.map((s, idx) => (
                    <tr key={s.subject}>
                      <th scope="row">
                        <span className="chart-legend-item">
                          <span
                            className="chart-legend-swatch"
                            style={{ backgroundColor: colorForSeries({}, idx) }}
                            aria-hidden="true"
                          />
                          <span>{s.label}</span>
                        </span>
                      </th>
                      <td className="telemetry-numeric">{formatCount(s.work.tasksCreated)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.tasksCompleted)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.reportsCreated)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.handovers)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.comments)}</td>
                      <td className="telemetry-numeric">
                        {s.work.mcpActions === null ? 'Not recorded' : formatCount(s.work.mcpActions)}
                      </td>
                      <td className="telemetry-numeric">{formatCount(s.work.knowledgeNotes)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.knowledgeDocuments)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.knowledgeSearches)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.activeProjects)}</td>
                      <td className="telemetry-numeric">{formatCount(s.work.openProjects)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollTable>
          </figure>
        </div>
      )}
    </section>
  );
};
