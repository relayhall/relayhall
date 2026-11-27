import React, { useCallback, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Users, RefreshCw, Search, Plus, X } from 'lucide-react';
import { usePrincipals, useMyPrincipal } from '../hooks/usePrincipals';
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

const KIND_ORDER: PrincipalKind[] = ['human', 'service', 'agent'];
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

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
type SortKey = 'handle' | 'last-seen';

function lastSeenValue(principal: Principal): number {
  const seen = principal.lastSeenAt ? new Date(principal.lastSeenAt).getTime() : NaN;
  return Number.isNaN(seen) ? -Infinity : seen;
}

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
  // Card 419b1909 (subtask 2085330): this page reads the directory through
  // the server's pages (GET /principals?limit=200, then nextCursor), the same
  // paging REST, MCP and the CLI expose; the count is the server's total of
  // principals this session may list. The role acts pick their targets from
  // the same read, as they did in the Access manager.
  const { principals, total, loading, unavailable, failed, reload } = usePrincipals({ paged: true });
  const { me, scopes, settingsSurfaces, loading: identityLoading } = useMyPrincipal();
  const audience = adminAudienceFrom({ me, scopes, settingsSurfaces }, false);
  const directoryVisible = identitiesDirectoryVisible({ surfaces: audience.surfaces, canManage: audience.canManage });
  const roleActsVisible = mayChangeRoles(me?.role ?? null, scopes);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const surface = useCallback((kind: 'notice' | 'error', message: string) => {
    if (kind === 'notice') { setPanelNotice(message); setPanelError(null); }
    else { setPanelError(message); setPanelNotice(null); }
  }, []);
  // Card caea70ef: `?identity=<id>` opens one identity's detail page inside
  // this page, so it needs no route of its own. Since card 94e78d19 (ADM-S3)
  // it is behind the directory's own guard, not only the page guard: a session
  // that may not see the directory gets neither the detail view nor its
  // not-found state. The id is only ever matched against the directory below;
  // nothing is asked about an id the directory lacks.
  const [searchParams] = useSearchParams();
  const openId = searchParams.get('identity');
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<PrincipalKind | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortKey>('handle');
  const [showCreate, setShowCreate] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);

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
    const matches = principals.filter(p => {
      if (kindFilter !== 'all' && p.kind !== kindFilter) return false;
      if (!needle) return true;
      return (
        p.handle.toLowerCase().includes(needle) ||
        (p.displayName || '').toLowerCase().includes(needle) ||
        (p.role || '').toLowerCase().includes(needle)
      );
    });

    const order = (a: Principal, b: Principal) => (sortBy === 'last-seen'
      ? lastSeenValue(b) - lastSeenValue(a) || a.handle.localeCompare(b.handle)
      : a.handle.localeCompare(b.handle));
    return KIND_ORDER.map(kind => {
      const ofKind = matches.filter(p => p.kind === kind).sort(order);
      return {
        kind,
        rows: statusFilter === 'non-active' ? [] : ofKind.filter(p => p.status === 'active'),
        folded: statusFilter === 'active' ? [] : ofKind.filter(p => p.status !== 'active'),
      };
    }).filter(group => group.rows.length + group.folded.length > 0);
  }, [principals, query, kindFilter, statusFilter, sortBy]);

  const counts = useMemo(() => {
    const byKind = new Map<PrincipalKind, number>();
    for (const p of principals) byKind.set(p.kind, (byKind.get(p.kind) || 0) + 1);
    return byKind;
  }, [principals]);

  const filtersActive = Boolean(query.trim() || kindFilter !== 'all' || statusFilter !== 'all');

  const renderTable = (rows: Principal[], label: string) => (
    /* Scrolls horizontally at narrow widths, so it is reachable from the
       keyboard and named (walkthrough item R14). */
    <div className="principals-table" role="table" aria-label={label} tabIndex={0}>
      <div className="principals-row principals-row--head" role="row">
        <span role="columnheader">Identity</span>
        <span role="columnheader">Role</span>
        <span role="columnheader">Harness</span>
        <span role="columnheader">Status</span>
        <span role="columnheader">Last seen</span>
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
        principals={principals}
        issuerRole={me?.role ?? null}
        ownPrincipalId={me?.id ?? null}
        onChanged={reload}
        surface={surface}
      />
      <SetPasswordPanel
        principals={principals}
        issuerRole={me?.role ?? null}
        ownPrincipalId={me?.id ?? null}
        surface={surface}
      />
    </>
  );

  // THE DETAIL BRANCH, behind the directory's guard (design 5.1 rule 7).
  if (directoryVisible && openId) {
    const opened = principals.find((p) => p.id === openId);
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
    return (
      <div className="principals-page">
        <Link className="principals-back" to="/admin/identities">Back to Identities</Link>
        {loading ? (
          <div className="principals-empty" role="status">Loading…</div>
        ) : failed ? (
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

  return (
    <div className="principals-page">
      <div className="principals-header">
        <div className="principals-title">
          <Users size={20} />
          <h1>Identities</h1>
          <span className="principals-count">{total ?? principals.length}</span>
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
      ) : loading ? (
        <div className="principals-empty">Loading…</div>
      ) : failed ? (
        // A failed lookup must not read as "there are no principals".
        <div className="principals-error" role="alert">
          Could not load principals. <button className="principals-inline-retry" onClick={reload}>Retry</button>
        </div>
      ) : principals.length === 0 ? (
        <div className="principals-empty">No principals found.</div>
      ) : (
        <>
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
                  onClick={() => setQuery('')}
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
                All ({principals.length})
              </button>
              {KIND_ORDER.map(kind => (
                <button
                  type="button"
                  key={kind}
                  className={`principals-kind-filter ${kindFilter === kind ? 'principals-kind-filter--active' : ''}`}
                  onClick={() => setKindFilter(kind)}
                >
                  {kind} ({counts.get(kind) || 0})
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
              <select id="principals-sort" className="principals-select-control" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)}>
                <option value="handle">Handle A to Z</option>
                <option value="last-seen">Last seen, newest first</option>
              </select>
            </label>
          </div>

          {grouped.length === 0 && filtersActive ? (
            <div className="principals-empty">
              No principals match the current filters.{' '}
              <button
                className="principals-inline-retry"
                onClick={() => { setQuery(''); setKindFilter('all'); setStatusFilter('all'); }}
              >
                Clear filters
              </button>
            </div>
          ) : null}

          {grouped.map(group => (
            <section key={group.kind} className="principals-group">
              <h2 className="principals-group-title">{group.kind}</h2>
              {group.rows.length > 0 && renderTable(group.rows, 'Accounts')}
              {group.folded.length > 0 && (
                <details className="principals-folded" open={statusFilter === 'non-active'}>
                  <summary className="principals-folded-summary">
                    Non-active {group.kind} identities ({group.folded.length})
                  </summary>
                  {renderTable(group.folded, `Non-active ${group.kind} identities`)}
                </details>
              )}
            </section>
          ))}
        </>
      )}
      {roleActs}
    </div>
  );
};

export default PrincipalsPage;
