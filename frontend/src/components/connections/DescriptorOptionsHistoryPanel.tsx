/**
 * Card e8abb985 OL-1 (Connector option lifecycle, design §2.1 & §2.2):
 * Options history & descriptor version diff panel. Reads
 * `GET /api/services/:id/descriptor/history` and
 * `GET /api/services/:id/descriptor/diff?from=&to=` strictly on demand when
 * mounted. Uses `PrincipalName` attribution without exposing raw UUIDs as primary text.
 */
import React, { useCallback, useEffect, useId, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '../Button';
import { ScrollTable } from '../ui/ScrollTable';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { Select } from '../ui/Select';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { PrincipalName, type DirectoryPrincipal } from '../principals/principalDirectory';
import './DescriptorOptionsHistoryPanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export type OptionStatusFilter = 'withdrawn' | 'all' | 'offered';

export interface ChoiceInterval {
  fromVersion: number;
  toVersion: number | null;
  retiredInVersion?: number;
  retiredAt?: string;
  retiredByPrincipalId?: string | null;
  endReason?: 'withdrawn' | 'type_changed';
}

export interface ChoiceHistoryItem {
  address: string;
  kind: string;
  label: string;
  type: string | null;
  convention: 'model' | 'effort' | null;
  status: 'offered' | 'withdrawn';
  intervals: ChoiceInterval[];
}

export interface VersionHistoryItem {
  version: number;
  createdAt: string;
  createdByPrincipalId: string | null;
  retiredAt: string | null;
  current: boolean;
  added: number;
  withdrawn: number;
  changed: number;
}

export interface OptionHistoryResponse {
  serviceId: string;
  currentVersion: number | null;
  versions: VersionHistoryItem[];
  withdrawnCount: number;
  choices: ChoiceHistoryItem[];
}

export interface DiffEntryItem {
  address: string;
  kind: string;
  label: string;
  type: string | null;
  convention: 'model' | 'effort' | null;
  typeChanged?: true;
}

export interface ChangedEntryItem {
  address: string;
  kind: string;
  label: string;
  fields: Array<'label' | 'required' | 'availableWhen' | 'roles'>;
}

export interface DescriptorDiffResponse {
  serviceId: string;
  from: number | null;
  to: number;
  diff: {
    added: DiffEntryItem[];
    withdrawn: DiffEntryItem[];
    changed: ChangedEntryItem[];
  };
}

const STATUS_OPTIONS: Array<SegmentedOption<OptionStatusFilter>> = [
  { value: 'withdrawn', label: 'Withdrawn' },
  { value: 'all', label: 'All' },
  { value: 'offered', label: 'Offered' },
];

export interface DescriptorOptionsHistoryPanelProps {
  serviceId: string;
  connectorName?: string;
  headingLevel?: 2 | 3 | 4;
  refreshToken?: number;
  directory?: Map<string, DirectoryPrincipal>;
}

export const DescriptorOptionsHistoryPanel: React.FC<DescriptorOptionsHistoryPanelProps> = ({
  serviceId,
  connectorName,
  headingLevel = 3,
  refreshToken = 0,
  directory: directoryProp,
}) => {
  const titleId = useId();
  const fromSelectId = useId();
  const toSelectId = useId();

  const [statusFilter, setStatusFilter] = useState<OptionStatusFilter>('withdrawn');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<OptionHistoryResponse | null>(null);
  const [fetchedDirectory, setFetchedDirectory] = useState<Map<string, DirectoryPrincipal> | undefined>(undefined);
  const [reloadTick, setReloadTick] = useState(0);

  const [fromVersion, setFromVersion] = useState<string>('');
  const [toVersion, setToVersion] = useState<string>('');
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<DescriptorDiffResponse | null>(null);

  const directory = directoryProp ?? fetchedDirectory;

  useEffect(() => {
    if (directoryProp !== undefined) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE}/principals`, { signal: controller.signal });
        if (!res.ok) return;
        const body = await res.json().catch(() => null);
        if (!body?.success || !Array.isArray(body.principals)) return;
        const map = new Map<string, DirectoryPrincipal>();
        for (const p of body.principals as DirectoryPrincipal[]) {
          map.set(p.id, p);
        }
        if (!controller.signal.aborted) setFetchedDirectory(map);
      } catch {
        // Attribution falls back cleanly to PrincipalName short-id when /principals is omitted.
      }
    })();
    return () => controller.abort();
  }, [directoryProp]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const url = `${API_BASE}/services/${encodeURIComponent(serviceId)}/descriptor/history?status=${encodeURIComponent(statusFilter)}`;
        const res = await authenticatedFetch(url, { signal: controller.signal });
        const body = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok || !body?.success) {
          setError(typeof body?.message === 'string' && body.message ? body.message : 'Options history could not be loaded.');
          setHistory(null);
          return;
        }
        const loaded: OptionHistoryResponse = {
          serviceId: String(body.serviceId ?? serviceId),
          currentVersion: typeof body.currentVersion === 'number' ? body.currentVersion : null,
          versions: Array.isArray(body.versions) ? body.versions : [],
          withdrawnCount: typeof body.withdrawnCount === 'number' ? body.withdrawnCount : 0,
          choices: Array.isArray(body.choices) ? body.choices : [],
        };
        setHistory(loaded);
        if (loaded.versions.length > 0) {
          const newest = loaded.versions[0].version;
          const prev = loaded.versions.find((v) => v.version < newest)?.version;
          setToVersion((cur) => cur || String(newest));
          setFromVersion((cur) => cur || (prev !== undefined ? String(prev) : ''));
        }
      } catch {
        if (!controller.signal.aborted) {
          setError('Unable to reach the server to load options history.');
          setHistory(null);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [serviceId, statusFilter, refreshToken, reloadTick]);

  const runDiff = useCallback(async (fromVal: string, toVal: string) => {
    if (!toVal) return;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const qs = new URLSearchParams();
      if (fromVal) qs.set('from', fromVal);
      qs.set('to', toVal);
      const res = await authenticatedFetch(
        `${API_BASE}/services/${encodeURIComponent(serviceId)}/descriptor/diff?${qs.toString()}`,
      );
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        setDiffError(typeof body?.message === 'string' && body.message ? body.message : 'Descriptor diff could not be loaded.');
        setDiffData(null);
        return;
      }
      setDiffData({
        serviceId: String(body.serviceId ?? serviceId),
        from: typeof body.from === 'number' ? body.from : null,
        to: Number(body.to),
        diff: body.diff ?? { added: [], withdrawn: [], changed: [] },
      });
    } catch {
      setDiffError('Unable to reach the server to compare descriptor versions.');
      setDiffData(null);
    } finally {
      setDiffLoading(false);
    }
  }, [serviceId]);

  const HeadingTag = headingLevel === 2 ? 'h2' : headingLevel === 4 ? 'h4' : 'h3';
  const versions = history?.versions ?? [];

  return (
    <section className="doh-panel" aria-labelledby={titleId}>
      <div className="doh-head">
        <div className="doh-head-meta">
          <HeadingTag id={titleId} className="doh-title">
            Options history{connectorName ? ` for ${connectorName}` : ''}
          </HeadingTag>
          {history && (
            <p className="doh-summary">
              {history.currentVersion !== null ? `Current: v${history.currentVersion}` : 'No published descriptor yet'}
              {' · '}
              {history.withdrawnCount} {history.withdrawnCount === 1 ? 'withdrawn option' : 'withdrawn options'}
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          size="compact"
          icon={<RefreshCw size={16} aria-hidden="true" />}
          disabled={loading}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {loading ? 'Loading…' : 'Refresh history'}
        </Button>
      </div>

      {error && <p className="doh-error" role="alert">{error}</p>}

      {!error && history && (
        <>
          <div className="doh-section">
            <div className="doh-section-head">
              <h4 className="doh-section-title">Option catalog</h4>
              <SegmentedControl
                ariaLabel="Filter options by status"
                options={STATUS_OPTIONS}
                value={statusFilter}
                onChange={setStatusFilter}
              />
            </div>

            {history.choices.length === 0 ? (
              <p className="doh-note">
                {statusFilter === 'withdrawn'
                  ? 'No withdrawn options recorded for this descriptor.'
                  : 'No options recorded in this filter.'}
              </p>
            ) : (
              <ScrollTable caption="Descriptor option catalog">
                <table className="doh-table" aria-label="Descriptor option catalog">
                  <thead>
                    <tr>
                      <th scope="col">Option</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Status</th>
                      <th scope="col">Availability</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.choices.map((choice) => (
                      <tr key={choice.address}>
                        <td>
                          <div>{choice.label}</div>
                          <div className="doh-mono">{choice.address}</div>
                        </td>
                        <td>{choice.convention ?? choice.type ?? choice.kind}</td>
                        <td>
                          <span className={choice.status === 'withdrawn' ? 'doh-chip doh-chip--withdrawn' : 'doh-chip doh-chip--offered'}>
                            {choice.status === 'withdrawn' ? 'Withdrawn' : 'Offered'}
                          </span>
                        </td>
                        <td>
                          <ul className="doh-intervals">
                            {choice.intervals.map((iv, idx) => (
                              <li key={`${choice.address}-${iv.fromVersion}-${idx}`}>
                                {iv.toVersion !== null
                                  ? `v${iv.fromVersion}–v${iv.toVersion} (withdrawn in v${iv.retiredInVersion ?? iv.toVersion + 1}${iv.retiredAt ? ` on ${formatDateTime(iv.retiredAt)}` : ''})`
                                  : `v${iv.fromVersion}–current`}
                                {iv.retiredByPrincipalId ? (
                                  <> · by <PrincipalName id={iv.retiredByPrincipalId} directory={directory} /></>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollTable>
            )}
          </div>

          <div className="doh-section">
            <div className="doh-section-head">
              <h4 className="doh-section-title">Version timeline &amp; diff</h4>
            </div>

            {versions.length === 0 ? (
              <p className="doh-note">No published descriptor versions yet.</p>
            ) : (
              <>
                <ScrollTable caption="Descriptor version history">
                  <table className="doh-table" aria-label="Descriptor version history">
                    <thead>
                      <tr>
                        <th scope="col">Version</th>
                        <th scope="col">Changes</th>
                        <th scope="col">Publisher</th>
                        <th scope="col">Published</th>
                        <th scope="col">Compare</th>
                      </tr>
                    </thead>
                    <tbody>
                      {versions.map((v) => {
                        const prev = versions.find((cand) => cand.version < v.version)?.version;
                        return (
                          <tr key={v.version}>
                            <td>
                              <span>v{v.version}</span>{' '}
                              {v.current && <span className="doh-chip doh-chip--offered">Current</span>}
                              {v.retiredAt && <span className="doh-chip doh-chip--withdrawn">Retired</span>}
                            </td>
                            <td>+{v.added} / -{v.withdrawn} / ~{v.changed}</td>
                            <td>
                              {v.createdByPrincipalId
                                ? <PrincipalName id={v.createdByPrincipalId} directory={directory} />
                                : 'System'}
                            </td>
                            <td>{formatDateTime(v.createdAt)}</td>
                            <td>
                              {prev !== undefined ? (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="compact"
                                  disabled={diffLoading}
                                  onClick={() => {
                                    const f = String(prev);
                                    const t = String(v.version);
                                    setFromVersion(f);
                                    setToVersion(t);
                                    void runDiff(f, t);
                                  }}
                                >
                                  Diff v{prev}→v{v.version}
                                </Button>
                              ) : (
                                <span className="doh-mono">Baseline</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollTable>

                <div className="doh-diff-controls">
                  <div className="doh-diff-field">
                    <label className="doh-diff-label" htmlFor={fromSelectId}>From version</label>
                    <Select
                      id={fromSelectId}
                      value={fromVersion}
                      onChange={(e) => setFromVersion(e.target.value)}
                    >
                      <option value="">Initial (empty)</option>
                      {versions.map((v) => (
                        <option key={`from-${v.version}`} value={String(v.version)}>v{v.version}</option>
                      ))}
                    </Select>
                  </div>
                  <div className="doh-diff-field">
                    <label className="doh-diff-label" htmlFor={toSelectId}>To version</label>
                    <Select
                      id={toSelectId}
                      value={toVersion}
                      onChange={(e) => setToVersion(e.target.value)}
                    >
                      {versions.map((v) => (
                        <option key={`to-${v.version}`} value={String(v.version)}>v{v.version}</option>
                      ))}
                    </Select>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="compact"
                    disabled={diffLoading || !toVersion}
                    onClick={() => void runDiff(fromVersion, toVersion)}
                  >
                    {diffLoading ? 'Comparing…' : 'Compare versions'}
                  </Button>
                </div>

                {diffError && <p className="doh-error" role="alert">{diffError}</p>}

                {diffData && (
                  <div className="doh-diff-groups" role="region" aria-label={`Descriptor diff ${diffData.from !== null ? `v${diffData.from}` : 'initial'} to v${diffData.to}`}>
                    <p className="doh-summary">
                      Comparing {diffData.from !== null ? `v${diffData.from}` : 'initial (empty)'} → v{diffData.to}:{' '}
                      {diffData.diff.added.length} added, {diffData.diff.withdrawn.length} withdrawn, {diffData.diff.changed.length} changed
                    </p>
                    {diffData.diff.added.length === 0 && diffData.diff.withdrawn.length === 0 && diffData.diff.changed.length === 0 ? (
                      <p className="doh-note">No differences between these versions.</p>
                    ) : (
                      <ul className="doh-diff-list">
                        {diffData.diff.added.map((entry) => (
                          <li key={`add-${entry.address}`} className="doh-diff-item">
                            <span className="doh-chip doh-chip--offered">Added</span>
                            <span>{entry.label}</span>
                            <code className="doh-mono">{entry.address}</code>
                          </li>
                        ))}
                        {diffData.diff.withdrawn.map((entry) => (
                          <li key={`wd-${entry.address}`} className="doh-diff-item">
                            <span className="doh-chip doh-chip--withdrawn">Withdrawn</span>
                            <span>{entry.label}</span>
                            <code className="doh-mono">{entry.address}</code>
                          </li>
                        ))}
                        {diffData.diff.changed.map((entry) => (
                          <li key={`chg-${entry.address}`} className="doh-diff-item">
                            <span className="doh-chip doh-chip--changed">Changed</span>
                            <span>{entry.label}</span>
                            <code className="doh-mono">{entry.address}</code>
                            <span className="doh-mono">({entry.fields.join(', ')})</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
};
