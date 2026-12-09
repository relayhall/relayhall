import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import './KnowledgeRepositoriesTab.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export const CODEMAP_LOCATOR_BANNER =
  'CodeMap is a structural locator, not source truth; read the exact source file/lines before citing behavior. Files with zero extracted symbols are absent from graph nodes.';

export interface RepositoryAttachmentView {
  id: string;
  targetType: 'group' | 'project';
  targetId: string;
  attachedAt?: string | null;
}

export interface RepositorySyncView {
  state: string;
  defaultBranchResolved?: string | null;
  trackedBranches?: string[];
  prunedBranches?: string[];
  lastRebuildAt?: string | null;
  lastCommitSha?: string | null;
  zeroNodeFileCount?: number;
  prescanRedactedCount?: number;
  branchTruncationReason?: string | null;
  lastErrorCode?: string | null;
  lastErrorRedacted?: string | null;
}

export interface KnowledgeRepositoryView {
  id: string;
  serviceId: string;
  displayName: string;
  url: string;
  providerType?: string;
  branch?: string | null;
  branchMode?: 'auto' | 'pinned';
  extraBranches?: string[];
  releaseGlobs?: string[];
  maxTrackedBranches?: number;
  ownerPrincipalId?: string | null;
  projectId?: string | null;
  credentialRef?: string | null;
  sourceResourceId?: string | null;
  state: 'registered' | 'active' | 'disabled' | 'unregistered';
  locked?: boolean;
  attachments?: RepositoryAttachmentView[];
  sync?: RepositorySyncView;
}

interface DiscoveredRepo {
  name: string;
  url: string;
  defaultBranch?: string;
}

interface KnowledgeRepositoriesTabProps {
  initialRepositoryId?: string | null;
}

function readInitialQueryParams(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const params = new URLSearchParams(window.location.search);
  const out: Record<string, string> = {};
  for (const key of ['action', 'projectId', 'sourceResourceId', 'url', 'name', 'branch', 'serviceId']) {
    const val = params.get(key);
    if (val) out[key] = val;
  }
  return out;
}

