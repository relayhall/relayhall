import React, { useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '../utils/auth';
import { formatDateTime } from '../utils/dateFormat';
import { Button } from '../components/Button';
import { ScrollTable } from '../components/ui/ScrollTable';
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

type ForgeAlertSourceForge = 'github' | 'gitea' | 'forgejo';
type ForgeAlertKind = 'dependabot' | 'code_scanning' | 'secret_scanning';
type ForgeAlertMinSeverity = 'critical' | 'high' | 'medium' | 'low';

interface ProjectOption {
  id: string;
  name: string;
  status?: string;
}

interface ForgeAlertSourceView {
  id: string;
  forge: ForgeAlertSourceForge;
  owner: string;
  repo: string;
  apiBaseUrl: string;
  projectId: string | null;
  accountOwnerPrincipalId: string | null;
  alertKinds: ForgeAlertKind[];
  minSeverity: ForgeAlertMinSeverity;
  pollEnabled: boolean;
  pollIntervalSeconds: number;
  hasToken: boolean;
  tokenFingerprintPrefix: string | null;
  tokenReadOnlyAttested: boolean;
  tokenScopeLabel: string | null;
  webhookEnabled: boolean;
  hasWebhookSecret: boolean;
  lastPolledAt: string | null;
  lastPollStatus: 'ok' | 'partial' | 'error' | null;
  lastPollErrorCode: string | null;
  lastWebhookAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ForgeSecurityAlertView {
  id: string;
  sourceId: string;
  forge: string;
  owner: string;
  repo: string;
  alertKind: ForgeAlertKind;
  alertId: string;
  upstreamState: string;
  severity: string;
  mappedPriority: string;
  secretType: string | null;
  title: string;
  htmlUrl: string | null;
  taskId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  lastEventSource: 'poll' | 'webhook';
}

const ALERT_KIND_OPTIONS: Array<{ value: ForgeAlertKind; label: string }> = [
  { value: 'dependabot', label: 'Dependabot' },
  { value: 'code_scanning', label: 'Code scanning (CodeQL)' },
  { value: 'secret_scanning', label: 'Secret scanning' },
];

const MIN_SEVERITY_OPTIONS: Array<{ value: ForgeAlertMinSeverity; label: string }> = [
  { value: 'critical', label: 'Critical only' },
  { value: 'high', label: 'High & critical (default)' },
  { value: 'medium', label: 'Medium & above' },
  { value: 'low', label: 'All severities (low & above)' },
];

function formatAlertKindLabel(kind: string): string {
  if (kind === 'dependabot') return 'Dependabot';
  if (kind === 'code_scanning') return 'Code scanning';
  if (kind === 'secret_scanning') return 'Secret scanning';
  return kind;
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

  // Security alert intake state
  const [alertSources, setAlertSources] = useState<ForgeAlertSourceView[]>([]);
  const [recentAlerts, setRecentAlerts] = useState<ForgeSecurityAlertView[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [alertNotice, setAlertNotice] = useState<string | null>(null);
  const [alertError, setAlertError] = useState<string | null>(null);
  const [alertBusyId, setAlertBusyId] = useState<string | null>(null);
  const [creatingSource, setCreatingSource] = useState(false);

  // Add alert source form
  const [srcForge, setSrcForge] = useState<ForgeAlertSourceForge>('github');
  const [srcOwner, setSrcOwner] = useState('');
  const [srcRepo, setSrcRepo] = useState('');
  const [srcApiBaseUrl, setSrcApiBaseUrl] = useState('https://api.github.com');
  const [srcProjectId, setSrcProjectId] = useState('');
  const [srcAlertKinds, setSrcAlertKinds] = useState<ForgeAlertKind[]>(['dependabot', 'code_scanning', 'secret_scanning']);
  const [srcMinSeverity, setSrcMinSeverity] = useState<ForgeAlertMinSeverity>('high');
  const [srcPollEnabled, setSrcPollEnabled] = useState(true);
  const [srcPollIntervalSeconds, setSrcPollIntervalSeconds] = useState('300');
  const [srcToken, setSrcToken] = useState('');
  const [srcTokenReadOnlyAttested, setSrcTokenReadOnlyAttested] = useState(false);
  const [srcTokenScopeLabel, setSrcTokenScopeLabel] = useState('');
  const [srcWebhookEnabled, setSrcWebhookEnabled] = useState(false);
  const [srcWebhookSecret, setSrcWebhookSecret] = useState('');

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

  const loadAlertIntake = useCallback(async () => {
    setAlertsLoading(true);
    setAlertError(null);
    try {
      const [sourcesRes, alertsRes, projectsRes] = await Promise.all([
        authenticatedFetch(`${API}/forge-security-alerts/sources`),
        authenticatedFetch(`${API}/forge-security-alerts/alerts?limit=25`),
        authenticatedFetch(`${API}/projects`).catch(() => null),
      ]);
      if (!sourcesRes.ok) {
        const body = await sourcesRes.json().catch(() => ({}));
        throw new Error(body?.error || body?.message || `Failed to load alert sources (${sourcesRes.status})`);
      }
      if (!alertsRes.ok) {
        const body = await alertsRes.json().catch(() => ({}));
        throw new Error(body?.error || body?.message || `Failed to load recent alerts (${alertsRes.status})`);
      }
      const sourcesData = await sourcesRes.json();
      const alertsData = await alertsRes.json();
      setAlertSources(Array.isArray(sourcesData.sources) ? sourcesData.sources : []);
      setRecentAlerts(Array.isArray(alertsData.alerts) ? alertsData.alerts : []);
      if (projectsRes && projectsRes.ok) {
        const projData = await projectsRes.json().catch(() => ({}));
        setProjects(Array.isArray(projData.projects) ? projData.projects : []);
      }
    } catch (err) {
      setAlertError(err instanceof Error ? err.message : 'Failed to load forge security alerts');
    } finally {
      setAlertsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadForge();
    void loadAlertIntake();
  }, [loadForge, loadAlertIntake]);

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

  const toggleAlertKind = (kind: ForgeAlertKind) => {
    setSrcAlertKinds((current) => (
      current.includes(kind) ? current.filter((item) => item !== kind) : [...current, kind]
    ));
  };

  const handleCreateAlertSource = async (e: React.FormEvent) => {
    e.preventDefault();
    setAlertNotice(null);
    setAlertError(null);

    if (srcAlertKinds.length === 0) {
      setAlertError('Select at least one alert feed (Dependabot, Code scanning, or Secret scanning).');
      return;
    }
    if (srcPollEnabled && (!srcToken.trim() || !srcTokenReadOnlyAttested)) {
      setAlertError('Polling requires a dedicated read-only token and explicit read-only attestation.');
      return;
    }
    if (srcWebhookEnabled && srcWebhookSecret.trim().length < 16) {
      setAlertError('Enabling inbound webhooks requires an HMAC-SHA256 secret of at least 16 characters.');
      return;
    }

    const parsedInterval = Number(srcPollIntervalSeconds);
    if (!Number.isInteger(parsedInterval) || parsedInterval < 60 || parsedInterval > 86400) {
      setAlertError('Poll interval must be an integer between 60 and 86400 seconds.');
      return;
    }

    setCreatingSource(true);
    try {
      const res = await authenticatedFetch(`${API}/forge-security-alerts/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          forge: srcForge,
          owner: srcOwner.trim(),
          repo: srcRepo.trim(),
          apiBaseUrl: srcApiBaseUrl.trim() || undefined,
          projectId: srcProjectId || null,
          alertKinds: srcAlertKinds,
          minSeverity: srcMinSeverity,
          pollEnabled: srcPollEnabled,
          pollIntervalSeconds: parsedInterval,
          token: srcToken.trim() || undefined,
          tokenReadOnlyAttested: srcTokenReadOnlyAttested,
          tokenScopeLabel: srcTokenScopeLabel.trim() || undefined,
          webhookEnabled: srcWebhookEnabled,
          webhookSecret: srcWebhookSecret.trim() || undefined,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAlertError(body?.error || body?.message || `Add alert source failed (${res.status})`);
        return;
      }

      // Clear raw credentials from form memory immediately; backend never echoes secrets back.
      setSrcOwner('');
      setSrcRepo('');
      setSrcToken('');
      setSrcTokenReadOnlyAttested(false);
      setSrcTokenScopeLabel('');
      setSrcWebhookEnabled(false);
      setSrcWebhookSecret('');
      setAlertNotice(`Added alert source ${body.source?.owner ?? ''}/${body.source?.repo ?? ''}.`);
      await loadAlertIntake();
    } catch (err) {
      setAlertError(err instanceof Error ? err.message : 'Failed to create alert source');
    } finally {
      setCreatingSource(false);
    }
  };

  const handlePollNow = async (src: ForgeAlertSourceView) => {
    setAlertBusyId(src.id);
    setAlertNotice(null);
    setAlertError(null);
    try {
      const res = await authenticatedFetch(
        `${API}/forge-security-alerts/sources/${encodeURIComponent(src.id)}/poll`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAlertError(body?.error || body?.message || `Poll failed (${res.status})`);
        return;
      }
      const result = body.result ?? {};
      const skipped = Number(result.filteredBelowThresholdCount ?? 0);
      setAlertNotice(
        `Polled ${src.owner}/${src.repo} (${result.status ?? 'ok'}): ${result.createdTasks ?? 0} created, ${result.closedTasks ?? 0} closed, ${result.deduplicatedCount ?? 0} deduplicated${skipped > 0 ? `, ${skipped} below min severity` : ''}.`,
      );
      await loadAlertIntake();
    } catch (err) {
      setAlertError(err instanceof Error ? err.message : 'Manual poll failed');
    } finally {
      setAlertBusyId(null);
    }
  };

  const handleTogglePolling = async (src: ForgeAlertSourceView) => {
    setAlertBusyId(src.id);
    setAlertNotice(null);
    setAlertError(null);
    try {
      const nextEnabled = !src.pollEnabled;
      const res = await authenticatedFetch(
        `${API}/forge-security-alerts/sources/${encodeURIComponent(src.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pollEnabled: nextEnabled }),
        },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAlertError(body?.error || body?.message || `Update failed (${res.status})`);
        return;
      }
      setAlertNotice(`${nextEnabled ? 'Resumed' : 'Paused'} polling for ${src.owner}/${src.repo}.`);
      await loadAlertIntake();
    } catch (err) {
      setAlertError(err instanceof Error ? err.message : 'Failed to toggle polling');
    } finally {
      setAlertBusyId(null);
    }
  };

  const handleUpdateMinSeverity = async (src: ForgeAlertSourceView, nextMinSeverity: ForgeAlertMinSeverity) => {
    setAlertBusyId(src.id);
    setAlertNotice(null);
    setAlertError(null);
    try {
      const res = await authenticatedFetch(
        `${API}/forge-security-alerts/sources/${encodeURIComponent(src.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ minSeverity: nextMinSeverity }),
        },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAlertError(body?.error || body?.message || `Severity update failed (${res.status})`);
        return;
      }
      setAlertNotice(`Updated minimum severity for ${src.owner}/${src.repo} to ${nextMinSeverity}.`);
      await loadAlertIntake();
    } catch (err) {
      setAlertError(err instanceof Error ? err.message : 'Failed to update minimum severity');
    } finally {
      setAlertBusyId(null);
    }
  };

  const handleDeleteSource = async (src: ForgeAlertSourceView) => {
    setAlertBusyId(src.id);
    setAlertNotice(null);
    setAlertError(null);
    try {
      const res = await authenticatedFetch(
        `${API}/forge-security-alerts/sources/${encodeURIComponent(src.id)}`,
        { method: 'DELETE' },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAlertError(body?.error || body?.message || `Delete failed (${res.status})`);
        return;
      }
      setAlertNotice(`Deleted alert source ${src.owner}/${src.repo}.`);
      await loadAlertIntake();
    } catch (err) {
      setAlertError(err instanceof Error ? err.message : 'Failed to delete alert source');
    } finally {
      setAlertBusyId(null);
    }
  };

  const projectNameForId = (projectId: string | null): string | null => {
    if (!projectId) return null;
    const hit = projects.find((proj) => proj.id.toLowerCase() === projectId.toLowerCase());
    return hit ? hit.name : projectId;
  };

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <h1>Forge hosts and credentials</h1>
      </header>
      <p className="admin-page-intro">
        Declare Git forge hosts and sealed credential references for CodeMap, and configure read-only GitHub/Forge security alert intake.
      </p>

      {error && <div role="alert" className="admin-page-error"><p>{error}</p></div>}
      {notice && <p role="status" className="admin-page-notice">{notice}</p>}

      <section className="admin-page-panel" aria-label="Security Alert Intake">
        <div className="admin-page-section-head">
          <h2>Security Alert Intake (GitHub / Forge)</h2>
          <Button variant="secondary" size="compact" onClick={() => void loadAlertIntake()} disabled={alertsLoading}>
            Refresh alerts
          </Button>
        </div>
        <p className="admin-page-intro">
          Connect repositories with a dedicated read-only token to track Dependabot, CodeQL, and Secret Scanning alerts. Alerts below the configured minimum severity are suppressed (secret scanning is always admitted), and inbound webhooks remain off unless explicitly enabled.
        </p>

        {alertError && <div role="alert" className="admin-page-error"><p>{alertError}</p></div>}
        {alertNotice && <p role="status" aria-live="polite" className="admin-page-notice">{alertNotice}</p>}

        {alertSources.length === 0 ? (
          <p className="admin-page-empty">
            {alertsLoading ? 'Loading configured alert sources…' : 'No Forge security alert sources configured yet.'}
          </p>
        ) : (
          <ul className="codemap-repo-list" aria-label="Configured alert sources">
            {alertSources.map((src) => {
              const targetProject = projectNameForId(src.projectId);
              const isBusy = alertBusyId === src.id;
              return (
                <li key={src.id} className="codemap-repo-item">
                  <div className="codemap-repo-item-head">
                    <div>
                      <strong>{src.forge}: {src.owner}/{src.repo}</strong>
                      <div className="codemap-repo-meta">
                        <span className="admin-page-badge">
                          {src.pollEnabled ? `Polling ${src.pollIntervalSeconds}s` : 'Polling paused'}
                        </span>
                        <span className="admin-page-badge">
                          Min severity: {src.minSeverity}
                        </span>
                        <span className="admin-page-badge">
                          {src.hasToken
                            ? `Token configured${src.tokenFingerprintPrefix ? ` (${src.tokenFingerprintPrefix}…)` : ''}${src.tokenReadOnlyAttested ? ' · read-only attested' : ''}`
                            : 'No token'}
                        </span>
                        <span className="admin-page-badge">
                          {src.webhookEnabled ? 'Webhook enabled' : 'Webhook off'}
                        </span>
                        {targetProject && (
                          <span className="admin-page-badge">Project: {targetProject}</span>
                        )}
                      </div>
                    </div>
                    <div className="admin-page-actions">
                      <select
                        className="admin-page-select-compact"
                        aria-label={`Minimum severity for ${src.owner}/${src.repo}`}
                        value={src.minSeverity}
                        disabled={isBusy}
                        onChange={(e) => void handleUpdateMinSeverity(src, e.target.value as ForgeAlertMinSeverity)}
                      >
                        <option value="critical">critical</option>
                        <option value="high">high</option>
                        <option value="medium">medium</option>
                        <option value="low">low</option>
                      </select>
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={isBusy || !src.hasToken || !src.tokenReadOnlyAttested}
                        onClick={() => void handlePollNow(src)}
                      >
                        Poll now
                      </Button>
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={isBusy}
                        onClick={() => void handleTogglePolling(src)}
                      >
                        {src.pollEnabled ? 'Pause polling' : 'Resume polling'}
                      </Button>
                      <Button
                        variant="danger"
                        size="compact"
                        disabled={isBusy}
                        onClick={() => void handleDeleteSource(src)}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                  <div className="codemap-repo-meta">
                    <span>Feeds: {src.alertKinds.map(formatAlertKindLabel).join(', ')}</span>
                    <span>API: {src.apiBaseUrl}</span>
                    {src.tokenScopeLabel && <span>Scope: {src.tokenScopeLabel}</span>}
                    <span>
                      Last polled: {src.lastPolledAt ? formatDateTime(src.lastPolledAt, 'Never') : 'Never'}
                      {src.lastPollStatus ? ` (${src.lastPollStatus})` : ''}
                    </span>
                    {src.lastPollErrorCode && (
                      <span className="admin-page-badge admin-page-badge--warning">
                        Last error: {src.lastPollErrorCode}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <form className="admin-page-form" onSubmit={handleCreateAlertSource} aria-label="Add security alert source">
          <h3>Add alert source</h3>
          <div className="codemap-repo-grid">
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-forge">Forge</label>
              <select
                id="alert-src-forge"
                value={srcForge}
                onChange={(e) => {
                  const next = e.target.value as ForgeAlertSourceForge;
                  setSrcForge(next);
                  if (next === 'github' && !srcApiBaseUrl) setSrcApiBaseUrl('https://api.github.com');
                }}
              >
                <option value="github">github</option>
                <option value="gitea">gitea</option>
                <option value="forgejo">forgejo</option>
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-owner">Owner / org</label>
              <input
                id="alert-src-owner"
                required
                value={srcOwner}
                onChange={(e) => setSrcOwner(e.target.value)}
                placeholder="acme"
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-repo">Repository</label>
              <input
                id="alert-src-repo"
                required
                value={srcRepo}
                onChange={(e) => setSrcRepo(e.target.value)}
                placeholder="webapp"
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-api-base">API base URL</label>
              <input
                id="alert-src-api-base"
                value={srcApiBaseUrl}
                onChange={(e) => setSrcApiBaseUrl(e.target.value)}
                placeholder="https://api.github.com"
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-project">Target project</label>
              <select
                id="alert-src-project"
                value={srcProjectId}
                onChange={(e) => setSrcProjectId(e.target.value)}
              >
                <option value="">Unassigned (manual triage)</option>
                {projects.map((proj) => (
                  <option key={proj.id} value={proj.id}>{proj.name}</option>
                ))}
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-min-severity">Minimum severity</label>
              <select
                id="alert-src-min-severity"
                value={srcMinSeverity}
                onChange={(e) => setSrcMinSeverity(e.target.value as ForgeAlertMinSeverity)}
              >
                {MIN_SEVERITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-interval">Poll interval (seconds)</label>
              <input
                id="alert-src-interval"
                type="number"
                min={60}
                max={86400}
                value={srcPollIntervalSeconds}
                onChange={(e) => setSrcPollIntervalSeconds(e.target.value)}
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-token">Dedicated read-only token</label>
              <input
                id="alert-src-token"
                type="password"
                autoComplete="new-password"
                value={srcToken}
                onChange={(e) => setSrcToken(e.target.value)}
                placeholder="Stored encrypted; never displayed after save"
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-scope-label">Token scope label (optional)</label>
              <input
                id="alert-src-scope-label"
                value={srcTokenScopeLabel}
                onChange={(e) => setSrcTokenScopeLabel(e.target.value)}
                placeholder="dependabot_alerts:read, security_events:read"
              />
            </div>
            <div className="codemap-repo-field">
              <label htmlFor="alert-src-webhook-secret">Webhook HMAC secret (optional, off by default)</label>
              <input
                id="alert-src-webhook-secret"
                type="password"
                autoComplete="new-password"
                value={srcWebhookSecret}
                onChange={(e) => setSrcWebhookSecret(e.target.value)}
                placeholder="Minimum 16 characters; masked after save"
              />
            </div>
          </div>

          <fieldset className="admin-page-fieldset">
            <legend>Alert feeds</legend>
            <div className="admin-page-checkbox-row">
              {ALERT_KIND_OPTIONS.map((opt) => (
                <label key={opt.value} className="admin-page-checkbox-label">
                  <input
                    type="checkbox"
                    checked={srcAlertKinds.includes(opt.value)}
                    onChange={() => toggleAlertKind(opt.value)}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="admin-page-checkbox-row">
            <label className="admin-page-checkbox-label">
              <input
                type="checkbox"
                checked={srcTokenReadOnlyAttested}
                onChange={(e) => setSrcTokenReadOnlyAttested(e.target.checked)}
              />
              <span>Confirm dedicated read-only token (no repo write/admin scopes)</span>
            </label>
            <label className="admin-page-checkbox-label">
              <input
                type="checkbox"
                checked={srcPollEnabled}
                onChange={(e) => setSrcPollEnabled(e.target.checked)}
              />
              <span>Enable automatic polling</span>
            </label>
            <label className="admin-page-checkbox-label">
              <input
                type="checkbox"
                checked={srcWebhookEnabled}
                onChange={(e) => setSrcWebhookEnabled(e.target.checked)}
              />
              <span>Enable inbound webhook (off by default)</span>
            </label>
          </div>

          <div className="codemap-actions-row">
            <Button type="submit" variant="primary" size="compact" disabled={creatingSource}>
              {creatingSource ? 'Adding source…' : 'Add alert source'}
            </Button>
          </div>
        </form>

        <div>
          <h3>Recent tracked alerts</h3>
          {recentAlerts.length === 0 ? (
            <p className="admin-page-empty">
              {alertsLoading ? 'Loading recent security alerts…' : 'No security alerts ingested yet.'}
            </p>
          ) : (
            <div className="admin-page-table-wrap">
              <ScrollTable caption="Recent tracked alerts">
                <table className="admin-page-table">
                <caption className="admin-page-caption">
                  Latest {recentAlerts.length} ingested alerts and linked RelayHall tasks
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Repo</th>
                    <th scope="col">Kind</th>
                    <th scope="col">Severity</th>
                    <th scope="col">State</th>
                    <th scope="col">Title</th>
                    <th scope="col">Priority</th>
                    <th scope="col">Links</th>
                  </tr>
                </thead>
                <tbody>
                  {recentAlerts.map((alert) => (
                    <tr key={alert.id}>
                      <td>{alert.owner}/{alert.repo}</td>
                      <td>{formatAlertKindLabel(alert.alertKind)}</td>
                      <td>{alert.severity}</td>
                      <td>{alert.upstreamState}</td>
                      <td>{alert.title}</td>
                      <td>{alert.mappedPriority}</td>
                      <td>
                        <div className="admin-page-actions">
                          {alert.taskId ? (
                            <a href={`/dashboard/tasks/${encodeURIComponent(alert.taskId)}`}>
                              Task
                            </a>
                          ) : (
                            <span className="admin-page-muted">No task</span>
                          )}
                          {alert.htmlUrl && (
                            <a href={alert.htmlUrl} target="_blank" rel="noopener noreferrer">
                              Upstream
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </ScrollTable>
            </div>
          )}
        </div>
      </section>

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
