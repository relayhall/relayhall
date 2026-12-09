import React, { useId, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import type {
  StatsSubjectsResponse,
  TelemetryStats,
} from '../../utils/telemetryProjection';

export interface StatsSubjectBarProps {
  subjects: StatsSubjectsResponse;
  stats?: TelemetryStats;
  selectedAccounts: string[];
  selectedGroups: string[];
  connector: string | null;
  model: string | null;
  harness: string | null;
  project: string | null;
  action: string | null;
  onToggleAccount: (id: string) => void;
  onToggleGroup: (id: string) => void;
  onConnectorChange: (connector: string | null) => void;
  onModelChange: (model: string | null) => void;
  onHarnessChange: (harness: string | null) => void;
  onClearAll: () => void;
}

function accountDisplayLabel(a: { id: string; displayName: string | null; handle: string | null }): string {
  if (a.displayName && a.handle && a.displayName !== a.handle) {
    return `${a.displayName} (@${a.handle})`;
  }
  return a.displayName || (a.handle ? `@${a.handle}` : a.id);
}

export const StatsSubjectBar: React.FC<StatsSubjectBarProps> = ({
  subjects,
  stats,
  selectedAccounts,
  selectedGroups,
  connector,
  model,
  harness,
  project,
  action,
  onToggleAccount,
  onToggleGroup,
  onConnectorChange,
  onModelChange,
  onHarnessChange,
  onClearAll,
}) => {
  const baseId = useId();
  const [search, setSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);

  const accountMap = useMemo(
    () => new Map(subjects.accounts.map((a) => [a.id.toLowerCase(), a])),
    [subjects.accounts],
  );
  const groupMap = useMemo(
    () => new Map(subjects.groups.map((g) => [g.id.toLowerCase(), g])),
    [subjects.groups],
  );

  const query = search.trim().toLowerCase();
  const matchingAccounts = useMemo(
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
        .slice(0, 40),
    [subjects.accounts, query],
  );
  const matchingGroups = useMemo(
    () =>
      subjects.groups
        .filter((g) => {
          if (!query) return true;
          return g.name.toLowerCase().includes(query) || g.id.toLowerCase().includes(query);
        })
        .slice(0, 40),
    [subjects.groups, query],
  );

  const connectorOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of stats?.coverage ?? []) {
      const label = row.connectorDisplayName || row.connectorHandle || row.connectorId;
      map.set(row.connectorId, label);
    }
    if (connector && !map.has(connector)) map.set(connector, connector);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [stats?.coverage, connector]);

  const modelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const row of stats?.modelMix ?? []) {
      if (row.model) set.add(row.model);
    }
    if (model) set.add(model);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [stats?.modelMix, model]);

  const harnessOptions = useMemo(() => {
    const set = new Set<string>();
    for (const row of stats?.coverage ?? []) {
      if (row.sourceProduct) set.add(row.sourceProduct);
    }
    for (const row of stats?.modelMixByHarness ?? []) {
      if (row.sourceProduct) set.add(row.sourceProduct);
    }
    if (harness) set.add(harness);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [stats?.coverage, stats?.modelMixByHarness, harness]);

  const hasAnyFilter =
    selectedAccounts.length > 0
    || selectedGroups.length > 0
    || Boolean(connector)
    || Boolean(model)
    || Boolean(harness)
    || Boolean(project)
    || Boolean(action);

  const accountSet = new Set(selectedAccounts.map((id) => id.toLowerCase()));
  const groupSet = new Set(selectedGroups.map((id) => id.toLowerCase()));

  return (
    <section className="stats-subject-bar" aria-label="Subject and dimension filters">
      <div className="stats-subject-bar-row">
        <div className="stats-subject-picker-wrap">
          <label htmlFor={`${baseId}-subject-search`} className="stats-filter-label">
            Accounts and groups
          </label>
          <div className="stats-subject-input-row">
            <div className="stats-subject-search-box">
              <Search size={16} aria-hidden="true" className="stats-subject-search-icon" />
              <input
                id={`${baseId}-subject-search`}
                type="search"
                className="stats-subject-search-input"
                placeholder="Search accounts or groups…"
                value={search}
                onFocus={() => setPickerOpen(true)}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPickerOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setPickerOpen(false);
                }}
              />
            </div>
            <button
              type="button"
              className="stats-subject-toggle-btn"
              aria-expanded={pickerOpen}
              aria-controls={`${baseId}-subject-list`}
              onClick={() => setPickerOpen((prev) => !prev)}
            >
              {pickerOpen ? 'Done' : 'Browse'}
            </button>
          </div>

          {pickerOpen && (
            <div
              id={`${baseId}-subject-list`}
              className="stats-subject-dropdown"
              role="region"
              aria-label="Accounts and groups options"
            >
              {matchingGroups.length > 0 && (
                <div className="stats-subject-dropdown-group">
                  <div className="stats-subject-dropdown-heading">Groups</div>
                  <ul className="stats-subject-option-list">
                    {matchingGroups.map((g) => {
                      const checked = groupSet.has(g.id.toLowerCase());
                      const disabled = !checked && selectedGroups.length >= 8;
                      return (
                        <li key={`grp-${g.id}`}>
                          <label className="stats-subject-option">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={disabled}
                              onChange={() => onToggleGroup(g.id)}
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

              {matchingAccounts.length > 0 && (
                <div className="stats-subject-dropdown-group">
                  <div className="stats-subject-dropdown-heading">Accounts</div>
                  <ul className="stats-subject-option-list">
                    {matchingAccounts.map((a) => {
                      const checked = accountSet.has(a.id.toLowerCase());
                      const disabled = !checked && selectedAccounts.length >= 20;
                      return (
                        <li key={`acct-${a.id}`}>
                          <label className="stats-subject-option">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={disabled}
                              onChange={() => onToggleAccount(a.id)}
                            />
                            <span>{accountDisplayLabel(a)}</span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {matchingGroups.length === 0 && matchingAccounts.length === 0 && (
                <p className="telemetry-note">No matching accounts or groups.</p>
              )}
            </div>
          )}
        </div>

        <div className="stats-select-field">
          <label htmlFor={`${baseId}-connector`} className="stats-filter-label">
            Connector
          </label>
          <select
            id={`${baseId}-connector`}
            className="stats-filter-select"
            value={connector ?? ''}
            onChange={(e) => onConnectorChange(e.target.value || null)}
          >
            <option value="">All connectors</option>
            {connectorOptions.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div className="stats-select-field">
          <label htmlFor={`${baseId}-model`} className="stats-filter-label">
            Model
          </label>
          <select
            id={`${baseId}-model`}
            className="stats-filter-select"
            value={model ?? ''}
            onChange={(e) => onModelChange(e.target.value || null)}
          >
            <option value="">All models</option>
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        <div className="stats-select-field">
          <label htmlFor={`${baseId}-harness`} className="stats-filter-label">
            Harness
          </label>
          <select
            id={`${baseId}-harness`}
            className="stats-filter-select"
            value={harness ?? ''}
            onChange={(e) => onHarnessChange(e.target.value || null)}
          >
            <option value="">All harnesses</option>
            {harnessOptions.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </div>

        {hasAnyFilter && (
          <button
            type="button"
            className="stats-clear-filters-btn"
            onClick={onClearAll}
          >
            Clear filters
          </button>
        )}
      </div>

      {(selectedAccounts.length > 0 || selectedGroups.length > 0) && (
        <ul className="stats-subject-chips" aria-label="Selected accounts and groups">
          {selectedGroups.map((id) => {
            const g = groupMap.get(id.toLowerCase());
            const label = g ? `${g.name} (${g.memberCount})` : id;
            return (
              <li key={`chip-g-${id}`}>
                <span className="stats-subject-chip">
                  <span>Group: {label}</span>
                  <button
                    type="button"
                    className="stats-subject-chip-remove"
                    aria-label={`Remove Group ${label}`}
                    onClick={() => onToggleGroup(id)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </span>
              </li>
            );
          })}
          {selectedAccounts.map((id) => {
            const a = accountMap.get(id.toLowerCase());
            const label = a ? accountDisplayLabel(a) : id;
            return (
              <li key={`chip-a-${id}`}>
                <span className="stats-subject-chip">
                  <span>Account: {label}</span>
                  <button
                    type="button"
                    className="stats-subject-chip-remove"
                    aria-label={`Remove Account ${label}`}
                    onClick={() => onToggleAccount(id)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