export const KnowledgeRepositoriesTab: React.FC<KnowledgeRepositoriesTabProps> = ({ initialRepositoryId = null }) => {
  const initialQuery = useMemo(() => readInitialQueryParams(), []);
  const [repos, setRepos] = useState<KnowledgeRepositoryView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [serviceFilter, setServiceFilter] = useState(initialQuery.serviceId ?? '');
  const [stateFilter, setStateFilter] = useState<string>('all');
  const [syncFilter, setSyncFilter] = useState<string>('all');

  const [selectedId, setSelectedId] = useState<string | null>(initialRepositoryId);
  const [selectedRepo, setSelectedRepo] = useState<KnowledgeRepositoryView | null>(null);
  const [showRegister, setShowRegister] = useState(initialQuery.action === 'register');

  // Registration form
  const [regServiceId, setRegServiceId] = useState(initialQuery.serviceId ?? '');
  const [regDisplayName, setRegDisplayName] = useState(initialQuery.name ?? '');
  const [regUrl, setRegUrl] = useState(initialQuery.url ?? '');
  const [regOwnerId, setRegOwnerId] = useState('');
  const [regProjectId, setRegProjectId] = useState(initialQuery.projectId ?? '');
  const [regGroupIds, setRegGroupIds] = useState('');
  const [regCredentialRef, setRegCredentialRef] = useState('');
  const [regSourceResourceId, setRegSourceResourceId] = useState(initialQuery.sourceResourceId ?? '');
  const [regBranchMode, setRegBranchMode] = useState<'auto' | 'pinned'>(initialQuery.branch ? 'pinned' : 'auto');
  const [regBranch, setRegBranch] = useState(initialQuery.branch ?? '');
  const [regExtraBranches, setRegExtraBranches] = useState('');
  const [regReleaseGlobs, setRegReleaseGlobs] = useState('');
  const [regMaxBranches, setRegMaxBranches] = useState(3);
  const [regBusy, setRegBusy] = useState(false);
  const [regMessage, setRegMessage] = useState<string | null>(null);

  // Import from Org discovery
  const [discoverCredId, setDiscoverCredId] = useState('');
  const [discovered, setDiscovered] = useState<DiscoveredRepo[]>([]);
  const [discoverNotice, setDiscoverNotice] = useState<string | null>(null);

  // Detail actions
  const [detailNotice, setDetailNotice] = useState<string | null>(null);
  const [stepUpToken, setStepUpToken] = useState('');
  const [attachTargetType, setAttachTargetType] = useState<'group' | 'project'>('group');
  const [attachTargetId, setAttachTargetId] = useState('');
  const [attachReason, setAttachReason] = useState('');
  const [editExtras, setEditExtras] = useState('');
  const [editGlobs, setEditGlobs] = useState('');
  const [editMaxBranches, setEditMaxBranches] = useState(3);

  // CodeMap Explorer
  const [explorerBranch, setExplorerBranch] = useState('');
  const [explorerQuery, setExplorerQuery] = useState('');
  const [explorerNodeId, setExplorerNodeId] = useState('');
  const [explorerFromNodeId, setExplorerFromNodeId] = useState('');
  const [explorerToNodeId, setExplorerToNodeId] = useState('');
  const [explorerFilePath, setExplorerFilePath] = useState('');
  const [explorerOutput, setExplorerOutput] = useState<string | null>(null);
  const [explorerNotice, setExplorerNotice] = useState<string | null>(null);

  const loadRepos = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = serviceFilter.trim() ? `?serviceId=${encodeURIComponent(serviceFilter.trim())}` : '';
      const res = await authenticatedFetch(`${API}/knowledge-repositories${qs}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.message || `Failed to load repositories (${res.status})`);
      }
      const data = await res.json();
      setRepos(Array.isArray(data.repositories) ? data.repositories : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load repositories');
    } finally {
      setLoading(false);
    }
  }, [serviceFilter]);

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  const loadDetail = useCallback(async (id: string) => {
    setDetailNotice(null);
    setExplorerOutput(null);
    setExplorerNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/${encodeURIComponent(id)}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setDetailNotice(body?.message || `Could not load repository (${res.status})`);
      setSelectedRepo(null);
      return;
    }
    const data = await res.json();
    const repo = data.repository as KnowledgeRepositoryView;
    setSelectedRepo(repo);
    setEditExtras((repo.extraBranches ?? []).join(', '));
    setEditGlobs((repo.releaseGlobs ?? []).join(', '));
    setEditMaxBranches(repo.maxTrackedBranches ?? 3);
  }, []);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setSelectedRepo(null);
  }, [selectedId, loadDetail]);

  const filteredRepos = useMemo(() => {
    return repos.filter((r) => {
      if (stateFilter !== 'all' && r.state !== stateFilter) return false;
      if (syncFilter !== 'all' && (r.sync?.state ?? 'pending') !== syncFilter) return false;
      return true;
    });
  }, [repos, stateFilter, syncFilter]);

  const handleDiscover = async () => {
    if (!discoverCredId.trim()) return;
    setDiscoverNotice(null);
    setDiscovered([]);
    const res = await authenticatedFetch(
      `${API}/knowledge-repositories/forge-credentials/${encodeURIComponent(discoverCredId.trim())}/discover`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
    );
    const body = await res.json().catch(() => ({}));
    if (res.status === 503 && body?.code === 'CODEMAP_EXTENSION_NOT_ENABLED') {
      setDiscoverNotice('CodeMap extension not enabled on this Service (503 CODEMAP_EXTENSION_NOT_ENABLED).');
      return;
    }
    if (!res.ok) {
      setDiscoverNotice(body?.message || `Discovery failed (${res.status})`);
      return;
    }
    setDiscovered(Array.isArray(body.repositories) ? body.repositories : []);
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegBusy(true);
    setRegMessage(null);
    try {
      const groupIds = regGroupIds.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      const extraBranches = regExtraBranches.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      const releaseGlobs = regReleaseGlobs.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      const payload: Record<string, unknown> = {
        serviceId: regServiceId.trim(),
        displayName: regDisplayName.trim(),
        url: regUrl.trim(),
        ownerPrincipalId: regOwnerId.trim(),
        projectId: regProjectId.trim(),
        groupIds,
        branchMode: regBranchMode,
        maxTrackedBranches: regMaxBranches,
      };
      if (regBranchMode === 'pinned' && regBranch.trim()) payload.branch = regBranch.trim();
      if (regCredentialRef.trim()) payload.credentialRef = regCredentialRef.trim();
      if (regSourceResourceId.trim()) payload.sourceResourceId = regSourceResourceId.trim();
      if (extraBranches.length > 0) payload.extraBranches = extraBranches;
      if (releaseGlobs.length > 0) payload.releaseGlobs = releaseGlobs;

      const res = await authenticatedFetch(`${API}/knowledge-repositories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.message || `Registration failed (${res.status})`);
      setRegMessage(`Registered repository ${body.repository?.displayName ?? ''}.`);
      setShowRegister(false);
      await loadRepos();
    } catch (err) {
      setRegMessage(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setRegBusy(false);
    }
  };

  const handleUpdateSettings = async () => {
    if (!selectedRepo) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/${encodeURIComponent(selectedRepo.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        extraBranches: editExtras.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        releaseGlobs: editGlobs.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        maxTrackedBranches: editMaxBranches,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setDetailNotice(body?.message || `Update failed (${res.status})`);
      return;
    }
    setDetailNotice('Repository branch policy updated.');
    await loadDetail(selectedRepo.id);
  };

  const handleDirectAttach = async () => {
    if (!selectedRepo || !attachTargetId.trim()) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/${encodeURIComponent(selectedRepo.id)}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: attachTargetType, targetId: attachTargetId.trim(), stepUpToken: stepUpToken.trim() }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setDetailNotice(body?.message || `Attach failed (${res.status})`);
      return;
    }
    setDetailNotice('Attachment added.');
    await loadDetail(selectedRepo.id);
  };

  const handleRequestAttach = async () => {
    if (!selectedRepo || !attachTargetId.trim()) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(`${API}/delegation/access-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'change',
        targetType: 'knowledge.repository_attach',
        targetId: selectedRepo.id,
        change: { targetType: attachTargetType, targetId: attachTargetId.trim() },
        reason: attachReason.trim() || 'Request attachment of repository to target group or project.',
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setDetailNotice(body?.message || `Attach request failed (${res.status})`);
      return;
    }
    setDetailNotice(`Attach change request filed (${body.approval?.id ?? 'pending'}).`);
  };

  const handleDetach = async (attachmentId: string) => {
    if (!selectedRepo) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(
      `${API}/knowledge-repositories/${encodeURIComponent(selectedRepo.id)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: 'DELETE' },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setDetailNotice(body?.message || `Detach failed (${res.status})`);
      return;
    }
    setDetailNotice('Attachment removed.');
    await loadDetail(selectedRepo.id);
  };

  const handleRebuild = async () => {
    if (!selectedRepo) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/${encodeURIComponent(selectedRepo.id)}/rebuild`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpToken: stepUpToken.trim() }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 409) {
      setDetailNotice('Rebuild already queued for this repository (409 REBUILD_ALREADY_QUEUED).');
      return;
    }
    if (res.status === 429) {
      setDetailNotice('Daily rebuild limit exceeded for this repository (429 REBUILD_DAILY_LIMIT_EXCEEDED).');
      return;
    }
    if (!res.ok) {
      setDetailNotice(body?.message || `Rebuild failed (${res.status})`);
      return;
    }
    setDetailNotice('CodeMap rebuild queued.');
    await loadDetail(selectedRepo.id);
  };

  const handleUnregister = async () => {
    if (!selectedRepo) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/${encodeURIComponent(selectedRepo.id)}/unregister`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpToken: stepUpToken.trim() }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setDetailNotice(body?.message || `Unregister failed (${res.status})`);
      return;
    }
    setDetailNotice('Repository unregistered.');
    await loadDetail(selectedRepo.id);
    await loadRepos();
  };

  const handleRequestErase = async () => {
    if (!selectedRepo) return;
    setDetailNotice(null);
    const res = await authenticatedFetch(`${API}/delegation/access-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'change',
        targetType: 'knowledge.repository_erase',
        targetId: selectedRepo.id,
        change: {},
        reason: 'Erase unregistered repository and purge CodeMap mirror and index.',
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setDetailNotice(body?.message || `Erase request failed (${res.status})`);
      return;
    }
    setDetailNotice(`Erase change request filed (${body.approval?.id ?? 'pending'}).`);
  };

  const callExplorer = async (path: string) => {
    if (!selectedRepo) return;
    setExplorerNotice(null);
    setExplorerOutput(null);
    const res = await authenticatedFetch(`${API}/code-map/repos/${encodeURIComponent(selectedRepo.id)}${path}`);
    const body = await res.json().catch(() => ({}));
    if (res.status === 503 && body?.code === 'CODEMAP_EXTENSION_NOT_ENABLED') {
      setExplorerNotice('CodeMap extension not enabled on this Service (503 CODEMAP_EXTENSION_NOT_ENABLED).');
      return;
    }
    if (!res.ok) {
      setExplorerNotice(body?.message || `CodeMap query failed (${res.status})`);
      return;
    }
    setExplorerOutput(JSON.stringify(body, null, 2));
  };

  return (
    <section className="codemap-repo-section" aria-label="Knowledge repositories">
      <div className="codemap-repo-toolbar">
        <div className="codemap-repo-filters">
          <div className="codemap-repo-field">
            <label htmlFor="codemap-filter-service">Service ID</label>
            <input
              id="codemap-filter-service"
              value={serviceFilter}
              onChange={(e) => setServiceFilter(e.target.value)}
              placeholder="Optional Service UUID"
            />
          </div>
          <div className="codemap-repo-field">
            <label htmlFor="codemap-filter-state">State</label>
            <select id="codemap-filter-state" value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
              <option value="all">All states</option>
              <option value="registered">Registered</option>
              <option value="active">Active</option>
              <option value="disabled">Disabled</option>
              <option value="unregistered">Unregistered</option>
            </select>
          </div>
          <div className="codemap-repo-field">
            <label htmlFor="codemap-filter-sync">Sync</label>
            <select id="codemap-filter-sync" value={syncFilter} onChange={(e) => setSyncFilter(e.target.value)}>
              <option value="all">All sync states</option>
              <option value="pending">Pending</option>
              <option value="syncing">Syncing</option>
              <option value="deferred_ci_load">Deferred CI load</option>
              <option value="ready">Ready</option>
              <option value="stale">Stale</option>
              <option value="unavailable">Unavailable</option>
              <option value="error">Error</option>
            </select>
          </div>
        </div>
        <div className="codemap-actions-row">
          <Button variant="secondary" size="compact" onClick={() => void loadRepos()} disabled={loading}>
            Refresh
          </Button>
          <Button variant="primary" size="compact" onClick={() => setShowRegister((v) => !v)}>
            {showRegister ? 'Close wizard' : 'Register repository'}
          </Button>
        </div>
      </div>

      {regMessage && <p className="codemap-notice" role="status">{regMessage}</p>}

      {showRegister && (
        <form className="knowledge-card" onSubmit={handleRegister} aria-label="Register repository">
          <h2>Register repository</h2>
          <div className="codemap-repo-filters">
            <div className="codemap-repo-field">
              <label htmlFor="codemap-discover-cred">Import from Org (Credential ID)</label>
              <input
                id="codemap-discover-cred"
                value={discoverCredId}
                onChange={(e) => setDiscoverCredId(e.target.value)}
                placeholder="Org credential UUID"
              />
            </div>
            <Button type="button" variant="secondary" size="compact" onClick={() => void handleDiscover()}>
              Discover org repositories
            </Button>
          </div>
          {discoverNotice && <p className="codemap-notice" role="status">{discoverNotice}</p>}
          {discovered.length > 0 && (
            <ul className="codemap-repo-list">
              {discovered.map((d) => (
                <li key={d.url} className="codemap-repo-item">
                  <span>{d.name} ({d.url})</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="compact"
                    onClick={() => {
                      setRegDisplayName(d.name);
                      setRegUrl(d.url);
                      if (d.defaultBranch) setRegBranch(d.defaultBranch);
                    }}
                  >
                    Use repository
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="reg-service-id">Service ID</label>
              <input id="reg-service-id" required value={regServiceId} onChange={(e) => setRegServiceId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-display-name">Display name</label>
              <input id="reg-display-name" required value={regDisplayName} onChange={(e) => setRegDisplayName(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-url">Repository URL</label>
              <input id="reg-url" required value={regUrl} onChange={(e) => setRegUrl(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-owner-id">Owner Principal ID</label>
              <input id="reg-owner-id" required value={regOwnerId} onChange={(e) => setRegOwnerId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-project-id">Project ID</label>
              <input id="reg-project-id" required value={regProjectId} onChange={(e) => setRegProjectId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-group-ids">Group IDs (1..32, comma-separated)</label>
              <input id="reg-group-ids" required value={regGroupIds} onChange={(e) => setRegGroupIds(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-cred-ref">Credential ref (optional)</label>
              <input id="reg-cred-ref" value={regCredentialRef} onChange={(e) => setRegCredentialRef(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-source-resource">Source Resource ID (optional)</label>
              <input id="reg-source-resource" value={regSourceResourceId} onChange={(e) => setRegSourceResourceId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-branch-mode">Branch mode</label>
              <select
                id="reg-branch-mode"
                value={regBranchMode}
                onChange={(e) => setRegBranchMode(e.target.value as 'auto' | 'pinned')}
              >
                <option value="auto">auto</option>
                <option value="pinned">pinned</option>
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-branch">Branch (required when pinned)</label>
              <input id="reg-branch" value={regBranch} onChange={(e) => setRegBranch(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-extra-branches">Extra branches (comma-separated)</label>
              <input id="reg-extra-branches" value={regExtraBranches} onChange={(e) => setRegExtraBranches(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-release-globs">Release globs (allowlisted)</label>
              <input id="reg-release-globs" value={regReleaseGlobs} onChange={(e) => setRegReleaseGlobs(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="reg-max-branches">Max tracked branches (1..10)</label>
              <input
                id="reg-max-branches"
                type="number"
                min={1}
                max={10}
                value={regMaxBranches}
                onChange={(e) => setRegMaxBranches(Number(e.target.value))}
              />
            </div>
          </div>
          <div className="codemap-actions-row">
            <Button type="submit" variant="primary" disabled={regBusy}>
              {regBusy ? 'Registering…' : 'Submit registration'}
            </Button>
          </div>
        </form>
      )}

      {error && <div role="alert" className="knowledge-error"><p>{error}</p></div>}

      {!loading && filteredRepos.length === 0 && !error && (
        <div className="knowledge-card">
          <h2>No repositories registered</h2>
          <p>CodeMap is off by default. Register a repository with an Owner, Project, and Group(s) to enable structural indexing.</p>
        </div>
      )}

      {filteredRepos.length > 0 && (
        <ul className="codemap-repo-list">
          {filteredRepos.map((repo) => (
            <li key={repo.id} className="codemap-repo-item">
              <div className="codemap-repo-item-head">
                <strong>{repo.displayName}</strong>
                <Button variant="secondary" size="compact" onClick={() => setSelectedId(repo.id)}>
                  {selectedId === repo.id ? 'Selected' : 'Inspect'}
                </Button>
              </div>
              <div className="codemap-repo-meta">
                <span>{repo.url}</span>
                <span>State: {repo.state}</span>
                <span>Sync: {repo.sync?.state ?? 'pending'}</span>
                <span>Branch mode: {repo.branchMode ?? 'auto'}</span>
                {repo.locked && <span>Locked</span>}
                {repo.sync?.lastErrorCode && <span>Error: {repo.sync.lastErrorCode}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}

      {selectedRepo && (
        <section className="knowledge-card" aria-label="Repository detail">
          <div className="codemap-repo-item-head">
            <h2>{selectedRepo.displayName}</h2>
            <Button variant="secondary" size="compact" onClick={() => setSelectedId(null)}>Close</Button>
          </div>
          <div className="codemap-repo-meta">
            <span>URL (locked): {selectedRepo.url}</span>
            <span>Branch mode: {selectedRepo.branchMode ?? 'auto'}</span>
            <span>Credential ref: {selectedRepo.credentialRef ?? 'none'}</span>
            <span>State: {selectedRepo.state}</span>
            <span>Sync: {selectedRepo.sync?.state ?? 'pending'}</span>
            {typeof selectedRepo.sync?.prescanRedactedCount === 'number' && (
              <span>Pre-scan redacted: {selectedRepo.sync.prescanRedactedCount}</span>
            )}
            {selectedRepo.sync?.lastErrorRedacted && <span>Error detail: {selectedRepo.sync.lastErrorRedacted}</span>}
          </div>

          {selectedRepo.state === 'unregistered' && (
            <p className="codemap-notice" role="status">
              This repository is unregistered. Erase requests purge mirror and index data after the 7-day retention window.
            </p>
          )}

          {detailNotice && <p className="codemap-notice" role="status">{detailNotice}</p>}

          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="detail-extras">Extra branches</label>
              <input id="detail-extras" value={editExtras} onChange={(e) => setEditExtras(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="detail-globs">Release globs</label>
              <input id="detail-globs" value={editGlobs} onChange={(e) => setEditGlobs(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="detail-max">Max tracked branches</label>
              <input
                id="detail-max"
                type="number"
                min={1}
                max={10}
                value={editMaxBranches}
                onChange={(e) => setEditMaxBranches(Number(e.target.value))}
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="detail-stepup">Step-up token (for Rebuild / Attach / Unregister)</label>
              <input
                id="detail-stepup"
                type="password"
                value={stepUpToken}
                onChange={(e) => setStepUpToken(e.target.value)}
                placeholder="CS-1..5 step-up token"
              />
            </div>
          </div>

          <div className="codemap-actions-row">
            <Button variant="secondary" size="compact" onClick={() => void handleUpdateSettings()}>
              Save branch policy
            </Button>
            <Button variant="primary" size="compact" onClick={() => void handleRebuild()}>
              Rebuild now
            </Button>
            {selectedRepo.state !== 'unregistered' && (
              <Button variant="secondary" size="compact" onClick={() => void handleUnregister()}>
                Unregister
              </Button>
            )}
            {selectedRepo.state === 'unregistered' && (
              <Button variant="secondary" size="compact" onClick={() => void handleRequestErase()}>
                Request erase
              </Button>
            )}
          </div>

          <h3>Attachments</h3>
          <ul className="codemap-repo-list">
            {(selectedRepo.attachments ?? []).map((att) => (
              <li key={att.id} className="codemap-repo-item">
                <div className="codemap-repo-item-head">
                  <span>{att.targetType}: {att.targetId}</span>
                  <Button variant="secondary" size="compact" onClick={() => void handleDetach(att.id)}>Detach</Button>
                </div>
              </li>
            ))}
          </ul>
          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="att-type">Target type</label>
              <select
                id="att-type"
                value={attachTargetType}
                onChange={(e) => setAttachTargetType(e.target.value as 'group' | 'project')}
              >
                <option value="group">group</option>
                <option value="project">project</option>
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="att-id">Target UUID</label>
              <input id="att-id" value={attachTargetId} onChange={(e) => setAttachTargetId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="att-reason">Reason (for change request)</label>
              <input id="att-reason" value={attachReason} onChange={(e) => setAttachReason(e.target.value)} />
            </div>
          </div>
          <div className="codemap-actions-row">
            <Button variant="secondary" size="compact" onClick={() => void handleDirectAttach()}>
              Attach directly
            </Button>
            <Button variant="secondary" size="compact" onClick={() => void handleRequestAttach()}>
              Request attach
            </Button>
          </div>

          <h3>CodeMap Explorer</h3>
          <p className="codemap-locator-banner">{CODEMAP_LOCATOR_BANNER}</p>
          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="exp-branch">Branch (optional)</label>
              <input id="exp-branch" value={explorerBranch} onChange={(e) => setExplorerBranch(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="exp-query">Symbol query</label>
              <input id="exp-query" value={explorerQuery} onChange={(e) => setExplorerQuery(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="exp-node">Node ID (neighborhood)</label>
              <input id="exp-node" value={explorerNodeId} onChange={(e) => setExplorerNodeId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="exp-from">From Node ID (path)</label>
              <input id="exp-from" value={explorerFromNodeId} onChange={(e) => setExplorerFromNodeId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="exp-to">To Node ID (path)</label>
              <input id="exp-to" value={explorerToNodeId} onChange={(e) => setExplorerToNodeId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="exp-file">File path (zero_node_status)</label>
              <input id="exp-file" value={explorerFilePath} onChange={(e) => setExplorerFilePath(e.target.value)} />
            </div>
          </div>
          <div className="codemap-actions-row">
            <Button
              variant="secondary"
              size="compact"
              onClick={() => void callExplorer(`/status${explorerBranch ? `?branch=${encodeURIComponent(explorerBranch)}` : ''}`)}
            >
              Status
            </Button>
            <Button
              variant="secondary"
              size="compact"
              onClick={() =>
                void callExplorer(
                  `/search?q=${encodeURIComponent(explorerQuery)}${explorerBranch ? `&branch=${encodeURIComponent(explorerBranch)}` : ''}`,
                )
              }
            >
              Search symbols
            </Button>
            <Button
              variant="secondary"
              size="compact"
              onClick={() =>
                void callExplorer(
                  `/nodes/${encodeURIComponent(explorerNodeId)}/neighborhood?hops=1${explorerBranch ? `&branch=${encodeURIComponent(explorerBranch)}` : ''}`,
                )
              }
            >
              Neighborhood
            </Button>
            <Button
              variant="secondary"
              size="compact"
              onClick={() =>
                void callExplorer(
                  `/path?from=${encodeURIComponent(explorerFromNodeId)}&to=${encodeURIComponent(explorerToNodeId)}&maxHops=4${explorerBranch ? `&branch=${encodeURIComponent(explorerBranch)}` : ''}`,
                )
              }
            >
              Find path
            </Button>
            <Button
              variant="secondary"
              size="compact"
              onClick={() =>
                void callExplorer(
                  `/file?path=${encodeURIComponent(explorerFilePath)}${explorerBranch ? `&branch=${encodeURIComponent(explorerBranch)}` : ''}`,
                )
              }
            >
              Inspect file
            </Button>
          </div>
          {explorerNotice && <p className="codemap-notice" role="status">{explorerNotice}</p>}
          {explorerOutput && <pre className="codemap-explorer-output">{explorerOutput}</pre>}
        </section>
      )}
    </section>
  );
};
