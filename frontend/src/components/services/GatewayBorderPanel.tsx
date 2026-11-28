import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../Button';
import { StepUpDialog } from '../access/StepUpDialog';
import { authenticatedFetch } from '../../utils/auth';
import './GatewayBorderPanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

const VENUE_WORK_SCOPES = [
  'projects:read', 'phases:read', 'tasks:read', 'reports:read',
  'knowledge-contents:read', 'tasks:write', 'reports:write',
] as const;

interface GatewayServiceSummary { id: string; slug: string; name: string; status: string; principalId: string | null }
interface GatewayInstallation {
  id: string; gatewayServiceId: string; gatewaySlug: string | null; gatewayName: string | null;
  platformProvider: string; workspaceId: string; workspaceNameHint: string | null;
  verificationMode: string; revokedAt: string | null;
}
interface GatewayVenue {
  id: string; installationId: string; platformProvider: string; workspaceId: string;
  venueKind: string; venueExternalId: string; venueNameHint: string | null;
  clearanceScopes: string[]; projectFilterIds: string[] | null; inheritToThreads: boolean;
  clearanceEpoch: number; revokedAt: string | null;
}
interface AdminPlatformLink {
  id: string; accountPrincipalId: string; accountHandle?: string; platformProvider: string | null;
  workspaceId: string | null; externalUserId: string | null; externalHandleHint: string | null;
  revokedAt: string | null;
}

type PendingAct =
  | { kind: 'bind_inst'; action: 'gateway.installation.bind'; targetId: string; description: string; payload: Record<string, unknown> }
  | { kind: 'revoke_inst'; action: 'gateway.installation.revoke'; targetId: string; description: string; installationId: string }
  | { kind: 'bind_venue'; action: 'gateway.venue.override'; targetId: string; description: string; payload: Record<string, unknown> }
  | { kind: 'raise_venue'; action: 'gateway.venue.override'; targetId: string; description: string; venueId: string; payload: Record<string, unknown> }
  | { kind: 'narrow_venue'; action: 'gateway.venue.bind'; targetId: string; description: string; venueId: string; payload: Record<string, unknown> }
  | { kind: 'revoke_venue'; action: 'gateway.venue.bind'; targetId: string; description: string; venueId: string }
  | { kind: 'revoke_link'; action: 'identity.platform_link.revoke'; targetId: string; description: string; linkId: string };

