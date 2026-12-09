import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, Network, Search, X } from 'lucide-react';
import { Button } from '../components/Button';
import { authenticatedFetch } from '../utils/auth';
import { readJson } from '../components/access/accessShared';
import { useMyLenses } from '../hooks/useMyLenses';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { adminAudienceFrom } from '../config/adminNavigation';
import { formatDateTime } from '../utils/dateFormat';
import { GroupDirectoryBindings, IdentityProviders } from './AccessManagerPage';
import './AdministrationPages.css';
import { ScrollTable } from '../components/ui/ScrollTable';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const DIRECTORY_CATALOG_LIMIT = 25;
const CATALOG_SEARCH_DEBOUNCE_MS = 250;

/**
 * DIRECTORY - the admin lens's first section (RH-LENSES-d, card 4e159741;
 * design 96f0bd3d s8.4; owner design record 99d6b0ad s3.3 and s4).
 *
 * Three things an administrator needs in the first week, on one page: which
 * Identity providers are connected, whether their directory sync is healthy,
 * and the REMOTE-GROUP CATALOG - every group the directory has shown, with a
 * member count - with one-click *Use this group*.
 *
 * NOTHING HERE DECIDES AUTHORITY. Each read is the server's own projection:
 * the catalog is everything for a root login session and an empty list for
 * everyone else; the provider list and the sync read carry the root ceiling
 * and refuse anyone else, which this page renders as the section being absent,
 * never as an error. *Use this group* is offered to the admin lens and decided
 * by the route's own root ceiling.
 *
 * Card 94e78d19 (slice ADM-S3; design 3.2): the Identity providers editor and
 * the Group directory bindings moved here from the Access manager, with the
 * root mount they had there (design 5.1 rule 7). For a root session the
 * editor REPLACES the read-only provider list, so there is one list of
 * providers and one place to edit them.
 */

interface CatalogRow {
  id: string;
  identityProviderId: string;
  externalGroupRef: string;
  displayName: string | null;
  memberCount: number;
  sources: string[];
  lastSeenAt: string;
  boundGroupId: string | null;
  boundGroupName: string | null;
}

interface ProviderRow {
  id: string;
  name: string;
  status: string;
}

interface SyncRow {
  provider: string;
  lastSuccessAt: string | null;
  lastErrorPresent: boolean;
  stalenessThresholdHours: number;
  stale: boolean;
}

/** A section the server answered, refused (root ceiling: not shown), or failed to answer. */
type Section<T> = { state: 'loading' } | { state: 'ready'; rows: T[] } | { state: 'refused' } | { state: 'failed'; message: string };

type CatalogSection =
  | { state: 'loading' }
  | { state: 'ready'; rows: CatalogRow[]; total: number; hasMore: boolean; nextOffset: number | null; loadingMore: boolean }
  | { state: 'refused' }
  | { state: 'failed'; message: string };

async function readSection<T>(path: string, field: string): Promise<Section<T>> {
  try {
    const response = await authenticatedFetch(`${API_BASE}${path}`);
    if (response.status === 403 || response.status === 404) return { state: 'refused' };
    const data = await readJson(response);
    return { state: 'ready', rows: Array.isArray(data[field]) ? data[field] as T[] : [] };
  } catch (caught) {
    return { state: 'failed', message: caught instanceof Error ? caught.message : 'The board did not answer' };
  }
}

const when = (value: string | null): string => (value ? formatDateTime(value, 'never') : 'never');

