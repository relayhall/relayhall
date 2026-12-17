import React, { useMemo, useState } from 'react';
import { Button } from '../Button';
import type {
  AuthorizedConnectorSummary,
  MergedAccountPoolPreference,
  QuotaAccountSnapshotSummary,
  SidebarSelectionMode,
  UsagePreferences,
} from '../../utils/pluginSettingsApi';

const PROVIDER_NAMES: Record<string, string> = {
  openai: 'OpenAI (Codex)',
  'claude-code': 'Claude Code',
  'github-copilot': 'GitHub Copilot',
  antigravity: 'Antigravity',
  hermes: 'Hermes',
  anthropic: 'Claude Code',
  codex: 'OpenAI (Codex)',
};

export interface SelectableUsageItem {
  key: string;
  kind: 'account' | 'connector';
  label: string;
  provider: string;
  providerLabel: string;
  connectorId: string;
  connectorName: string;
  statusLabel: string;
  statusTone: 'ok' | 'warn' | 'error' | 'muted';
  ageLabel: string | null;
}

export interface LinkedPoolSummary {
  id: string;
  kind: 'auto' | 'manual';
  label: string;
  primaryKey: string;
  sources: SelectableUsageItem[];
}

export interface CandidateMatchSummary {
  matchKey: string;
  reason: string;
  sources: [SelectableUsageItem, SelectableUsageItem];
}

export function sourceKeyOfAccount(a: QuotaAccountSnapshotSummary): string {
  return `source:${a.connectorId}:${a.provider}:${a.providerAccountId}`;
}

export function poolKeyOfAccount(a: QuotaAccountSnapshotSummary): string {
  return `pool:${a.provider}:${a.providerAccountId}`;
}