export const GatewayBorderPanel: React.FC = () => {
  const [services, setServices] = useState<GatewayServiceSummary[]>([]);
  const [installations, setInstallations] = useState<GatewayInstallation[]>([]);
  const [venues, setVenues] = useState<GatewayVenue[]>([]);
  const [links, setLinks] = useState<AdminPlatformLink[]>([]);
  const [forbidden, setForbidden] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAct | null>(null);

  const [newSlug, setNewSlug] = useState('');
  const [newName, setNewName] = useState('');
  const [svcId, setSvcId] = useState('');
  const [provider, setProvider] = useState('discord');
  const [workspaceId, setWorkspaceId] = useState('');
  const [workspaceHint, setWorkspaceHint] = useState('');

  const [venueInstId, setVenueInstId] = useState('');
  const [venueKind, setVenueKind] = useState('channel');
  const [venueExternalId, setVenueExternalId] = useState('');
  const [venueScopes, setVenueScopes] = useState<string[]>(['tasks:read', 'reports:read']);
  const [projectFilterText, setProjectFilterText] = useState('');
  const [inheritThreads, setInheritThreads] = useState(false);
  const [editingVenue, setEditingVenue] = useState<{
    id: string;
    mode: 'raise' | 'narrow';
    venueKind: string;
    venueExternalId: string;
    scopes: string[];
    projectFilterText: string;
    inheritToThreads: boolean;
  } | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [instRes, venRes, linkRes] = await Promise.all([
        authenticatedFetch(`${API_BASE}/gateway/installations`),
        authenticatedFetch(`${API_BASE}/gateway/venues`),
        authenticatedFetch(`${API_BASE}/identity-links/platform`),
      ]);
      if (instRes.status === 403 || venRes.status === 403) {
        setForbidden(true);
        return;
      }
      setForbidden(false);
      const instData = await instRes.json().catch(() => ({}));
      const venData = await venRes.json().catch(() => ({}));
      const linkData = linkRes.ok ? await linkRes.json().catch(() => ({})) : {};
      const svcs = Array.isArray(instData.gatewayServices) ? instData.gatewayServices as GatewayServiceSummary[] : [];
      const insts = Array.isArray(instData.installations) ? instData.installations as GatewayInstallation[] : [];
      setServices(svcs);
      setInstallations(insts);
      setVenues(Array.isArray(venData.venues) ? venData.venues as GatewayVenue[] : []);
      setLinks(Array.isArray(linkData.links) ? linkData.links as AdminPlatformLink[] : []);
      if (!svcId && svcs[0]) setSvcId(svcs[0].id);
      if (!venueInstId && insts[0]) setVenueInstId(insts[0].id);
    } catch {
      // Leave graceful empty panel if board cannot be reached in unit fixtures
    }
  }, [svcId, venueInstId]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const registerGatewayService = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null); setNotice(null);
    const res = await authenticatedFetch(`${API_BASE}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: newSlug.trim(),
        name: newName.trim(),
        description: 'Messaging gateway border service',
        kind: 'gateway',
        descriptor: { options: [] },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(data.message || data.error || 'Could not register gateway service');
      return;
    }
    setNewSlug(''); setNewName('');
    setNotice(`Registered gateway service ${data.service?.slug ?? ''}`);
    await loadAll();
  };

  const toggleVenueScope = (scope: string) => {
    setVenueScopes((prev) => prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]);
  };

  const parsedProjects = (): string[] | null => {
    const ids = projectFilterText.split(',').map((s) => s.trim()).filter(Boolean);
    return ids.length > 0 ? ids : null;
  };

  const executePending = async (stepUpToken: string) => {
    if (!pending) return;
    setError(null); setNotice(null);
    let url = '';
    let method = 'POST';
    let body: Record<string, unknown> = { stepUpToken };

    if (pending.kind === 'bind_inst') {
      url = `${API_BASE}/gateway/installations`;
      body = { ...pending.payload, stepUpToken };
    } else if (pending.kind === 'revoke_inst') {
      url = `${API_BASE}/gateway/installations/${encodeURIComponent(pending.installationId)}`;
      method = 'DELETE';
      body = { reason: 'revoked via dashboard', stepUpToken };
    } else if (pending.kind === 'bind_venue') {
      url = `${API_BASE}/gateway/venues`;
      body = { ...pending.payload, stepUpToken };
    } else if (pending.kind === 'raise_venue') {
      url = `${API_BASE}/gateway/venues/${encodeURIComponent(pending.venueId)}/clearance`;
      body = { ...pending.payload, stepUpToken };
    } else if (pending.kind === 'narrow_venue') {
      url = `${API_BASE}/gateway/venues/${encodeURIComponent(pending.venueId)}/narrow`;
      body = { ...pending.payload, stepUpToken };
    } else if (pending.kind === 'revoke_venue') {
      url = `${API_BASE}/gateway/venues/${encodeURIComponent(pending.venueId)}`;
      method = 'DELETE';
      body = { reason: 'revoked via dashboard', stepUpToken };
    } else if (pending.kind === 'revoke_link') {
      url = `${API_BASE}/identity-links/platform/${encodeURIComponent(pending.linkId)}`;
      method = 'DELETE';
      body = { reason: 'revoked via dashboard', stepUpToken };
    }

    const res = await authenticatedFetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    setPending(null);
    if (!res.ok) {
      setError(data.message || data.error || 'Gateway action failed');
      return;
    }
    setEditingVenue(null);
    setNotice('Gateway border configuration updated.');
    await loadAll();
  };

  if (forbidden) return null;

  return (
    <section className="gwb-panel" aria-labelledby="gwb-heading">
      <div className="gwb-header">
        <h2 id="gwb-heading">Messaging Gateway Installations &amp; Room Clearances</h2>
        <p className="gwb-subtitle">
          Bind published gateway services to chat workspaces (root-only) and manage multi-party room disclosure ceilings.
        </p>
      </div>

      {notice && <p className="gwb-notice" role="status">{notice}</p>}
      {error && <p className="gwb-error" role="alert">{error}</p>}

      <div className="gwb-section">
        <h3>Register Gateway Service</h3>
        <form className="gwb-form" onSubmit={(e) => { void registerGatewayService(e); }}>
          <div className="gwb-row">
            <label className="gwb-field" htmlFor="gwb-svc-slug">
              <span>Service slug</span>
              <input id="gwb-svc-slug" className="gwb-input" value={newSlug} onChange={(e) => setNewSlug(e.target.value)} placeholder="discord-gateway" required />
            </label>
            <label className="gwb-field" htmlFor="gwb-svc-name">
              <span>Display name</span>
              <input id="gwb-svc-name" className="gwb-input" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Discord Gateway" required />
            </label>
          </div>
          <div className="gwb-actions"><Button type="submit" variant="secondary">Register gateway service</Button></div>
        </form>
      </div>

      <div className="gwb-section">
        <h3>Gateway Workspace Installations ({installations.length})</h3>
        {installations.length > 0 && (
          <ul className="gwb-list">
            {installations.map((inst) => (
              <li key={inst.id} className="gwb-item">
                <div className="gwb-meta">
                  <strong>{inst.platformProvider}:{inst.workspaceId}</strong>
                  <span>Service: {inst.gatewaySlug ?? inst.gatewayServiceId} ({inst.verificationMode})</span>
                </div>
                <div className="gwb-actions">
                  <Button type="button" variant="danger" size="compact" onClick={() => setPending({
                    kind: 'revoke_inst', action: 'gateway.installation.revoke', targetId: inst.id,
                    description: `Revoke installation ${inst.platformProvider}:${inst.workspaceId}.`, installationId: inst.id,
                  })}>Revoke installation</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="gwb-form">
          <div className="gwb-row">
            <label className="gwb-field" htmlFor="gwb-inst-svc">
              <span>Gateway service</span>
              <select id="gwb-inst-svc" className="gwb-input" value={svcId} onChange={(e) => setSvcId(e.target.value)}>
                <option value="">Select gateway service</option>
                {services.map((s) => <option key={s.id} value={s.id}>{s.slug} ({s.status})</option>)}
              </select>
            </label>
            <label className="gwb-field" htmlFor="gwb-inst-prov">
              <span>Platform provider</span>
              <input id="gwb-inst-prov" className="gwb-input" value={provider} onChange={(e) => setProvider(e.target.value)} />
            </label>
            <label className="gwb-field" htmlFor="gwb-inst-ws">
              <span>Workspace ID</span>
              <input id="gwb-inst-ws" className="gwb-input" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} placeholder="guild-123" />
            </label>
            <label className="gwb-field" htmlFor="gwb-inst-hint">
              <span>Workspace label</span>
              <input id="gwb-inst-hint" className="gwb-input" value={workspaceHint} onChange={(e) => setWorkspaceHint(e.target.value)} placeholder="Team Guild" />
            </label>
          </div>
          <div className="gwb-actions">
            <Button type="button" variant="primary" disabled={!svcId || !workspaceId.trim()} onClick={() => setPending({
              kind: 'bind_inst', action: 'gateway.installation.bind', targetId: svcId,
              description: `Bind ${provider}:${workspaceId.trim()} to gateway service.`,
              payload: { gatewayServiceId: svcId, platformProvider: provider.trim(), workspaceId: workspaceId.trim(), workspaceNameHint: workspaceHint.trim() || undefined },
            })}>Bind installation (root)</Button>
          </div>
        </div>
      </div>

      <div className="gwb-section">
        <h3>Room Clearances ({venues.length})</h3>
        {venues.length > 0 && (
          <ul className="gwb-list">
            {venues.map((v) => (
              <li key={v.id} className="gwb-item">
                <div className="gwb-meta">
                  <strong>{v.venueKind}:{v.venueExternalId} ({v.platformProvider}:{v.workspaceId})</strong>
                  <span>Scopes: {v.clearanceScopes.join(', ') || 'none'} · Epoch {v.clearanceEpoch}</span>
                  <span>Projects: {v.projectFilterIds ? v.projectFilterIds.join(', ') : 'all readable'} · Threads: {v.inheritToThreads ? 'inherited' : 'isolated'}</span>
                </div>
                <div className="gwb-actions">
                  <Button type="button" variant="secondary" size="compact" onClick={() => setEditingVenue({
                    id: v.id,
                    mode: 'raise',
                    venueKind: v.venueKind,
                    venueExternalId: v.venueExternalId,
                    scopes: [...v.clearanceScopes],
                    projectFilterText: (v.projectFilterIds ?? []).join(', '),
                    inheritToThreads: v.inheritToThreads,
                  })}>Root override</Button>
                  <Button type="button" variant="secondary" size="compact" onClick={() => setEditingVenue({
                    id: v.id,
                    mode: 'narrow',
                    venueKind: v.venueKind,
                    venueExternalId: v.venueExternalId,
                    scopes: [...v.clearanceScopes],
                    projectFilterText: (v.projectFilterIds ?? []).join(', '),
                    inheritToThreads: v.inheritToThreads,
                  })}>Narrow</Button>
                  <Button type="button" variant="danger" size="compact" onClick={() => setPending({
                    kind: 'revoke_venue', action: 'gateway.venue.bind', targetId: v.id, venueId: v.id,
                    description: `Revoke room clearance for ${v.venueKind}:${v.venueExternalId}.`,
                  })}>Revoke venue</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {editingVenue && (
          <div className="gwb-form" role="region" aria-label={`Edit clearance for ${editingVenue.venueKind}:${editingVenue.venueExternalId}`}>
            <strong>{editingVenue.mode === 'raise' ? 'Root override' : 'Protective narrow'}: {editingVenue.venueKind}:{editingVenue.venueExternalId}</strong>
            <div className="gwb-row">
              <label className="gwb-field" htmlFor="gwb-edit-projs">
                <span>Project filter UUIDs (leave empty for all readable on override)</span>
                <input
                  id="gwb-edit-projs"
                  className="gwb-input"
                  value={editingVenue.projectFilterText}
                  onChange={(e) => setEditingVenue({ ...editingVenue, projectFilterText: e.target.value })}
                />
              </label>
            </div>
            <div className="gwb-scopes">
              {VENUE_WORK_SCOPES.map((s) => (
                <label key={s} className="gwb-scope-label">
                  <input
                    type="checkbox"
                    checked={editingVenue.scopes.includes(s)}
                    onChange={() => setEditingVenue({
                      ...editingVenue,
                      scopes: editingVenue.scopes.includes(s)
                        ? editingVenue.scopes.filter((x) => x !== s)
                        : [...editingVenue.scopes, s],
                    })}
                  />
                  <span>{s}</span>
                </label>
              ))}
              <label className="gwb-scope-label">
                <input
                  type="checkbox"
                  checked={editingVenue.inheritToThreads}
                  onChange={(e) => setEditingVenue({ ...editingVenue, inheritToThreads: e.target.checked })}
                />
                <span>inheritToThreads</span>
              </label>
            </div>
            <div className="gwb-actions">
              <Button type="button" variant="primary" size="compact" onClick={() => {
                const editProjs = editingVenue.projectFilterText.split(',').map((s) => s.trim()).filter(Boolean);
                const payload: Record<string, unknown> = {
                  clearanceScopes: editingVenue.scopes,
                  inheritToThreads: editingVenue.inheritToThreads,
                };
                if (editingVenue.mode === 'raise') {
                  payload.projectFilterIds = editProjs.length > 0 ? editProjs : null;
                  setPending({
                    kind: 'raise_venue', action: 'gateway.venue.override', targetId: editingVenue.id, venueId: editingVenue.id,
                    description: `Apply root clearance override to ${editingVenue.venueKind}:${editingVenue.venueExternalId}.`,
                    payload,
                  });
                } else {
                  if (editProjs.length > 0) payload.projectFilterIds = editProjs;
                  setPending({
                    kind: 'narrow_venue', action: 'gateway.venue.bind', targetId: editingVenue.id, venueId: editingVenue.id,
                    description: `Protectively narrow ${editingVenue.venueKind}:${editingVenue.venueExternalId}.`,
                    payload,
                  });
                }
              }}>{editingVenue.mode === 'raise' ? 'Apply root override' : 'Apply narrow'}</Button>
              <Button type="button" variant="secondary" size="compact" onClick={() => setEditingVenue(null)}>Cancel edit</Button>
            </div>
          </div>
        )}
        <div className="gwb-form">
          <div className="gwb-row">
            <label className="gwb-field" htmlFor="gwb-venue-inst">
              <span>Installation</span>
              <select id="gwb-venue-inst" className="gwb-input" value={venueInstId} onChange={(e) => setVenueInstId(e.target.value)}>
                <option value="">Select installation</option>
                {installations.map((i) => <option key={i.id} value={i.id}>{i.platformProvider}:{i.workspaceId}</option>)}
              </select>
            </label>
            <label className="gwb-field" htmlFor="gwb-venue-kind">
              <span>Venue kind</span>
              <select id="gwb-venue-kind" className="gwb-input" value={venueKind} onChange={(e) => setVenueKind(e.target.value)}>
                <option value="channel">channel</option>
                <option value="thread">thread</option>
                <option value="group_dm">group_dm</option>
                <option value="room">room</option>
                <option value="dm">dm</option>
              </select>
            </label>
            <label className="gwb-field" htmlFor="gwb-venue-ext">
              <span>Venue external ID</span>
              <input id="gwb-venue-ext" className="gwb-input" value={venueExternalId} onChange={(e) => setVenueExternalId(e.target.value)} placeholder="C123456" />
            </label>
            <label className="gwb-field" htmlFor="gwb-venue-projs">
              <span>Project filter UUIDs (comma-separated)</span>
              <input id="gwb-venue-projs" className="gwb-input" value={projectFilterText} onChange={(e) => setProjectFilterText(e.target.value)} placeholder="optional project UUIDs" />
            </label>
          </div>
          <div className="gwb-scopes">
            {VENUE_WORK_SCOPES.map((s) => (
              <label key={s} className="gwb-scope-label">
                <input type="checkbox" checked={venueScopes.includes(s)} onChange={() => toggleVenueScope(s)} />
                <span>{s}</span>
              </label>
            ))}
            <label className="gwb-scope-label">
              <input type="checkbox" checked={inheritThreads} onChange={(e) => setInheritThreads(e.target.checked)} />
              <span>inheritToThreads</span>
            </label>
          </div>
          <div className="gwb-actions">
            <Button type="button" variant="primary" disabled={!venueInstId || !venueExternalId.trim()} onClick={() => setPending({
              kind: 'bind_venue', action: 'gateway.venue.override', targetId: venueInstId,
              description: `Bind room clearance for ${venueKind}:${venueExternalId.trim()}.`,
              payload: { installationId: venueInstId, venueKind, venueExternalId: venueExternalId.trim(), clearanceScopes: venueScopes, projectFilterIds: parsedProjects(), inheritToThreads: inheritThreads },
            })}>Bind room clearance (root)</Button>
          </div>
        </div>
      </div>

      {links.length > 0 && (
        <div className="gwb-section">
          <h3>Linked External Chat Identities ({links.length})</h3>
          <ul className="gwb-list">
            {links.map((l) => (
              <li key={l.id} className="gwb-item">
                <div className="gwb-meta">
                  <strong>{l.accountHandle ?? l.accountPrincipalId} · {l.platformProvider}:{l.externalHandleHint ?? l.externalUserId}</strong>
                  <span>Workspace: {l.workspaceId}</span>
                </div>
                <div className="gwb-actions">
                  <Button type="button" variant="danger" size="compact" onClick={() => setPending({
                    kind: 'revoke_link', action: 'identity.platform_link.revoke', targetId: l.id, linkId: l.id,
                    description: `Revoke chat link ${l.platformProvider}:${l.externalHandleHint ?? l.externalUserId}.`,
                  })}>Revoke link</Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {pending && (
        <StepUpDialog
          action={pending.action}
          targetId={pending.targetId}
          description={pending.description}
          onToken={(token) => { void executePending(token); }}
          onCancel={() => setPending(null)}
        />
      )}
    </section>
  );
};
