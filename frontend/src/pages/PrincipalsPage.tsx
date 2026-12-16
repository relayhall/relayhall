import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Users, RefreshCw, Search, Plus, X, ArrowUp, ArrowDown, ArrowUpDown } from 'lucide-react';
import { usePrincipals, useMyPrincipal, type PrincipalSortKey, type PrincipalSortDir } from '../hooks/usePrincipals';
import { PrincipalAvatar } from '../components/PrincipalAvatar';
import { Button } from '../components/Button';
import { CreateIdentityWizard } from '../components/identity/CreateIdentityWizard';
import { IdentityDetailPage } from './IdentityDetailPage';
import { RequestChangeDrawerButton } from '../components/approvals/RequestChangeDrawer';
import { SetPasswordPanel } from '../components/access/SetPasswordPanel';
import { RolePanel } from './AccessManagerPage';
import { adminAudienceFrom, identitiesDirectoryVisible } from '../config/adminNavigation';
import { mayChangeRoles } from '../utils/administratorSession';
import type { Principal, PrincipalKind } from '../types/task';
import { authenticatedFetch } from '../utils/auth';
import './PrincipalsPage.css';
import { ScrollTable } from '../components/ui/ScrollTable';
import { SegmentedControl, type SegmentedOption } from '../components/ui/SegmentedControl';

const KIND_ORDER: PrincipalKind[] = ['human', 'service', 'agent'];
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';
const SEARCH_DEBOUNCE_MS = 250;

/* Presentational mirror of the server rules in routes/principals.ts: the
   `system` principal backs internal writes and the owner (`dashboard_user`)
   must never be locked out, so both refuse disabling with a 400. Showing a
   live button that can only fail helps nobody. The server stays the gate. */
const PROTECTED_HANDLES: Record<string, string> = {
  system: 'The system principal backs internal writes and cannot be disabled.',
  dashboard_user: 'The owner principal cannot be disabled through the API.',
};

/* Card ff410dc4 (SQ-4): a disabled or terminated identity is still readable,
   but it no longer crowds the live directory: each kind folds its non-active
   rows into one collapsed section, with a count. Nothing is deleted. */
type StatusFilter = 'all' | 'active' | 'non-active';
type SortKey = PrincipalSortKey;
type SortDir = PrincipalSortDir;
type PrincipalsTab = 'directory' | 'roles';

const SORTABLE_COLUMNS: ReadonlyArray<{ key: SortKey; label: string }> = [
  { key: 'handle', label: 'Identity' },
  { key: 'role', label: 'Role' },
  { key: 'harness', label: 'Harness' },
  { key: 'status', label: 'Status' },
  { key: 'last-seen', label: 'Last seen' },
];

function defaultSortDir(sort: SortKey): SortDir {
  return sort === 'last-seen' ? 'desc' : 'asc';
}

function compareNullableText(aRaw: string | null | undefined, bRaw: string | null | undefined, dir: SortDir): number {
  const a = (aRaw ?? '').trim().toLowerCase();
  const b = (bRaw ?? '').trim().toLowerCase();
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const cmp = a.localeCompare(b);
  return dir === 'desc' ? -cmp : cmp;
}

function comparePrincipals(a: Principal, b: Principal, sortBy: SortKey, sortDir: SortDir): number {
  const dirFactor = sortDir === 'desc' ? -1 : 1;
  if (sortBy === 'last-seen') {
    const aVal = a.lastSeenAt ? new Date(a.lastSeenAt).getTime() : NaN;
    const bVal = b.lastSeenAt ? new Date(b.lastSeenAt).getTime() : NaN;
    const aHas = !Number.isNaN(aVal);
    const bHas = !Number.isNaN(bVal);
    if (!aHas && !bHas) return a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id);
    if (!aHas) return 1;
    if (!bHas) return -1;
    if (aVal !== bVal) return (aVal - bVal) * dirFactor;
    return a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id);
  }
  if (sortBy === 'role') {
    return compareNullableText(a.role, b.role, sortDir) || a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id);
  }
  if (sortBy === 'harness') {
    return compareNullableText(a.harness, b.harness, sortDir) || a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id);
  }
  if (sortBy === 'status') {
    return (a.status.localeCompare(b.status) * dirFactor) || a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id);
  }
  if (sortBy === 'kind') {
    return (a.kind.localeCompare(b.kind) * dirFactor) || a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id);
  }
  return (a.handle.localeCompare(b.handle) * dirFactor) || a.id.localeCompare(b.id);
}

