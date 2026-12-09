import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../Button';
import { OpenInAccessMapLink } from '../accessMap/OpenInAccessMapLink';
import { StepUpDialog } from '../access/StepUpDialog';
import { authenticatedFetch } from '../../utils/auth';
import { GroupMultiPicker, ProjectMultiPicker } from '../pickers/ObjectPickers';
import { splitIdList } from '../pickers/objectPickerData';
import { PagedDisclosureList } from './PagedDisclosureList';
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
interface BrokerAudience {
  id: string; brokerServiceId: string; brokerSlug: string | null;
  introspectorServiceId: string; introspectorSlug: string | null;
  gatewayServiceId: string; gatewaySlug: string | null;
  installationId: string; relevantGroupIds: string[]; subjectSelectorMode: string;
}
interface WatchdogVenue {
  venueBindingId: string; venueKind: string; venueExternalId: string;
  clearanceEpoch: number; lastAcknowledgedEpoch: number;
  surplusMemberCount: number; mutedReason: string | null; effectiveMuted: boolean;
}
interface OutboundDeadLetter {
  id: string; channelKind: string; eventName: string; objectType: string;
  attempts: number; lastHttpStatus: number | null; lastErrorCode: string | null; deadLetteredAt: string;
}

type PendingAct =
  | { kind: 'bind_inst'; action: 'gateway.installation.bind'; targetId: string; description: string; payload: Record<string, unknown> }
  | { kind: 'revoke_inst'; action: 'gateway.installation.revoke'; targetId: string; description: string; installationId: string }
  | { kind: 'bind_venue'; action: 'gateway.venue.override'; targetId: string; description: string; payload: Record<string, unknown> }
  | { kind: 'raise_venue'; action: 'gateway.venue.override'; targetId: string; description: string; venueId: string; payload: Record<string, unknown> }
  | { kind: 'narrow_venue'; action: 'gateway.venue.bind'; targetId: string; description: string; venueId: string; payload: Record<string, unknown> }
  | { kind: 'revoke_venue'; action: 'gateway.venue.bind'; targetId: string; description: string; venueId: string }
  | { kind: 'revoke_link'; action: 'identity.platform_link.revoke'; targetId: string; description: string; linkId: string }
  | { kind: 'bind_audience'; action: 'gateway.broker_audience.bind'; targetId: string; description: string; payload: Record<string, unknown> }
  | { kind: 'revoke_audience'; action: 'gateway.broker_audience.revoke'; targetId: string; description: string; audienceId: string }
  | { kind: 'watchdog_override'; action: 'gateway.watchdog.override'; targetId: string; description: string; venueId: string; payload: Record<string, unknown> }
  | { kind: 'replay_dlq'; action: 'webhook.dead_letter.replay'; targetId: string; description: string; deadLetterId: string };