export function formatRelativeAge(isoDate: string | null | undefined, nowMs = Date.now()): string | null {
  if (!isoDate) return null;
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return null;
  const diff = Math.max(0, nowMs - parsed);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function accountStatusSummary(a: QuotaAccountSnapshotSummary): { label: string; tone: SelectableUsageItem['statusTone'] } {
  if (a.status === 'unsupported') return { label: 'Unsupported', tone: 'muted' };
  if (a.errorCode) return { label: `Error (${a.errorCode})`, tone: 'error' };
  if (a.stale) return { label: 'Stale', tone: 'warn' };
  if (a.status === 'not-reported') return { label: 'Awaiting data', tone: 'muted' };
  const exhausted = Array.isArray(a.windows) && a.windows.some((w) => typeof w.limit === 'number' && w.limit > 0 && (w.used ?? 0) >= w.limit);
  if (exhausted) return { label: 'Exhausted', tone: 'error' };
  return { label: 'Reported', tone: 'ok' };
}

function normLabel(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function buildUsageItems(
  accounts: QuotaAccountSnapshotSummary[],
  connectors: AuthorizedConnectorSummary[],
  nowMs = Date.now(),
): SelectableUsageItem[] {
  const connectorById = new Map(connectors.map((c) => [c.connectorId, c]));
  const seenConnectorIds = new Set<string>();
  const items: SelectableUsageItem[] = [];

  for (const a of accounts) {
    seenConnectorIds.add(a.connectorId);
    const conn = connectorById.get(a.connectorId);
    const connectorName = conn?.displayName || conn?.serviceName || conn?.handle || a.sourceProduct;
    const st = accountStatusSummary(a);
    items.push({
      key: sourceKeyOfAccount(a),
      kind: 'account',
      label: a.label,
      provider: a.provider,
      providerLabel: PROVIDER_NAMES[a.provider] ?? a.provider,
      connectorId: a.connectorId,
      connectorName,
      statusLabel: st.label,
      statusTone: st.tone,
      ageLabel: formatRelativeAge(a.observedAt, nowMs),
    });
  }

  for (const c of connectors) {
    if (seenConnectorIds.has(c.connectorId)) continue;
    items.push({
      key: `connector:${c.connectorId}`,
      kind: 'connector',
      label: c.displayName || c.serviceName || c.handle,
      provider: c.sourceProducts[0] ?? 'custom',
      providerLabel: PROVIDER_NAMES[c.sourceProducts[0] ?? ''] ?? (c.sourceProducts[0] || 'Connector'),
      connectorId: c.connectorId,
      connectorName: c.handle,
      statusLabel: 'Connected · awaiting usage',
      statusTone: 'muted',
      ageLabel: formatRelativeAge(c.lastObservedAt, nowMs),
    });
  }

  return items;
}

export function analyzeSharedAccounts(
  accounts: QuotaAccountSnapshotSummary[],
  items: SelectableUsageItem[],
  dedup: UsagePreferences['dedup'],
): {
  linkedPools: LinkedPoolSummary[];
  candidates: CandidateMatchSummary[];
  unlinkedItems: SelectableUsageItem[];
} {
  const itemByKey = new Map(items.map((it) => [it.key, it]));
  const separateSet = new Set(dedup.separateKeys);
  const dismissedSet = new Set(dedup.dismissedMatchKeys);
  const consumedKeys = new Set<string>();
  const linkedPools: LinkedPoolSummary[] = [];

  // 1. User-confirmed / manual pools
  for (const pool of dedup.mergedPools) {
    const members = pool.memberKeys.map((k) => itemByKey.get(k)).filter((x): x is SelectableUsageItem => Boolean(x));
    if (members.length < 2) continue;
    members.forEach((m) => consumedKeys.add(m.key));
    linkedPools.push({
      id: pool.id,
      kind: 'manual',
      label: pool.label || members[0].label,
      primaryKey: itemByKey.has(pool.primaryKey) ? pool.primaryKey : members[0].key,
      sources: members,
    });
  }

  // 2. Exact (provider, providerAccountId) multi-connector pools unless explicitly unlinked
  const byExact = new Map<string, QuotaAccountSnapshotSummary[]>();
  for (const a of accounts) {
    const k = sourceKeyOfAccount(a);
    if (consumedKeys.has(k) || separateSet.has(k)) continue;
    const pk = poolKeyOfAccount(a);
    const list = byExact.get(pk) ?? [];
    list.push(a);
    byExact.set(pk, list);
  }
  for (const [pk, group] of byExact) {
    if (group.length < 2) continue;
    const members = group.map((a) => itemByKey.get(sourceKeyOfAccount(a))).filter((x): x is SelectableUsageItem => Boolean(x));
    if (members.length < 2) continue;
    members.forEach((m) => consumedKeys.add(m.key));
    linkedPools.push({
      id: pk,
      kind: 'auto',
      label: members[0].label,
      primaryKey: members[0].key,
      sources: members,
    });
  }

  // 3. Ambiguous cross-source matches needing explicit confirmation
  const unmerged = items.filter((it) => !consumedKeys.has(it.key));
  const candidates: CandidateMatchSummary[] = [];
  const candidatePairSet = new Set<string>();
  for (let i = 0; i < unmerged.length; i += 1) {
    for (let j = i + 1; j < unmerged.length; j += 1) {
      const a = unmerged[i];
      const b = unmerged[j];
      const pairKeys = [a.key, b.key].sort();
      const matchKey = `match:${pairKeys[0]}|${pairKeys[1]}`;
      if (dismissedSet.has(matchKey) || candidatePairSet.has(matchKey)) continue;
      let reason: string | null = null;
      const la = normLabel(a.label);
      const lb = normLabel(b.label);
      if (a.connectorId === b.connectorId && a.provider !== b.provider) {
        reason = `Shared connector (${a.connectorName})`;
      } else if (la && lb && la === lb && a.provider !== b.provider) {
        reason = `Matching label across ${a.providerLabel} & ${b.providerLabel}`;
      } else if (
        normLabel(a.connectorName) &&
        normLabel(a.connectorName) === normLabel(b.connectorName) &&
        a.provider !== b.provider
      ) {
        reason = `Same connector name (${a.connectorName})`;
      }
      if (reason) {
        candidatePairSet.add(matchKey);
        candidates.push({ matchKey, reason, sources: [a, b] });
      }
    }
  }

  return { linkedPools, candidates, unlinkedItems: unmerged };
}

interface Props {
  authorizedConnectors: AuthorizedConnectorSummary[];
  availableAccounts: QuotaAccountSnapshotSummary[];
  value: UsagePreferences;
  onChange: (next: UsagePreferences) => void;
}

export const UsageLimitsSettingsSection: React.FC<Props> = ({
  authorizedConnectors,
  availableAccounts,
  value,
  onChange,
}) => {
  const [linkA, setLinkA] = useState('');
  const [linkB, setLinkB] = useState('');
  const [linkLabel, setLinkLabel] = useState('');

  const items = useMemo(
    () => buildUsageItems(availableAccounts, authorizedConnectors),
    [availableAccounts, authorizedConnectors],
  );
  const { linkedPools, candidates, unlinkedItems } = useMemo(
    () => analyzeSharedAccounts(availableAccounts, items, value.dedup),
    [availableAccounts, items, value.dedup],
  );

  const mode = value.sidebarSelection.mode;
  const selectedSet = useMemo(() => new Set(value.sidebarSelection.selectedKeys), [value.sidebarSelection.selectedKeys]);

  const setMode = (nextMode: SidebarSelectionMode) => {
    onChange({
      ...value,
      sidebarSelection: {
        mode: nextMode,
        selectedKeys: nextMode === 'selected' && value.sidebarSelection.selectedKeys.length === 0
          ? items.map((it) => it.key)
          : value.sidebarSelection.selectedKeys,
      },
    });
  };

  const toggleItem = (key: string) => {
    const next = new Set(value.sidebarSelection.selectedKeys);
    if (next.has(key)) next.delete(key); else next.add(key);
    onChange({
      ...value,
      sidebarSelection: { mode: 'selected', selectedKeys: [...next] },
    });
  };

  const confirmMatch = (cand: CandidateMatchSummary) => {
    const [a, b] = cand.sources;
    const primary = a.statusTone === 'ok' ? a : b.statusTone === 'ok' ? b : a;
    const poolId = `shared-${value.dedup.mergedPools.length + 1}-${Date.now().toString(36).slice(-4)}`;
    const pool: MergedAccountPoolPreference = {
      id: poolId,
      label: primary.label,
      primaryKey: primary.key,
      memberKeys: [a.key, b.key],
      confirmed: true,
    };
    onChange({
      ...value,
      dedup: {
        ...value.dedup,
        mergedPools: [...value.dedup.mergedPools, pool],
        separateKeys: value.dedup.separateKeys.filter((k) => k !== a.key && k !== b.key),
        dismissedMatchKeys: value.dedup.dismissedMatchKeys.filter((k) => k !== cand.matchKey),
      },
    });
  };

  const dismissMatch = (matchKey: string) => {
    onChange({
      ...value,
      dedup: {
        ...value.dedup,
        dismissedMatchKeys: [...value.dedup.dismissedMatchKeys, matchKey],
      },
    });
  };

  const unlinkPool = (pool: LinkedPoolSummary) => {
    if (pool.kind === 'manual') {
      onChange({
        ...value,
        dedup: {
          ...value.dedup,
          mergedPools: value.dedup.mergedPools.filter((p) => p.id !== pool.id),
        },
      });
    } else {
      const nextSeparate = new Set(value.dedup.separateKeys);
      pool.sources.forEach((s) => nextSeparate.add(s.key));
      onChange({
        ...value,
        dedup: {
          ...value.dedup,
          separateKeys: [...nextSeparate],
        },
      });
    }
  };

  const linkManualPair = () => {
    if (!linkA || !linkB || linkA === linkB) return;
    const first = items.find((it) => it.key === linkA);
    if (!first) return;
    const pool: MergedAccountPoolPreference = {
      id: `shared-${Date.now().toString(36).slice(-6)}`,
      label: linkLabel.trim() || first.label,
      primaryKey: first.key,
      memberKeys: [linkA, linkB],
      confirmed: true,
    };
    onChange({
      ...value,
      dedup: {
        ...value.dedup,
        mergedPools: [...value.dedup.mergedPools, pool],
        separateKeys: value.dedup.separateKeys.filter((k) => k !== linkA && k !== linkB),
      },
    });
    setLinkA('');
    setLinkB('');
    setLinkLabel('');
  };

  return (
    <div className="ul-settings-section">
      <fieldset className="ul-settings-card">
        <legend className="plugin-host-settings-label">Sidebar accounts &amp; connectors</legend>
        <p className="plugin-host-settings-help">
          Choose which of your authorized connectors and quota accounts appear in the sidebar widget. The full Usage Limits page always shows every account.
        </p>

        {items.length === 0 ? (
          <p className="ul-settings-empty" role="note">
            No authorized connectors or quota accounts are connected to your account yet. Connect an active tool to configure sidebar visibility here.
          </p>
        ) : (
          <>
            <div className="ul-mode-group" role="radiogroup" aria-label="Sidebar account selection mode">
              {([
                ['all', 'All active accounts', `Show all ${items.length} authorized accounts in the sidebar`],
                ['selected', 'Choose specific accounts', 'Filter before provider grouping or row folding'],
                ['none', 'None (hide sidebar rows)', 'Keep the full Usage Limits dashboard complete while hiding sidebar rows'],
              ] as const).map(([val, title, desc]) => (
                <label key={val} className="ul-mode-option">
                  <input
                    type="radio"
                    name="ul-sidebar-mode"
                    value={val}
                    checked={mode === val}
                    onChange={() => setMode(val)}
                  />
                  <span>
                    <strong>{title}</strong>
                    <small>{desc}</small>
                  </span>
                </label>
              ))}
            </div>

            {mode === 'none' && (
              <p className="ul-settings-notice" role="status">
                Sidebar rows are hidden by your preference ({items.length} authorized accounts remain available on the Usage Limits page).
              </p>
            )}

            {mode === 'selected' && (
              <div className="ul-account-picker" role="group" aria-label="Authorized connectors and accounts">
                <div className="ul-picker-summary">
                  <span>{selectedSet.size} of {items.length} selected</span>
                  <span className="ul-picker-actions">
                    <Button type="button" size="compact" variant="secondary" onClick={() => onChange({
                      ...value,
                      sidebarSelection: { mode: 'selected', selectedKeys: items.map((i) => i.key) },
                    })}>Select all</Button>
                    <Button type="button" size="compact" variant="secondary" onClick={() => onChange({
                      ...value,
                      sidebarSelection: { mode: 'selected', selectedKeys: [] },
                    })}>Clear</Button>
                  </span>
                </div>
                <ul className="ul-account-list">
                  {items.map((item) => (
                    <li key={item.key} className="ul-account-row">
                      <label className="ul-account-check">
                        <input
                          type="checkbox"
                          checked={selectedSet.has(item.key)}
                          onChange={() => toggleItem(item.key)}
                        />
                        <span className="ul-account-meta">
                          <strong>{item.label}</strong>
                          <span className="ul-account-sub">
                            {item.providerLabel} · {item.connectorName}
                            {item.ageLabel ? ` · ${item.ageLabel}` : ''}
                          </span>
                        </span>
                        <span className={`ul-status-pill ul-status-${item.statusTone}`}>{item.statusLabel}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </fieldset>

      {items.length > 0 && (
        <fieldset className="ul-settings-card">
          <legend className="plugin-host-settings-label">Shared-account deduplication</legend>
          <p className="plugin-host-settings-help">
            Combine sources that share one subscription (such as Codex and Hermes) without double counting. Every merge is reversible and lists all contributing sources.
          </p>

          {candidates.length > 0 && (
            <div className="ul-dedup-block" aria-label="Matches needing confirmation">
              <h4 className="ul-dedup-heading">Possible shared accounts (needs confirmation)</h4>
              {candidates.map((cand) => (
                <div key={cand.matchKey} className="ul-dedup-card">
                  <div className="ul-dedup-info">
                    <strong>{cand.sources[0].label} + {cand.sources[1].label}</strong>
                    <span className="plugin-host-settings-note">
                      {cand.reason} · Sources: {cand.sources[0].providerLabel} ({cand.sources[0].connectorName}), {cand.sources[1].providerLabel} ({cand.sources[1].connectorName})
                    </span>
                  </div>
                  <div className="ul-dedup-actions">
                    <Button type="button" size="compact" variant="secondary" onClick={() => confirmMatch(cand)}>Confirm shared account</Button>
                    <Button type="button" size="compact" variant="secondary" onClick={() => dismissMatch(cand.matchKey)}>Keep separate</Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {linkedPools.length > 0 && (
            <div className="ul-dedup-block" aria-label="Linked shared accounts">
              <h4 className="ul-dedup-heading">Linked shared accounts</h4>
              {linkedPools.map((pool) => (
                <div key={pool.id} className="ul-dedup-card">
                  <div className="ul-dedup-info">
                    <strong>{pool.label}</strong>
                    <span className="plugin-host-settings-note">
                      {pool.kind === 'auto' ? 'Auto-linked' : 'Confirmed shared'} · Sources: {pool.sources.map((s) => `${s.providerLabel} (${s.connectorName})`).join(', ')}
                    </span>
                  </div>
                  <div className="ul-dedup-actions">
                    <Button type="button" size="compact" variant="secondary" onClick={() => unlinkPool(pool)}>Separate</Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {unlinkedItems.length >= 2 && (
            <div className="ul-dedup-manual">
              <h4 className="ul-dedup-heading">Link two sources manually</h4>
              <div className="ul-dedup-manual-row">
                <label className="ul-manual-field">
                  <span>First source</span>
                  <select className="form-input" value={linkA} onChange={(e) => setLinkA(e.target.value)}>
                    <option value="">Choose source…</option>
                    {unlinkedItems.map((it) => (
                      <option key={it.key} value={it.key}>{it.providerLabel} · {it.label} ({it.connectorName})</option>
                    ))}
                  </select>
                </label>
                <label className="ul-manual-field">
                  <span>Second source</span>
                  <select className="form-input" value={linkB} onChange={(e) => setLinkB(e.target.value)}>
                    <option value="">Choose source…</option>
                    {unlinkedItems.filter((it) => it.key !== linkA).map((it) => (
                      <option key={it.key} value={it.key}>{it.providerLabel} · {it.label} ({it.connectorName})</option>
                    ))}
                  </select>
                </label>
                <label className="ul-manual-field">
                  <span>Shared display label (optional)</span>
                  <input className="form-input" type="text" value={linkLabel} maxLength={80} placeholder="e.g. Work OpenAI pool"
                    onChange={(e) => setLinkLabel(e.target.value)} />
                </label>
                <Button type="button" size="compact" variant="secondary" disabled={!linkA || !linkB || linkA === linkB}
                  onClick={linkManualPair}>Link shared account</Button>
              </div>
            </div>
          )}
        </fieldset>
      )}
    </div>
  );
};
