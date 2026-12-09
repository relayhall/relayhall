import React, { useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '../utils/auth';
import { Button } from '../components/Button';
import './AdministrationPages.css';
import '../components/knowledge/KnowledgeRepositoriesTab.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

interface ForgeHostView {
  id: string;
  host: string;
  port?: number | null;
  schemes: string[];
  providerType?: string;
  apiBaseUrl?: string | null;
  allowPrivateAddress: boolean;
  requireCredential: boolean;
}

interface ForgeCredentialView {
  id: string;
  name: string;
  host: string;
  credentialScope?: string;
  providerType?: string;
  orgName?: string | null;
  allowedUrlPrefixes: string[];
  usableBy: string[];
}

export const AdminForgePage: React.FC = () => {
  const [hosts, setHosts] = useState<ForgeHostView[]>([]);
  const [credentials, setCredentials] = useState<ForgeCredentialView[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stepUpToken, setStepUpToken] = useState('');

  // Declare host form
  const [hostName, setHostName] = useState('');
  const [hostProvider, setHostProvider] = useState('gitea');
  const [hostApiBase, setHostApiBase] = useState('');
  const [hostSchemes, setHostSchemes] = useState('https');

  // Declare credential form
  const [credName, setCredName] = useState('');
  const [credHostId, setCredHostId] = useState('');
  const [credScope, setCredScope] = useState<'repo' | 'org'>('repo');
  const [credProvider, setCredProvider] = useState('gitea');
  const [credOrgName, setCredOrgName] = useState('');
  const [credPrefixes, setCredPrefixes] = useState('');
  const [credUsableBy, setCredUsableBy] = useState('');
  const [credCeilingGroups, setCredCeilingGroups] = useState('');

  const loadForge = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [hRes, cRes] = await Promise.all([
        authenticatedFetch(`${API}/knowledge-repositories/forge-hosts`),
        authenticatedFetch(`${API}/knowledge-repositories/forge-credentials`),
      ]);
      if (!hRes.ok || !cRes.ok) throw new Error('Failed to load forge declarations');
      const hData = await hRes.json();
      const cData = await cRes.json();
      setHosts(Array.isArray(hData.forgeHosts) ? hData.forgeHosts : []);
      setCredentials(Array.isArray(cData.forgeCredentials) ? cData.forgeCredentials : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load forge declarations');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadForge();
  }, [loadForge]);

  const handleDeclareHost = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/forge-hosts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: hostName.trim(),
        providerType: hostProvider,
        apiBaseUrl: hostApiBase.trim() || null,
        schemes: hostSchemes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        stepUpToken: stepUpToken.trim(),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setNotice(body?.message || `Declare host failed (${res.status})`);
      return;
    }
    setNotice(`Declared forge host ${body.forgeHost?.host ?? ''}.`);
    await loadForge();
  };

  const handleDeclareCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const res = await authenticatedFetch(`${API}/knowledge-repositories/forge-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: credName.trim(),
        host: credHostId.trim(),
        credentialScope: credScope,
        providerType: credProvider,
        orgName: credScope === 'org' ? credOrgName.trim() : null,
        allowedUrlPrefixes: credPrefixes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        usableBy: credUsableBy.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        audienceCeiling: {
          groups: credCeilingGroups.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
          projects: [],
        },
        stepUpToken: stepUpToken.trim(),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setNotice(body?.message || `Declare credential failed (${res.status})`);
      return;
    }
    setNotice(`Declared forge credential ${body.forgeCredential?.name ?? ''}.`);
    await loadForge();
  };

  const handleDiscover = async (credentialId: string) => {
    setNotice(null);
    const res = await authenticatedFetch(
      `${API}/knowledge-repositories/forge-credentials/${encodeURIComponent(credentialId)}/discover`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
    );
    const body = await res.json().catch(() => ({}));
    if (res.status === 503 && body?.code === 'CODEMAP_EXTENSION_NOT_ENABLED') {
      setNotice('CodeMap extension not enabled on this Service (503 CODEMAP_EXTENSION_NOT_ENABLED).');
      return;
    }
    if (!res.ok) {
      setNotice(body?.message || `Discovery failed (${res.status})`);
      return;
    }
    setNotice(`Discovered ${(body.repositories ?? []).length} repositories.`);
  };

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <h1>Forge hosts and credentials</h1>
      </header>
      <p className="admin-page-intro">
        Declare Git forge hosts and sealed credential references for CodeMap (metadata and policy only; zero secrets stored in Core).
      </p>

      {error && <div role="alert" className="admin-page-error"><p>{error}</p></div>}
      {notice && <p role="status" className="admin-page-notice">{notice}</p>}

      <section className="admin-page-panel">
        <div className="codemap-repo-field">
          <label htmlFor="forge-stepup">Step-up token</label>
          <input
            id="forge-stepup"
            type="password"
            value={stepUpToken}
            onChange={(e) => setStepUpToken(e.target.value)}
            placeholder="Administrator step-up token"
          />
        </div>
      </section>

      <section className="admin-page-panel" aria-label="Forge hosts">
        <h2>Forge hosts ({loading ? 'loading…' : hosts.length})</h2>
        {hosts.length > 0 && (
          <ul className="codemap-repo-list">
            {hosts.map((h) => (
              <li key={h.id} className="codemap-repo-item">
                <div className="codemap-repo-item-head">
                  <strong>{h.host}</strong>
                  <span className="codemap-repo-meta">
                    {h.providerType ?? 'git'} · schemes: {h.schemes.join(', ')}
                    {h.apiBaseUrl ? ` · API: ${h.apiBaseUrl}` : ''}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
        <form className="codemap-repo-section" onSubmit={handleDeclareHost}>
          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="fh-host">Host</label>
              <input id="fh-host" required value={hostName} onChange={(e) => setHostName(e.target.value)} placeholder="git.example.com" />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fh-provider">Provider type</label>
              <select id="fh-provider" value={hostProvider} onChange={(e) => setHostProvider(e.target.value)}>
                <option value="gitea">gitea</option>
                <option value="forgejo">forgejo</option>
                <option value="github">github</option>
                <option value="gitlab">gitlab</option>
                <option value="git">git</option>
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fh-api">API base URL (optional)</label>
              <input id="fh-api" value={hostApiBase} onChange={(e) => setHostApiBase(e.target.value)} placeholder="https://git.example.com/api/v1" />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fh-schemes">Schemes</label>
              <input id="fh-schemes" value={hostSchemes} onChange={(e) => setHostSchemes(e.target.value)} />
            </div>
          </div>
          <div className="codemap-actions-row">
            <Button type="submit" variant="primary" size="compact">Declare host</Button>
          </div>
        </form>
      </section>

      <section className="admin-page-panel" aria-label="Forge credentials">
        <h2>Forge credentials ({loading ? 'loading…' : credentials.length})</h2>
        {credentials.length > 0 && (
          <ul className="codemap-repo-list">
            {credentials.map((c) => (
              <li key={c.id} className="codemap-repo-item">
                <div className="codemap-repo-item-head">
                  <div>
                    <strong>{c.name}</strong>
                    <div className="codemap-repo-meta">
                      {c.credentialScope ?? 'repo'} · {c.providerType ?? 'git'} · {c.host}
                    </div>
                  </div>
                  {c.credentialScope === 'org' && (
                    <Button variant="secondary" size="compact" onClick={() => void handleDiscover(c.id)}>
                      Discover org repositories
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        <form className="codemap-repo-section" onSubmit={handleDeclareCredential}>
          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="fc-name">Credential name (forge/...)</label>
              <input id="fc-name" required value={credName} onChange={(e) => setCredName(e.target.value)} placeholder="forge/org-ro" />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-host">Host ID</label>
              <input id="fc-host" required value={credHostId} onChange={(e) => setCredHostId(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-scope">Scope</label>
              <select id="fc-scope" value={credScope} onChange={(e) => setCredScope(e.target.value as 'repo' | 'org')}>
                <option value="repo">repo</option>
                <option value="org">org</option>
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-provider">Provider type</label>
              <select id="fc-provider" value={credProvider} onChange={(e) => setCredProvider(e.target.value)}>
                <option value="gitea">gitea</option>
                <option value="forgejo">forgejo</option>
                <option value="github">github</option>
                <option value="gitlab">gitlab</option>
                <option value="git">git</option>
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-org">Org name (when scope is org)</label>
              <input id="fc-org" value={credOrgName} onChange={(e) => setCredOrgName(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-prefixes">Allowed URL prefixes</label>
              <input id="fc-prefixes" required value={credPrefixes} onChange={(e) => setCredPrefixes(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-usable">Usable by Account UUIDs</label>
              <input id="fc-usable" required value={credUsableBy} onChange={(e) => setCredUsableBy(e.target.value)} />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="fc-ceiling">Audience ceiling Group UUIDs</label>
              <input id="fc-ceiling" required value={credCeilingGroups} onChange={(e) => setCredCeilingGroups(e.target.value)} />
            </div>
          </div>
          <div className="codemap-actions-row">
            <Button type="submit" variant="primary" size="compact">Declare credential</Button>
          </div>
        </form>
      </section>
    </div>
  );
};