export const GatewayBorderPanel: React.FC = () => {
  const [services, setServices] = useState<GatewayServiceSummary[]>([]);
  const [installations, setInstallations] = useState<GatewayInstallation[]>([]);
  const [venues, setVenues] = useState<GatewayVenue[]>([]);
  const [links, setLinks] = useState<AdminPlatformLink[]>([]);
  const [audiences, setAudiences] = useState<BrokerAudience[]>([]);
  const [watchdogVenues, setWatchdogVenues] = useState<WatchdogVenue[]>([]);
  const [deadLetters, setDeadLetters] = useState<OutboundDeadLetter[]>([]);
  const [audBrokerId, setAudBrokerId] = useState('');
  const [audIntrospectorId, setAudIntrospectorId] = useState('');
  const [audInstId, setAudInstId] = useState('');
  const [audSelectorMode, setAudSelectorMode] = useState<'opaque_account_ref' | 'group_intersection_only'>('opaque_account_ref');
  const [audGroupsText, setAudGroupsText] = useState('');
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
      const [instRes, venRes, linkRes, audRes, wdRes, dlqRes] = await Promise.all([
        authenticatedFetch(`${API_BASE}/gateway/installations`),
        authenticatedFetch(`${API_BASE}/gateway/venues`),
        authenticatedFetch(`${API_BASE}/identity-links/platform`),
        authenticatedFetch(`${API_BASE}/gateway/audiences`),
        authenticatedFetch(`${API_BASE}/gateway/venues/watchdog`),
        authenticatedFetch(`${API_BASE}/gateway/dead-letters`),
      ]);
      if (instRes.status === 403 || venRes.status === 403) {
        setForbidden(true);
        return;
      }
      setForbidden(false);
      const instData = await instRes.json().catch(() => ({}));
      const venData = await venRes.json().catch(() => ({}));
      const linkData = linkRes.ok ? await linkRes.json().catch(() => ({})) : {};
      const audData = audRes.ok ? await audRes.json().catch(() => ({})) : {};
      const wdData = wdRes.ok ? await wdRes.json().catch(() => ({})) : {};
      const dlqData = dlqRes.ok ? await dlqRes.json().catch(() => ({})) : {};
      const svcs = Array.isArray(instData.gatewayServices) ? instData.gatewayServices as GatewayServiceSummary[] : [];
      const insts = Array.isArray(instData.installations) ? instData.installations as GatewayInstallation[] : [];
      setServices(svcs);
      setInstallations(insts);
      setVenues(Array.isArray(venData.venues) ? venData.venues as GatewayVenue[] : []);
      setLinks(Array.isArray(linkData.links) ? linkData.links as AdminPlatformLink[] : []);
      setAudiences(Array.isArray(audData.audiences) ? audData.audiences as BrokerAudience[] : []);
      setWatchdogVenues(Array.isArray(wdData.venues) ? wdData.venues as WatchdogVenue[] : []);
      setDeadLetters(Array.isArray(dlqData.deadLetters) ? dlqData.deadLetters as OutboundDeadLetter[] : []);
      if (!svcId && svcs[0]) setSvcId(svcs[0].id);
      if (!venueInstId && insts[0]) setVenueInstId(insts[0].id);
      if (!audInstId && insts[0]) setAudInstId(insts[0].id);
    } catch {
      // Leave graceful empty panel if board cannot be reached in unit fixtures
    }
  }, [svcId, venueInstId, audInstId]);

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
    } else if (pending.kind === 'bind_audience') {
      url = `${API_BASE}/gateway/audiences`;
      body = { ...pending.payload, stepUpToken };
    } else if (pending.kind === 'revoke_audience') {
      url = `${API_BASE}/gateway/audiences/${encodeURIComponent(pending.audienceId)}`;
      method = 'DELETE';
      body = { reason: 'revoked via dashboard', stepUpToken };
    } else if (pending.kind === 'watchdog_override') {
      url = `${API_BASE}/gateway/venues/${encodeURIComponent(pending.venueId)}/watchdog-override`;
      body = { ...pending.payload, stepUpToken };
    } else if (pending.kind === 'replay_dlq') {
      url = `${API_BASE}/gateway/dead-letters/${encodeURIComponent(pending.deadLetterId)}/replay`;
      body = { stepUpToken };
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
          <PagedDisclosureList
            title="Gateway Workspace Installations"
            items={installations}
            itemKey={(inst) => inst.id}
            searchPlaceholder="Filter installations by provider, workspace, or service..."
            filterText={(inst) => `${inst.platformProvider} ${inst.workspaceId} ${inst.gatewaySlug ?? inst.gatewayServiceId} ${inst.verificationMode}`}
            listClassName="gwb-list"
            testId="gwb-installations-disclosure"
            renderItem={(inst) => (
              <li className="gwb-item">
                <div className="gwb-meta">
                  <strong>{inst.platformProvider}:{inst.workspaceId}</strong>
                  <span>Service: {inst.gatewaySlug ?? inst.gatewayServiceId} ({inst.verificationMode})</span>
                </div>
                <div className="gwb-actions">
                  <OpenInAccessMapLink nodeId={`service:${inst.gatewayServiceId}`} ariaLabel={`Open in Access map: ${inst.gatewaySlug ?? inst.gatewayServiceId}`} />
                  <Button type="button" variant="danger" size="compact" onClick={() => setPending({
                    kind: 'revoke_inst', action: 'gateway.installation.revoke', targetId: inst.id,
                    description: `Revoke installation ${inst.platformProvider}:${inst.workspaceId}.`, installationId: inst.id,
                  })}>Revoke installation</Button>
                </div>
              </li>
            )}
          />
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
          <PagedDisclosureList
            title="Room Clearances"
            items={venues}
            itemKey={(v) => v.id}
            searchPlaceholder="Filter rooms by provider, workspace, kind, or scope..."
            filterText={(v) => `${v.venueKind} ${v.venueExternalId} ${v.platformProvider} ${v.workspaceId} ${v.clearanceScopes.join(' ')}`}
            listClassName="gwb-list"
            testId="gwb-venues-disclosure"
            renderItem={(v) => (
              <li className="gwb-item">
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
            )}
          />
        )}
        {editingVenue && (
          <div className="gwb-form" role="region" aria-label={`Edit clearance for ${editingVenue.venueKind}:${editingVenue.venueExternalId}`}>
            <strong>{editingVenue.mode === 'raise' ? 'Root override' : 'Protective narrow'}: {editingVenue.venueKind}:{editingVenue.venueExternalId}</strong>
            <div className="gwb-row">
              <div className="gwb-field">
                <label htmlFor="gwb-edit-projs">Project filter (leave empty for all readable on override)</label>
                <ProjectMultiPicker
                  id="gwb-edit-projs"
                  value={splitIdList(editingVenue.projectFilterText)}
                  onChange={(ids) => setEditingVenue({ ...editingVenue, projectFilterText: ids.join(', ') })}
                />
              </div>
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
            <div className="gwb-field">
              <label htmlFor="gwb-venue-projs">Project filter (optional)</label>
              <ProjectMultiPicker id="gwb-venue-projs" value={splitIdList(projectFilterText)} onChange={(ids) => setProjectFilterText(ids.join(', '))} />
            </div>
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
          <PagedDisclosureList
            title="Linked External Chat Identities"
            items={links}
            itemKey={(l) => l.id}
            searchPlaceholder="Filter chat links by handle, provider, or workspace..."
            filterText={(l) => `${l.accountHandle ?? l.accountPrincipalId} ${l.platformProvider} ${l.externalHandleHint ?? l.externalUserId} ${l.workspaceId}`}
            listClassName="gwb-list"
            testId="gwb-links-disclosure"
            renderItem={(l) => (
              <li className="gwb-item">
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
            )}
          />
        </div>
      )}

      <div className="gwb-section">
        <h3>Broker Audiences ({audiences.length})</h3>
        {audiences.length > 0 && (
          <PagedDisclosureList
            title="Broker Audiences"
            items={audiences}
            itemKey={(a) => a.id}
            searchPlaceholder="Filter broker audiences..."
            filterText={(a) => `${a.brokerSlug ?? a.brokerServiceId} ${a.gatewaySlug ?? a.gatewayServiceId} ${a.introspectorSlug ?? a.introspectorServiceId} ${a.subjectSelectorMode}`}
            listClassName="gwb-list"
            testId="gwb-audiences-disclosure"
            renderItem={(a) => (
              <li className="gwb-item">
                <div className="gwb-meta">
                  <strong>Broker: {a.brokerSlug ?? a.brokerServiceId} → {a.gatewaySlug ?? a.gatewayServiceId}</strong>
                  <span>Introspector: {a.introspectorSlug ?? a.introspectorServiceId} · Mode: {a.subjectSelectorMode}</span>
                </div>
                <div className="gwb-actions">
                  <Button type="button" variant="danger" size="compact" onClick={() => setPending({
                    kind: 'revoke_audience', action: 'gateway.broker_audience.revoke', targetId: a.id, audienceId: a.id,
                    description: `Revoke broker audience ${a.brokerSlug ?? a.brokerServiceId}.`,
                  })}>Revoke audience</Button>
                </div>
              </li>
            )}
          />
        )}
        <div className="gwb-form">
          <div className="gwb-row">
            <label className="gwb-field" htmlFor="gwb-aud-inst">
              <span>Gateway installation</span>
              <select id="gwb-aud-inst" className="gwb-input" value={audInstId} onChange={(e) => setAudInstId(e.target.value)}>
                <option value="">Select installation</option>
                {installations.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.platformProvider}:{inst.workspaceId} ({inst.gatewaySlug ?? inst.gatewayServiceId})
                  </option>
                ))}
              </select>
            </label>
            <label className="gwb-field" htmlFor="gwb-aud-broker">
              <span>Broker Service UUID</span>
              <input id="gwb-aud-broker" className="gwb-input" value={audBrokerId} onChange={(e) => setAudBrokerId(e.target.value)} placeholder="Broker UUID" />
            </label>
            <label className="gwb-field" htmlFor="gwb-aud-introspector">
              <span>Introspector Connector UUID</span>
              <input id="gwb-aud-introspector" className="gwb-input" value={audIntrospectorId} onChange={(e) => setAudIntrospectorId(e.target.value)} placeholder="Connector UUID" />
            </label>
            <label className="gwb-field" htmlFor="gwb-aud-mode">
              <span>Subject selector mode</span>
              <select id="gwb-aud-mode" className="gwb-input" value={audSelectorMode} onChange={(e) => setAudSelectorMode(e.target.value as 'opaque_account_ref' | 'group_intersection_only')}>
                <option value="opaque_account_ref">opaque_account_ref</option>
                <option value="group_intersection_only">group_intersection_only</option>
              </select>
            </label>
            <div className="gwb-field">
              <label htmlFor="gwb-aud-groups">Relevant Groups</label>
              <GroupMultiPicker id="gwb-aud-groups" value={splitIdList(audGroupsText)} onChange={(ids) => setAudGroupsText(ids.join(', '))} />
            </div>
          </div>
          <div className="gwb-actions">
            <Button type="button" variant="secondary" disabled={!audBrokerId.trim() || !audIntrospectorId.trim() || !audInstId} onClick={() => {
              const inst = installations.find((i) => i.id === audInstId);
              const groups = audGroupsText.split(',').map((s) => s.trim()).filter(Boolean);
              setPending({
                kind: 'bind_audience',
                action: 'gateway.broker_audience.bind',
                targetId: audInstId,
                description: 'Bind broker audience entitlement (root).',
                payload: {
                  brokerServiceId: audBrokerId.trim(),
                  introspectorServiceId: audIntrospectorId.trim(),
                  gatewayServiceId: inst?.gatewayServiceId ?? svcId,
                  installationId: audInstId,
                  relevantGroupIds: groups,
                  subjectSelectorMode: audSelectorMode,
                },
              });
            }}>Bind broker audience</Button>
          </div>
        </div>
      </div>

      <div className="gwb-section">
        <h3>Venue Watchdog Status ({watchdogVenues.length})</h3>
        {watchdogVenues.length > 0 && (
          <PagedDisclosureList
            title="Venue Watchdog Status"
            items={watchdogVenues}
            itemKey={(w) => w.venueBindingId}
            searchPlaceholder="Filter watchdog venues..."
            filterText={(w) => `${w.venueKind} ${w.venueExternalId} ${w.mutedReason ?? ''}`}
            listClassName="gwb-list"
            testId="gwb-watchdog-disclosure"
            renderItem={(w) => (
              <li className="gwb-item">
                <div className="gwb-meta">
                  <strong>{w.venueKind}:{w.venueExternalId} · {w.effectiveMuted ? `MUTED (${w.mutedReason ?? 'epoch_unacked'})` : 'ACTIVE'}</strong>
                  <span>Epoch {w.clearanceEpoch} / ack {w.lastAcknowledgedEpoch} · Surplus members: {w.surplusMemberCount}</span>
                </div>
                {w.effectiveMuted && (
                  <div className="gwb-actions">
                    <Button type="button" variant="secondary" size="compact" onClick={() => setPending({
                      kind: 'watchdog_override',
                      action: 'gateway.watchdog.override',
                      targetId: w.venueBindingId,
                      venueId: w.venueBindingId,
                      description: `Grant 1h root watchdog override for ${w.venueKind}:${w.venueExternalId}.`,
                      payload: {
                        overrideUntil: new Date(Date.now() + 3600_000).toISOString(),
                        reason: 'dashboard root override',
                      },
                    })}>Watchdog override</Button>
                  </div>
                )}
              </li>
            )}
          />
        )}
      </div>

      <div className="gwb-section">
        <h3>Outbound Webhook Dead-Letter Queue ({deadLetters.length})</h3>
        {deadLetters.length > 0 && (
          <PagedDisclosureList
            title="Outbound Webhook Dead-Letter Queue"
            items={deadLetters}
            itemKey={(d) => d.id}
            searchPlaceholder="Filter dead letters by channel, event, or error..."
            filterText={(d) => `${d.channelKind} ${d.eventName} ${d.lastErrorCode ?? ''} ${d.lastHttpStatus ?? ''}`}
            tone="warning"
            listClassName="gwb-list"
            testId="gwb-deadletters-disclosure"
            renderItem={(d) => (
              <li className="gwb-item">
                <div className="gwb-meta">
                  <strong>{d.channelKind} · {d.eventName}</strong>
                  <span>Attempts: {d.attempts} · Error: {d.lastErrorCode ?? d.lastHttpStatus ?? 'failed'}</span>
                </div>
                <div className="gwb-actions">
                  <Button type="button" variant="secondary" size="compact" onClick={() => setPending({
                    kind: 'replay_dlq',
                    action: 'webhook.dead_letter.replay',
                    targetId: d.id,
                    deadLetterId: d.id,
                    description: `Replay dead-letter delivery ${d.eventName}.`,
                  })}>Replay delivery</Button>
                </div>
              </li>
            )}
          />
        )}
      </div>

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