export const DirectoryPage: React.FC = () => {
  const { lenses } = useMyLenses();
  // The Access manager's root predicate for its editors: root scope, or role
  // admin/orchestrator when the board did not answer scopes.
  const { me, scopes, settingsSurfaces, loading: identityLoading } = useMyPrincipal();
  const rootEditors = !identityLoading && adminAudienceFrom({ me, scopes, settingsSurfaces }, false).canManage;
  const [providers, setProviders] = useState<Section<ProviderRow>>({ state: 'loading' });
  const [sync, setSync] = useState<Section<SyncRow>>({ state: 'loading' });
  const [catalog, setCatalog] = useState<CatalogSection>({ state: 'loading' });
  const [catalogQuery, setCatalogQuery] = useState('');
  const [debouncedCatalogQuery, setDebouncedCatalogQuery] = useState('');
  const catalogSeqRef = useRef(0);
  const [using, setUsing] = useState<CatalogRow | null>(null);
  const [groupName, setGroupName] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = catalogQuery.trim();
    if (!trimmed) {
      setDebouncedCatalogQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedCatalogQuery(trimmed), CATALOG_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [catalogQuery]);

  const loadHealthSections = useCallback(async () => {
    const [p, s] = await Promise.all([
      readSection<ProviderRow>('/identity-providers', 'identityProviders'),
      readSection<SyncRow>('/groups/directory-sync', 'providers'),
    ]);
    setProviders(p);
    setSync(s);
  }, []);

  const loadCatalog = useCallback(async (offset: number, q: string, append: boolean) => {
    const seq = ++catalogSeqRef.current;
    if (append) {
      setCatalog((prev) => (prev.state === 'ready' ? { ...prev, loadingMore: true } : prev));
    }
    try {
      const params = new URLSearchParams({
        limit: String(DIRECTORY_CATALOG_LIMIT),
        offset: String(offset),
      });
      if (q) params.set('q', q);
      const response = await authenticatedFetch(`${API_BASE}/directory-group-references?${params.toString()}`);
      if (seq !== catalogSeqRef.current) return;
      if (response.status === 403 || response.status === 404) {
        setCatalog({ state: 'refused' });
        return;
      }
      const data = await readJson(response);
      if (seq !== catalogSeqRef.current) return;
      const incoming = Array.isArray(data.references) ? (data.references as CatalogRow[]) : [];
      const hasMore = Boolean(data.hasMore);
      const nextOffset = typeof data.nextOffset === 'number'
        ? data.nextOffset
        : (hasMore ? offset + incoming.length : null);
      setCatalog((prev) => {
        if (append && prev.state === 'ready') {
          const seen = new Set(prev.rows.map((row) => row.id));
          const merged = [...prev.rows];
          for (const row of incoming) {
            if (!seen.has(row.id)) {
              seen.add(row.id);
              merged.push(row);
            }
          }
          return {
            state: 'ready',
            rows: merged,
            total: typeof data.total === 'number' ? data.total : merged.length,
            hasMore,
            nextOffset,
            loadingMore: false,
          };
        }
        return {
          state: 'ready',
          rows: incoming,
          total: typeof data.total === 'number' ? data.total : incoming.length,
          hasMore,
          nextOffset,
          loadingMore: false,
        };
      });
    } catch (caught) {
      if (seq !== catalogSeqRef.current) return;
      if (append) {
        setCatalog((prev) => (prev.state === 'ready' ? { ...prev, loadingMore: false } : prev));
        setError(caught instanceof Error ? caught.message : 'The board did not answer');
      } else {
        setCatalog({ state: 'failed', message: caught instanceof Error ? caught.message : 'The board did not answer' });
      }
    }
  }, []);

  useEffect(() => { void loadHealthSections(); }, [loadHealthSections]);
  useEffect(() => { void loadCatalog(0, debouncedCatalogQuery, false); }, [loadCatalog, debouncedCatalogQuery]);

  const loadMoreCatalog = () => {
    if (catalog.state !== 'ready' || !catalog.hasMore || catalog.loadingMore) return;
    const offset = catalog.nextOffset ?? catalog.rows.length;
    void loadCatalog(offset, debouncedCatalogQuery, true);
  };

  const providerName = useMemo(() => {
    const names = new Map<string, string>();
    if (providers.state === 'ready') for (const provider of providers.rows) names.set(provider.id, provider.name);
    return (id: string): string => names.get(id) ?? names.get(id.replace(/^scim:/, '')) ?? id;
  }, [providers]);

  const surface = useCallback((kind: 'notice' | 'error', message: string) => {
    if (kind === 'notice') { setNotice(message); setError(null); }
    else { setError(message); setNotice(null); }
  }, []);

  const startUsing = (row: CatalogRow) => {
    setUsing(row);
    setGroupName(row.displayName ?? row.externalGroupRef);
    setNotice(null);
    setError(null);
  };

  const bindReference = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!using) return;
    setBusy(true);
    setError(null);
    try {
      const name = groupName.trim();
      const data = await readJson(await authenticatedFetch(`${API_BASE}/directory-group-references/${using.id}/use`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(name ? { name } : {}),
      }));
      setNotice(`Created the group "${data.groupName}" from ${using.externalGroupRef}, with ${data.memberCountApplied} `
        + `${data.memberCountApplied === 1 ? 'member' : 'members'}.`);
      setUsing(null);
      await Promise.all([loadHealthSections(), loadCatalog(0, debouncedCatalogQuery, false)]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The group could not be created');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <Network aria-hidden="true" />
        <h1>Directory</h1>
      </header>
      <p className="admin-page-intro">
        The Identity providers people sign in through, how recently each one synchronised, and every directory group
        the board has seen. Using a directory group creates a board group that follows the directory&apos;s membership.
      </p>
      {notice && <div className="admin-page-notice" role="status">{notice}</div>}
      {error && <div className="admin-page-error" role="alert">{error}</div>}

      {rootEditors && <IdentityProviders surface={surface} />}
      {!rootEditors && !identityLoading && providers.state !== 'refused' && (
        <section className="admin-page-panel" aria-labelledby="directory-providers-heading">
          <h2 id="directory-providers-heading">Identity providers</h2>
          {providers.state === 'loading' && <p className="admin-page-muted"><Loader2 className="admin-page-spin" aria-hidden="true" /> Loading…</p>}
          {providers.state === 'failed' && <p className="admin-page-error" role="alert">{providers.message}</p>}
          {providers.state === 'ready' && providers.rows.length === 0 && (
            <div className="admin-page-empty">
              <p><strong>No Identity provider is connected yet.</strong></p>
              <p>
                People sign in with a board password until one is. A root session connects one in the Identity
                providers editor on this page; its groups then appear below as people sign in.
              </p>
            </div>
          )}
          {providers.state === 'ready' && providers.rows.length > 0 && (
            <ul className="admin-page-list">
              {providers.rows.map((provider) => (
                <li key={provider.id}><strong>{provider.name}</strong> <span className="admin-page-muted">{provider.status}</span></li>
              ))}
            </ul>
          )}
        </section>
      )}

      {sync.state !== 'refused' && (
        <section className="admin-page-panel" aria-labelledby="directory-sync-heading">
          <h2 id="directory-sync-heading">Sync health</h2>
          {sync.state === 'loading' && <p className="admin-page-muted"><Loader2 className="admin-page-spin" aria-hidden="true" /> Loading…</p>}
          {sync.state === 'failed' && <p className="admin-page-error" role="alert">{sync.message}</p>}
          {sync.state === 'ready' && sync.rows.length === 0 && (
            <p className="admin-page-empty">No directory has synchronised yet. A sign-in that carries groups, or a SCIM push, records the first sync.</p>
          )}
          {sync.state === 'ready' && sync.rows.length > 0 && (
            <ScrollTable caption="Last successful sync per directory">
            <table className="admin-page-table">
              <caption className="admin-page-caption">Last successful sync per directory</caption>
              <thead><tr><th scope="col">Directory</th><th scope="col">Last success</th><th scope="col">State</th></tr></thead>
              <tbody>
                {sync.rows.map((row) => (
                  <tr key={row.provider}>
                    <td>{providerName(row.provider)}</td>
                    <td>{when(row.lastSuccessAt)}</td>
                    <td>
                      {row.stale
                        ? <span className="admin-page-badge admin-page-badge--warning">Stale (over {row.stalenessThresholdHours} h)</span>
                        : <span className="admin-page-badge">Current</span>}
                      {row.lastErrorPresent && <span className="admin-page-badge admin-page-badge--warning">Last attempt failed</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </ScrollTable>
          )}
        </section>
      )}

      <section className="admin-page-panel" aria-labelledby="directory-catalog-heading">
        <h2 id="directory-catalog-heading">Directory groups</h2>
        {catalog.state === 'loading' && <p className="admin-page-muted"><Loader2 className="admin-page-spin" aria-hidden="true" /> Loading…</p>}
        {catalog.state === 'failed' && <p className="admin-page-error" role="alert">{catalog.message}</p>}
        {catalog.state === 'refused' && <p className="admin-page-empty">There are no directory groups to show here.</p>}
        {catalog.state === 'ready' && (catalog.rows.length > 0 || catalog.total > 0 || catalogQuery.trim().length > 0) && (
          <div className="admin-catalog-toolbar">
            <div className="admin-catalog-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="text"
                value={catalogQuery}
                onChange={(event) => setCatalogQuery(event.target.value)}
                placeholder="Search directory groups…"
                aria-label="Search directory groups"
              />
              {catalogQuery && (
                <button
                  type="button"
                  className="admin-catalog-search-clear"
                  aria-label="Clear directory group search"
                  onClick={() => { setCatalogQuery(''); setDebouncedCatalogQuery(''); }}
                >
                  <X size={16} />
                </button>
              )}
            </div>
          </div>
        )}
        {catalog.state === 'ready' && catalog.rows.length === 0 && catalogQuery.trim().length > 0 && (
          <div className="admin-page-empty">
            <p>No directory groups match your search.</p>
            <Button
              variant="secondary"
              size="compact"
              onClick={() => { setCatalogQuery(''); setDebouncedCatalogQuery(''); }}
            >
              Clear search
            </Button>
          </div>
        )}
        {catalog.state === 'ready' && catalog.rows.length === 0 && catalogQuery.trim().length === 0 && (
          <div className="admin-page-empty">
            <p><strong>No directory groups to show.</strong></p>
            <p>
              Groups appear here once the directory has shown them: when someone signs in through an Identity provider
              that sends group claims, or when the directory pushes groups over SCIM. Only counts are shown, never the
              people in a group.
            </p>
          </div>
        )}
        {catalog.state === 'ready' && catalog.rows.length > 0 && (
          <>
            <ScrollTable caption="Directory groups">
            <table className="admin-page-table">
              <caption className="admin-page-caption">Every directory group the board has seen, with how many people carry it</caption>
              <thead>
                <tr>
                  <th scope="col">Directory group</th>
                  <th scope="col">Identity provider</th>
                  <th scope="col">People</th>
                  <th scope="col">Seen through</th>
                  <th scope="col">Last seen</th>
                  <th scope="col">Board group</th>
                </tr>
              </thead>
              <tbody>
                {catalog.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      {row.displayName && <span className="admin-page-name">{row.displayName}</span>}
                      <code className="admin-page-ref">{row.externalGroupRef}</code>
                    </td>
                    <td>{providerName(row.identityProviderId)}</td>
                    <td>{row.memberCount}</td>
                    <td>{row.sources.join(', ') || 'retained'}</td>
                    <td>{when(row.lastSeenAt)}</td>
                    <td>
                      {row.boundGroupName
                        ? <Link to="/admin/groups">{row.boundGroupName}</Link>
                        : lenses.admin
                          ? (
                            <Button
                              size="compact"
                              variant="secondary"
                              onClick={() => startUsing(row)}
                              ariaLabel={`Use the directory group ${row.displayName ?? row.externalGroupRef}`}
                            >
                              Use this group
                            </Button>
                          )
                          : <span className="admin-page-muted">Not used</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </ScrollTable>
            <div className="admin-catalog-pagination">
              {catalog.hasMore ? (() => {
                const remaining = Math.max(0, catalog.total - catalog.rows.length);
                return (
                  <Button
                    variant="secondary"
                    size="standard"
                    fullWidth
                    ariaDisabled={catalog.loadingMore}
                    onClick={loadMoreCatalog}
                  >
                    {catalog.loadingMore
                      ? 'Loading more directory groups…'
                      : remaining > 0
                        ? `Load more directory groups (showing ${catalog.rows.length} of ${catalog.total} — ${remaining} remaining)`
                        : `Load more directory groups (showing ${catalog.rows.length} of ${catalog.total})`}
                  </Button>
                );
              })() : (
                <span className="admin-catalog-status">
                  Showing {catalog.rows.length} of {catalog.total} directory groups
                </span>
              )}
            </div>
          </>
        )}
        {using && (
          <form className="admin-page-form" onSubmit={bindReference} aria-labelledby="directory-use-heading">
            <h3 id="directory-use-heading">Use {using.displayName ?? using.externalGroupRef}</h3>
            <p className="admin-page-muted">
              Creates a board group bound to this directory group and adds the {using.memberCount}{' '}
              {using.memberCount === 1 ? 'person' : 'people'} who carry it, in one step. It is not featured until you
              feature it.
            </p>
            <label className="admin-page-label" htmlFor="directory-use-name">Group name</label>
            <input
              id="directory-use-name"
              className="form-input"
              value={groupName}
              onChange={(event) => setGroupName(event.target.value)}
              maxLength={200}
            />
            <div className="admin-page-actions">
              <Button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create and bind'}</Button>
              <Button variant="secondary" onClick={() => setUsing(null)} disabled={busy}>Cancel</Button>
            </div>
          </form>
        )}
      </section>

      {rootEditors && <GroupDirectoryBindings surface={surface} />}
    </div>
  );
};

export default DirectoryPage;