const principalsTabId = (tab: PrincipalsTab): string => `principals-tab-${tab}`;
const principalsPanelId = (tab: PrincipalsTab): string => `principals-panel-${tab}`;
const PRINCIPALS_TAB_IDS = { tabId: principalsTabId, panelId: principalsPanelId };
const PRINCIPALS_TAB_OPTIONS: Array<SegmentedOption<PrincipalsTab>> = [
  { value: 'directory', label: 'Identities' },
  { value: 'roles', label: 'Roles & passwords' },
];

function formatLastSeen(value?: string | null): string {
  if (!value) return '—';
  const seen = new Date(value).getTime();
  if (Number.isNaN(seen)) return '—';
  const minutes = Math.floor((Date.now() - seen) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Configured identity directory and bounded lifecycle controls, plus the two
 * role acts that moved in from the Access manager (card 94e78d19, slice
 * ADM-S3; design 3.2).
 *
 * TWO GATES ON ONE PAGE (design 5.1 rule 7). The page guard admits the union
 * of its panels: the directory's gate or `mayChangeRoles`. The directory part
 * — header with count and request-change button, intro, the table with
 * Disable/Enable, the Create identity wizard and the `?identity=<id>` detail
 * view in both its found and not-found states — sits behind its own guard,
 * `identitiesDirectoryVisible`, and never relies on the page guard. Roles and
 * Set password sit behind `mayChangeRoles`, exactly as in the Access manager.
 * An operator therefore sees the role acts and none of the directory.
 */
export const PrincipalsPage: React.FC = () => {
  const { me, scopes, settingsSurfaces, loading: identityLoading } = useMyPrincipal();
  const audience = adminAudienceFrom({ me, scopes, settingsSurfaces }, false);
  const directoryVisible = identitiesDirectoryVisible({ surfaces: audience.surfaces, canManage: audience.canManage });
  const roleActsVisible = mayChangeRoles(me?.role ?? null, scopes);

  const [searchParams] = useSearchParams();
  const openId = searchParams.get('identity');
  const [activeTab, setActiveTab] = useState<PrincipalsTab>(() => (
    searchParams.get('tab') === 'roles' ? 'roles' : 'directory'
  ));
  const [query, setQuery] = useState('');
  const [serverQuery, setServerQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<PrincipalKind | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortKey>('handle');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [explicitSortDir, setExplicitSortDir] = useState(false);
  const [roleTargetSearch, setRoleTargetSearch] = useState('');
  const [debouncedRoleSearch, setDebouncedRoleSearch] = useState('');

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setServerQuery('');
      return;
    }
    const timer = window.setTimeout(() => setServerQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const trimmed = roleTargetSearch.trim();
    if (!trimmed) {
      setDebouncedRoleSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedRoleSearch(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [roleTargetSearch]);

  const effectiveTab: PrincipalsTab = !directoryVisible
    ? 'roles'
    : (activeTab === 'roles' && roleActsVisible ? 'roles' : 'directory');

  const activeKinds = useMemo<PrincipalKind[]>(
    () => (kindFilter === 'all' ? KIND_ORDER : [kindFilter]),
    [kindFilter],
  );
  const dirEnabled = !identityLoading && directoryVisible && effectiveTab === 'directory';
  const rolesEnabled = !identityLoading && roleActsVisible && effectiveTab === 'roles';

  const dirHuman = usePrincipals({
    paged: true,
    enabled: dirEnabled && (kindFilter === 'all' || kindFilter === 'human'),
    q: serverQuery,
    kind: 'human',
    status: statusFilter,
    sort: sortBy,
    sortDir: explicitSortDir ? sortDir : undefined,
  });
  const dirService = usePrincipals({
    paged: true,
    enabled: dirEnabled && (kindFilter === 'all' || kindFilter === 'service'),
    q: serverQuery,
    kind: 'service',
    status: statusFilter,
    sort: sortBy,
    sortDir: explicitSortDir ? sortDir : undefined,
  });
  const dirAgent = usePrincipals({
    paged: true,
    enabled: dirEnabled && (kindFilter === 'all' || kindFilter === 'agent'),
    q: serverQuery,
    kind: 'agent',
    status: statusFilter,
    sort: sortBy,
    sortDir: explicitSortDir ? sortDir : undefined,
  });

  // Query each eligible kind independently on Roles & passwords so large numbers
  // of agents never crowd out humans or services on page 1.
  const rolesHuman = usePrincipals({
    paged: true,
    enabled: rolesEnabled,
    q: debouncedRoleSearch,
    kind: 'human',
    status: 'active',
    sort: 'handle',
  });
  const rolesService = usePrincipals({
    paged: true,
    enabled: rolesEnabled,
    q: debouncedRoleSearch,
    kind: 'service',
    status: 'active',
    sort: 'handle',
  });
  const rolesAgent = usePrincipals({
    paged: true,
    enabled: rolesEnabled,
    q: debouncedRoleSearch,
    kind: 'agent',
    status: 'active',
    sort: 'handle',
  });

  const dirByKind = useMemo<Record<PrincipalKind, ReturnType<typeof usePrincipals>>>(
    () => ({ human: dirHuman, service: dirService, agent: dirAgent }),
    [dirHuman, dirService, dirAgent],
  );

  const principals = useMemo(() => {
    const seen = new Set<string>();
    const combined: Principal[] = [];
    for (const kind of activeKinds) {
      for (const row of dirByKind[kind].principals) {
        if (row.kind === kind && !seen.has(row.id)) {
          seen.add(row.id);
          combined.push(row);
        }
      }
    }
    return combined;
  }, [activeKinds, dirByKind]);

  const rolesHumanPrincipals = useMemo(
    () => rolesHuman.principals.filter((p) => p.kind === 'human'),
    [rolesHuman.principals],
  );
  const rolePrincipals = useMemo(() => {
    const seen = new Set<string>();
    const combined: Principal[] = [];
    const pairs: Array<[PrincipalKind, Principal[]]> = [
      ['human', rolesHuman.principals],
      ['service', rolesService.principals],
      ['agent', rolesAgent.principals],
    ];
    for (const [kind, rows] of pairs) {
      for (const row of rows) {
        if (row.kind === kind && !seen.has(row.id)) {
          seen.add(row.id);
          combined.push(row);
        }
      }
    }
    return combined;
  }, [rolesHuman.principals, rolesService.principals, rolesAgent.principals]);

  const totalCount = useMemo(
    () => activeKinds.reduce((sum, kind) => {
      const qState = dirByKind[kind];
      if (typeof qState.total === 'number') return sum + qState.total;
      return sum + qState.principals.filter((p) => p.kind === kind).length;
    }, 0),
    [activeKinds, dirByKind],
  );
  const rolesTotalCount = useMemo(() => {
    const entries: Array<[PrincipalKind, ReturnType<typeof usePrincipals>]> = [
      ['human', rolesHuman],
      ['service', rolesService],
      ['agent', rolesAgent],
    ];
    return entries.reduce((sum, [kind, qState]) => {
      if (typeof qState.total === 'number') return sum + qState.total;
      return sum + qState.principals.filter((p) => p.kind === kind).length;
    }, 0);
  }, [rolesHuman, rolesService, rolesAgent]);

  const loading = activeKinds.some((kind) => dirByKind[kind].loading);
  const unavailable = activeKinds.every((kind) => dirByKind[kind].unavailable);
  const failed = activeKinds.some((kind) => dirByKind[kind].failed);
  const pageHasMore = activeKinds.some((kind) => Boolean(dirByKind[kind].hasMore));

  const reload = useCallback(() => {
    if (effectiveTab === 'roles') {
      void rolesHuman.reload();
      void rolesService.reload();
      void rolesAgent.reload();
      return;
    }
    for (const kind of activeKinds) {
      void dirByKind[kind].reload();
    }
  }, [effectiveTab, activeKinds, dirByKind, rolesHuman, rolesService, rolesAgent]);

  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const surface = useCallback((kind: 'notice' | 'error', message: string) => {
    if (kind === 'notice') { setPanelNotice(message); setPanelError(null); }
    else { setPanelError(message); setPanelNotice(null); }
  }, []);
  const [showCreate, setShowCreate] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [lastDirectoryTotal, setLastDirectoryTotal] = useState<number | null>(null);
  const hasDirectoryFilters = Boolean(query.trim() || serverQuery || kindFilter !== 'all' || statusFilter !== 'all');
  useEffect(() => {
    if (!identityLoading && directoryVisible && effectiveTab === 'directory' && !hasDirectoryFilters && !loading && !failed) {
      setLastDirectoryTotal(totalCount);
    }
  }, [identityLoading, directoryVisible, effectiveTab, hasDirectoryFilters, loading, failed, totalCount]);

  const [extraOpened, setExtraOpened] = useState<{ id: string; principal: Principal | null; loading: boolean; failed: boolean } | null>(null);
  const openedInPage = openId ? principals.find((p) => p.id === openId) : undefined;

  useEffect(() => {
    if (!directoryVisible || !openId || openedInPage || loading || !pageHasMore) {
      setExtraOpened(null);
      return;
    }
    let cancelled = false;
    setExtraOpened({ id: openId, principal: null, loading: true, failed: false });
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE_URL}/principals/${encodeURIComponent(openId)}`);
        if (cancelled) return;
        if (res.status === 404) {
          setExtraOpened({ id: openId, principal: null, loading: false, failed: false });
          return;
        }
        if (!res.ok) {
          setExtraOpened({ id: openId, principal: null, loading: false, failed: true });
          return;
        }
        const data = await res.json();
        setExtraOpened({ id: openId, principal: data?.principal ?? null, loading: false, failed: false });
      } catch {
        if (!cancelled) setExtraOpened({ id: openId, principal: null, loading: false, failed: true });
      }
    })();
    return () => { cancelled = true; };
  }, [directoryVisible, openId, openedInPage, loading, pageHasMore]);

  const togglePrincipal = async (principal: Principal) => {
    if (togglingId) return;
    setMutationError(null);
    setTogglingId(principal.id);
    const status = principal.status === 'active' ? 'disabled' : 'active';
    try {
      const response = await authenticatedFetch(`${API_BASE_URL}/principals/${principal.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) { setMutationError(data.message || data.error || 'Failed to update principal'); return; }
      reload();
    } catch {
      setMutationError('Failed to connect to the RelayHall API');
    } finally {
      setTogglingId(null);
    }
  };

  const grouped = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const order = (a: Principal, b: Principal) => comparePrincipals(a, b, sortBy, sortDir);

    return activeKinds.map((kind) => {
      const qState = dirByKind[kind];
      const kindPrincipals = qState.principals.filter((p) => p.kind === kind);
      const matches = kindPrincipals.filter((p) => {
        if (!needle) return true;
        return (
          p.handle.toLowerCase().includes(needle) ||
          (p.displayName || '').toLowerCase().includes(needle) ||
          (p.role || '').toLowerCase().includes(needle)
        );
      }).sort(order);
      const kindTotal = typeof qState.total === 'number' ? qState.total : kindPrincipals.length;
      return {
        kind,
        loadedCount: kindPrincipals.length,
        totalCount: kindTotal,
        hasMore: Boolean(qState.hasMore),
        loadingMore: Boolean(qState.loadingMore),
        loadMore: qState.loadMore,
        rows: statusFilter === 'non-active' ? [] : matches.filter((p) => p.status === 'active'),
        folded: statusFilter === 'active' ? [] : matches.filter((p) => p.status !== 'active'),
      };
    }).filter((group) => group.rows.length + group.folded.length > 0);
  }, [activeKinds, dirByKind, query, statusFilter, sortBy, sortDir]);

  const toggleColumnSort = (column: SortKey) => {
    if (sortBy === column) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(column);
      setSortDir(defaultSortDir(column));
    }
    setExplicitSortDir(true);
  };

  const handleSortSelectChange = (nextSort: SortKey) => {
    setSortBy(nextSort);
    setSortDir(defaultSortDir(nextSort));
    setExplicitSortDir(false);
  };

  const filtersActive = Boolean(query.trim() || serverQuery || kindFilter !== 'all' || statusFilter !== 'all');
  const clearFilters = () => {
    setQuery('');
    setServerQuery('');
    setKindFilter('all');
    setStatusFilter('all');
  };

  const renderTable = (rows: Principal[], label: string) => (
    /* Scrolls horizontally at narrow widths inside the shared table frame,
       whose scroll region is reachable from the keyboard and named
       (walkthrough item R14, E1196). */
    <ScrollTable caption={label}>
    <div className="principals-table" role="table" aria-label={label}>
      <div className="principals-row principals-row--head" role="row">
        {SORTABLE_COLUMNS.map((col) => {
          const isSorted = sortBy === col.key;
          const ariaSort = isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
          const SortIcon = isSorted ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
          return (
            <span
              key={col.key}
              className="principals-sort-cell"
              role="columnheader"
              aria-sort={ariaSort}
            >
              <button
                type="button"
                className={`principals-sort-btn${isSorted ? ' principals-sort-btn--active' : ''}`}
                onClick={() => toggleColumnSort(col.key)}
              >
                <span>{col.label}</span>
                <SortIcon size={16} className="principals-sort-icon" aria-hidden="true" />
              </button>
            </span>
          );
        })}
      </div>
      {rows.map((p: Principal) => (
        <div
          key={p.id}
          className={`principals-row${me?.id === p.id ? ' principals-row--me' : ''}`}
          role="row"
        >
          {/* Handle, not display name: this is the directory you search and
              filter by handle, so showing "Owner" here while the Assignee
              filter offers "dashboard_user" would make the two halves of the
              UI disagree. */}
          <span role="cell" className="principals-identity">
            {/* Card caea70ef: the row opens the identity's detail page. */}
            <Link
              className="principals-open"
              to={`?identity=${encodeURIComponent(p.id)}`}
              aria-label={`Open ${p.handle}`}
            >
              <PrincipalAvatar principal={p} size="sm" preferHandle />
            </Link>
            {p.displayName && <span className="principals-muted">{p.displayName}</span>}
            {me?.id === p.id && <span className="principals-you">you</span>}
            {p.provenance && <span className="principals-provenance">{p.provenance}</span>}
          </span>
          <span role="cell">{p.role || <em className="principals-muted">inherited</em>}</span>
          <span role="cell">{p.harness || '—'}</span>
          <span role="cell" className="principals-status-cell">
            <span className={`principals-status principals-status--${p.status}`}>{p.status}</span>
            {me?.id !== p.id && (
              PROTECTED_HANDLES[p.handle] ? (
                <button
                  type="button"
                  className="principals-toggle"
                  disabled
                  title={PROTECTED_HANDLES[p.handle]}
                >
                  Disable
                </button>
              ) : (
                <button
                  type="button"
                  className="principals-toggle"
                  disabled={togglingId === p.id}
                  aria-busy={togglingId === p.id}
                  onClick={() => togglePrincipal(p)}
                >
                  {p.status === 'active' ? 'Disable' : 'Enable'}
                </button>
              )
            )}
          </span>
          <span role="cell" className="principals-muted">{formatLastSeen(p.lastSeenAt)}</span>
        </div>
      ))}
    </div>
    </ScrollTable>
  );

  // Nothing is drawn until the identity read has answered, so no gate decides
  // on a partial answer.
  if (identityLoading) {
    return (
      <div className="principals-page">
        <div className="principals-empty" role="status">Loading…</div>
      </div>
    );
  }

  // The role acts, as the Access manager offered them (owner ruling 60307311
  // §1.2; card bc5cd9f0): administrator-session acts bounded by
  // `canAssignRole`, which the routes enforce.
  const roleActs = roleActsVisible && (
    <>
      {panelError && <div className="principals-error" role="alert">{panelError}</div>}
      {panelNotice && <div className="axm-notice" role="status">{panelNotice}</div>}
      <RolePanel
        principals={rolePrincipals}
        issuerRole={me?.role ?? null}
        ownPrincipalId={me?.id ?? null}
        onChanged={reload}
        onSearchTargets={setRoleTargetSearch}
        surface={surface}
      />
      <SetPasswordPanel
        principals={rolesHumanPrincipals}
        issuerRole={me?.role ?? null}
        ownPrincipalId={me?.id ?? null}
        onSearchTargets={setRoleTargetSearch}
        surface={surface}
      />
    </>
  );

  // THE DETAIL BRANCH, behind the directory's guard (design 5.1 rule 7).
  if (directoryVisible && openId) {
    const opened = openedInPage ?? (extraOpened?.id === openId ? extraOpened.principal : null);
    if (opened) {
      return (
        <IdentityDetailPage
          principal={opened}
          directory={principals}
          me={me}
          scopes={scopes}
          onDirectoryChanged={reload}
        />
      );
    }
    const detailLoading = loading || (extraOpened?.id === openId && extraOpened.loading);
    const detailFailed = failed || (extraOpened?.id === openId && extraOpened.failed);
    return (
      <div className="principals-page">
        <Link className="principals-back" to="/admin/identities">Back to Identities</Link>
        {detailLoading ? (
          <div className="principals-empty" role="status">Loading…</div>
        ) : detailFailed ? (
          <div className="principals-error" role="alert">
            Could not load principals. <button className="principals-inline-retry" onClick={reload}>Retry</button>
          </div>
        ) : (
          <div className="principals-empty">That identity is not in the directory this session can read.</div>
        )}
      </div>
    );
  }

  // THE LIST BRANCH, behind the directory's guard (design 5.1 rule 7): a
  // session that may not see the directory gets the page heading and the role
  // acts only — no count, no request-change button, no intro, no table and no
  // Create identity.
  if (!directoryVisible) {
    return (
      <div className="principals-page">
        <div className="principals-header">
          <div className="principals-title">
            <Users size={20} />
            <h1>Identities</h1>
          </div>
        </div>
        {roleActs}
      </div>
    );
  }

  const headerTotalCount = effectiveTab === 'roles'
    ? (lastDirectoryTotal !== null ? lastDirectoryTotal : rolesTotalCount)
    : totalCount;
  const directoryPanel = (
    <>
      {/* Card 66496447 (absorbed into a2d1e317): say when to use which. */}
      <p className="principals-intro">
        People, agents and services RelayHall can attribute work to. Use <strong>Create identity</strong>
        {' '}for an identity that is not your own connection: a service account (a CI bot, a Connector,
        an integration), a colleague when no identity provider is configured, or an agent that
        belongs to somebody else. It mints the credential in the same act when one is wanted. For
        your own agents, use <Link to="/settings/connections">My connections</Link>: it is the same
        act, and it is where they are listed afterwards. Identities are disabled here; credentials
        remain separately scoped and revocable.
      </p>

      {showCreate && (
        <CreateIdentityWizard
          onCreated={reload}
          onClose={() => { setShowCreate(false); reload(); }}
        />
      )}
      {mutationError && <div className="principals-error" role="alert">{mutationError}</div>}

      {unavailable ? (
        <div className="principals-empty">
          The identity substrate is not migrated on this environment yet, so there are no
          principals to show.
        </div>
      ) : loading && principals.length === 0 ? (
        <div className="principals-empty">Loading…</div>
      ) : failed && principals.length === 0 ? (
        // A failed lookup must not read as "there are no principals".
        <div className="principals-error" role="alert">
          Could not load principals. <button className="principals-inline-retry" onClick={reload}>Retry</button>
        </div>
      ) : principals.length === 0 && !filtersActive ? (
        <div className="principals-empty">No principals found.</div>
      ) : (
        <>
          {failed && (
            <div className="principals-error" role="alert">
              Could not load all principals. <button className="principals-inline-retry" onClick={reload}>Retry</button>
            </div>
          )}
          <div className="principals-controls">
            <div className="principals-search">
              <Search size={16} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search handle, name or role…"
                aria-label="Search principals"
              />
              {query && (
                <button
                  type="button"
                  className="principals-search-clear"
                  aria-label="Clear search"
                  onClick={() => { setQuery(''); setServerQuery(''); }}
                >
                  <X size={16} />
                </button>
              )}
            </div>
            <div className="principals-kind-filters">
              <button
                type="button"
                className={`principals-kind-filter ${kindFilter === 'all' ? 'principals-kind-filter--active' : ''}`}
                onClick={() => setKindFilter('all')}
              >
                All
              </button>
              {KIND_ORDER.map(kind => (
                <button
                  type="button"
                  key={kind}
                  className={`principals-kind-filter ${kindFilter === kind ? 'principals-kind-filter--active' : ''}`}
                  onClick={() => setKindFilter(kind)}
                >
                  {kind}
                </button>
              ))}
            </div>
            <label className="principals-select" htmlFor="principals-status">Status
              <select id="principals-status" className="principals-select-control" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}>
                <option value="all">Active, non-active folded</option>
                <option value="active">Active only</option>
                <option value="non-active">Non-active only</option>
              </select>
            </label>
            <label className="principals-select" htmlFor="principals-sort">Sort
              <select id="principals-sort" className="principals-select-control" value={sortBy} onChange={(e) => handleSortSelectChange(e.target.value as SortKey)}>
                <option value="handle">Handle A to Z</option>
                <option value="kind">Kind, then handle</option>
                <option value="role">Role</option>
                <option value="harness">Harness</option>
                <option value="status">Status</option>
                <option value="last-seen">Last seen, newest first</option>
              </select>
            </label>
          </div>

          {grouped.length === 0 && filtersActive ? (
            <div className="principals-empty">
              No principals match the current filters.{' '}
              <button className="principals-inline-retry" onClick={clearFilters}>
                Clear filters
              </button>
            </div>
          ) : null}

          {grouped.map(group => (
            <section key={group.kind} className="principals-group">
              <div className="principals-group-head">
                <h2 className="principals-group-title">{group.kind}</h2>
                <span className="principals-group-count">
                  {group.hasMore
                    ? `Showing ${group.loadedCount} of ${group.totalCount}`
                    : String(group.totalCount)}
                </span>
              </div>
              {group.rows.length > 0 && renderTable(group.rows, 'Accounts')}
              {group.folded.length > 0 && (
                <details className="principals-folded" open={statusFilter === 'non-active'}>
                  <summary className="principals-folded-summary">
                    Non-active {group.kind} identities ({group.folded.length})
                  </summary>
                  {renderTable(group.folded, `Non-active ${group.kind} identities`)}
                </details>
              )}
              {group.hasMore && (() => {
                const remaining = Math.max(0, group.totalCount - group.loadedCount);
                const kindLabel = `${group.kind} identities`;
                const loadMoreLabel = group.loadingMore
                  ? `Loading more ${kindLabel}…`
                  : remaining > 0
                    ? `Load more ${kindLabel} (showing ${group.loadedCount} of ${group.totalCount} — ${remaining} remaining)`
                    : `Load more ${kindLabel} (showing ${group.loadedCount} of ${group.totalCount})`;
                return (
                  <div className="principals-group-pagination">
                    <Button
                      variant="secondary"
                      size="standard"
                      fullWidth
                      ariaDisabled={group.loadingMore}
                      onClick={() => {
                        if (!group.loadingMore) void group.loadMore?.();
                      }}
                    >
                      {loadMoreLabel}
                    </Button>
                  </div>
                );
              })()}
            </section>
          ))}

          {(principals.length > 0 || totalCount > 0) && (
            <div className="principals-pagination">
              <span className="principals-pagination-status">
                Showing {principals.length} of {totalCount} identities
              </span>
            </div>
          )}
        </>
      )}
    </>
  );

  return (
    <div className="principals-page">
      <div className="principals-header">
        <div className="principals-title">
          <Users size={20} />
          <h1>Identities</h1>
          <span className="principals-count">{headerTotalCount}</span>
        </div>
        <div className="principals-header-actions">
          <RequestChangeDrawerButton target={{ kind: 'identity', principals }} />
          <Button variant="primary" icon={<Plus size={16} />} onClick={() => setShowCreate(value => !value)}>
            Create identity
          </Button>
          <button className="principals-refresh" onClick={reload} aria-label="Refresh principals">
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      {roleActsVisible ? (
        <>
          <SegmentedControl<PrincipalsTab>
            ariaLabel="Identities sections"
            className="principals-tabs"
            options={PRINCIPALS_TAB_OPTIONS}
            value={effectiveTab}
            onChange={setActiveTab}
            tabs={PRINCIPALS_TAB_IDS}
          />
          <div
            role="tabpanel"
            id={principalsPanelId(effectiveTab)}
            aria-labelledby={principalsTabId(effectiveTab)}
            tabIndex={0}
            className="principals-panel"
          >
            {effectiveTab === 'roles' ? roleActs : directoryPanel}
          </div>
        </>
      ) : directoryPanel}
    </div>
  );
};

export default PrincipalsPage;
