import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Shield, Users } from 'lucide-react';
import {
  type AreaAudienceEntry,
  type ConnectorToolEntry,
  type ToolRegistrySettingsRecord,
} from '../types/tool';
import {
  fetchToolAreas,
  fetchTools,
  toggleConnectorTools,
  updateConnectorToolOwner,
  updateManagerGroup,
} from '../services/tools';
import { authenticatedFetch } from '../utils/auth';
import { Button } from '../components/Button';
import { RequestStatus } from '../components/RequestStatus';
import { Select } from '../components/ui/Select';
import { IdentityPicker } from '../components/principals/IdentityPicker';
import { StepUpDialog } from '../components/access/StepUpDialog';
import { AddToolWizardModal } from '../components/tools/AddToolWizardModal';
import { ToolAreaAudienceDialog } from '../components/tools/ToolAreaAudienceDialog';
import { ToolSharingPanel } from '../components/tools/ToolSharingPanel';
import './AdminToolsPage.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

interface GroupOption {
  id: string;
  name: string;
  identityProviderId: string | null;
  externalGroupRef: string | null;
}

interface PrincipalOption {
  id: string;
  handle: string;
  displayName: string | null;
  kind: string;
  status: string;
  parentPrincipalId: string | null;
}

type PendingStepUp =
  | { kind: 'manager_group'; managerGroupPrincipalId: string | null }
  | { kind: 'toggle'; serviceId: string; name: string; enabled: boolean }
  | { kind: 'owner'; serviceId: string; name: string; ownerId: string | null };

export function AdminToolsPage() {
  const [settings, setSettings] = useState<ToolRegistrySettingsRecord | null>(null);
  const [selectedManagerGroup, setSelectedManagerGroup] = useState('');
  const [connectors, setConnectors] = useState<ConnectorToolEntry[]>([]);
  const [areas, setAreas] = useState<AreaAudienceEntry[]>([]);
  const [groups, setGroups] = useState<GroupOption[]>([]);
  const [principals, setPrincipals] = useState<PrincipalOption[]>([]);
  /** The Connector owner choices: the listed principals, then the Groups. */
  const ownerCandidates = useMemo((): PrincipalOption[] => [
    ...principals,
    ...groups.map((g) => ({ id: g.id, handle: g.name, displayName: null, kind: 'group', status: 'active', parentPrincipalId: null })),
  ], [principals, groups]);
  const [ownerDrafts, setOwnerDrafts] = useState<Record<string, string>>({});
  const [openSharesId, setOpenSharesId] = useState<string | null>(null);
  const [editingArea, setEditingArea] = useState<AreaAudienceEntry | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingStepUp, setPendingStepUp] = useState<PendingStepUp | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const [toolsRes, groupsRes, principalsRes, areasRes] = await Promise.all([
        fetchTools({ origin: 'connector_unit' }, signal),
        authenticatedFetch(`${API_BASE_URL}/groups`, { signal }),
        authenticatedFetch(`${API_BASE_URL}/principals?limit=200`, { signal }),
        fetchToolAreas(signal).catch(() => [] as AreaAudienceEntry[]),
      ]);

      const settingsRes = await authenticatedFetch(`${API_BASE_URL}/tools/settings/manager-group`, { signal });
      const settingsJson = await settingsRes.json().catch(() => ({}));
      if (settingsRes.ok && settingsJson.settings) {
        const s = settingsJson.settings as ToolRegistrySettingsRecord;
        setSettings(s);
        setSelectedManagerGroup(s.managerGroupPrincipalId ?? '');
      }

      const groupsJson = groupsRes.ok ? await groupsRes.json().catch(() => ({})) : {};
      const allGroups = Array.isArray(groupsJson.groups) ? (groupsJson.groups as GroupOption[]) : [];
      setGroups(allGroups.filter((g) => g.identityProviderId == null && g.externalGroupRef == null));

      const principalsJson = principalsRes.ok ? await principalsRes.json().catch(() => ({})) : {};
      const allPrincipals = Array.isArray(principalsJson.principals)
        ? (principalsJson.principals as PrincipalOption[])
        : [];
      setPrincipals(
        allPrincipals.filter(
          (p) => p.kind === 'human' && p.status === 'active' && !p.parentPrincipalId,
        ),
      );

      setConnectors(toolsRes.connectors);
      setAreas(areasRes.length > 0 ? areasRes : toolsRes.areas);
      const nextOwners: Record<string, string> = {};
      for (const c of toolsRes.connectors) {
        nextOwners[c.serviceId] = c.ownerPrincipalId ?? '';
      }
      setOwnerDrafts(nextOwners);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      setError(e instanceof Error ? e.message : 'Could not load Tools admin settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadTick]);

  const ownerLabelFor = useMemo(() => {
    const byId = new Map<string, string>();
    for (const p of principals) {
      byId.set(p.id.toLowerCase(), p.displayName ? `${p.displayName} (${p.handle})` : p.handle);
    }
    for (const g of groups) {
      byId.set(g.id.toLowerCase(), `Group: ${g.name}`);
    }
    return (id: string | null) => (id ? (byId.get(id.toLowerCase()) ?? id) : 'Unassigned');
  }, [principals, groups]);

  const executeStepUp = async (stepUpToken: string) => {
    const req = pendingStepUp;
    setPendingStepUp(null);
    if (!req) return;
    setNotice(null);
    setError(null);
    try {
      if (req.kind === 'manager_group') {
        setBusyKey('manager_group');
        const updated = await updateManagerGroup(req.managerGroupPrincipalId, stepUpToken);
        setSettings(updated);
        setSelectedManagerGroup(updated.managerGroupPrincipalId ?? '');
        setNotice('Tool Managers Group updated.');
      } else if (req.kind === 'toggle') {
        setBusyKey(`toggle:${req.serviceId}`);
        await toggleConnectorTools(req.serviceId, req.enabled, stepUpToken);
        setConnectors((prev) =>
          prev.map((c) => (c.serviceId === req.serviceId ? { ...c, isEnabled: req.enabled } : c)),
        );
        setNotice(`${req.name} ${req.enabled ? 'enabled' : 'disabled'} for unit dispatch.`);
      } else if (req.kind === 'owner') {
        setBusyKey(`owner:${req.serviceId}`);
        await updateConnectorToolOwner(req.serviceId, req.ownerId, stepUpToken);
        setConnectors((prev) =>
          prev.map((c) => (c.serviceId === req.serviceId ? { ...c, ownerPrincipalId: req.ownerId } : c)),
        );
        setNotice('Connector owner updated.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="admin-tools-page">
      <header className="admin-tools-header">
        <div>
          <h1>Tools</h1>
          <p className="admin-tools-subtitle">
            Govern Tool Managers Group membership, built-in area audiences, and installed Connector unit switches, owners, and share lists.
          </p>
        </div>
        <Button
          variant="primary"
          size="compact"
          type="button"
          icon={<Plus size={16} />}
          onClick={() => setAddModalOpen(true)}
        >
          Add tool
        </Button>
      </header>

      {notice && <div className="admin-tools-notice" role="status">{notice}</div>}
      {error && <div className="admin-tools-error" role="alert">{error}</div>}
      <RequestStatus loading={loading} label="Loading Tools settings…" />

      {!loading && (
        <>
          <section className="admin-tools-card" aria-labelledby="admin-tm-heading">
            <h2 id="admin-tm-heading"><Users size={20} aria-hidden="true" /> Tool Managers Group</h2>
            <p className="admin-tools-help">
              Only active local RelayHall groups may act as the Tool Managers Group (SSO/directory groups are excluded).
              Members can register new Connectors and manage Connector tool shares, while regular Task claims stay unaffected.
            </p>
            <div className="admin-tools-row">
              <Select
                id="tool-managers-group-select"
                aria-label="Tool Managers Group"
                value={selectedManagerGroup}
                onChange={(e) => setSelectedManagerGroup(e.target.value)}
              >
                <option value="">None (administrators only)</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </Select>
              <Button
                variant="primary"
                size="compact"
                type="button"
                disabled={busyKey === 'manager_group'}
                onClick={() => setPendingStepUp({
                  kind: 'manager_group',
                  managerGroupPrincipalId: selectedManagerGroup || null,
                })}
              >
                Save manager group
              </Button>
            </div>
            {settings?.managerGroupName && (
              <p className="admin-tools-meta">Current: <strong>{settings.managerGroupName}</strong></p>
            )}
          </section>

          <section className="admin-tools-card" aria-labelledby="admin-areas-heading">
            <h2 id="admin-areas-heading"><Shield size={20} aria-hidden="true" /> Built-in tool area audiences</h2>
            <p className="admin-tools-help">
              Restricting an area denies matching REST, MCP, and CLI calls for people outside the include-only list (without locking out /tools).
            </p>
            <div className="admin-tools-areas-grid">
              {areas.map((a) => (
                <div key={a.area} className="admin-tools-area-card">
                  <div>
                    <strong>{a.title}</strong>
                    <span className={a.audienceMode === 'restricted' ? 'admin-tools-pill admin-tools-pill--warn' : 'admin-tools-pill admin-tools-pill--ok'}>
                      {a.audienceMode === 'restricted' ? `Restricted (${a.members.length})` : 'Everyone'}
                    </span>
                    <p>{a.explanation}</p>
                  </div>
                  <Button variant="secondary" size="compact" type="button" onClick={() => setEditingArea(a)}>
                    Manage audience
                  </Button>
                </div>
              ))}
            </div>
          </section>

          <section className="admin-tools-card" aria-labelledby="admin-connectors-heading">
            <h2 id="admin-connectors-heading">Installed Connector tools ({connectors.length})</h2>
            {connectors.length === 0 ? (
              <p className="admin-tools-help">No Connector tools registered yet.</p>
            ) : (
              <div className="admin-tools-connectors-list">
                {connectors.map((c) => {
                  const shareOpen = openSharesId === c.serviceId;
                  return (
                    <article key={c.serviceId} className="admin-tools-connector-card">
                      <div className="admin-tools-connector-top">
                        <div>
                          <h3>{c.name}</h3>
                          <p className="admin-tools-meta">
                            <code>{c.slug}</code> · {c.units.length} unit{c.units.length === 1 ? '' : 's'}
                          </p>
                        </div>
                        <div className="admin-tools-badges">
                          <span className={c.isEnabled ? 'admin-tools-pill admin-tools-pill--ok' : 'admin-tools-pill admin-tools-pill--warn'}>
                            {c.isEnabled ? 'Enabled for unit dispatch' : 'Disabled for unit dispatch'}
                          </span>
                          <span className="admin-tools-pill">
                            {c.audienceMode === 'everyone'
                              ? 'Everyone'
                              : `Restricted (${c.shareCount ?? 0} share${(c.shareCount ?? 0) === 1 ? '' : 's'})`}
                          </span>
                        </div>
                      </div>

                      <div className="admin-tools-controls">
                        <Button
                          variant={c.isEnabled ? 'danger' : 'primary'}
                          size="compact"
                          type="button"
                          disabled={busyKey === `toggle:${c.serviceId}`}
                          onClick={() => setPendingStepUp({
                            kind: 'toggle',
                            serviceId: c.serviceId,
                            name: c.name,
                            enabled: !c.isEnabled,
                          })}
                        >
                          {c.isEnabled ? 'Disable unit dispatch' : 'Enable unit dispatch'}
                        </Button>

                        <Button
                          variant="secondary"
                          size="compact"
                          type="button"
                          ariaExpanded={shareOpen}
                          onClick={() => setOpenSharesId(shareOpen ? null : c.serviceId)}
                        >
                          {shareOpen ? 'Hide sharing' : 'Manage shares'}
                        </Button>
                      </div>

                      <div className="admin-tools-owner-row">
                        <IdentityPicker
                          aria-label={`Owner for ${c.name} (current: ${ownerLabelFor(c.ownerPrincipalId)})`}
                          value={ownerDrafts[c.serviceId] ?? ''}
                          onChange={(next) => setOwnerDrafts((prev) => ({ ...prev, [c.serviceId]: next }))}
                          leadingOptions={[{ value: '', label: 'Unassigned' }]}
                          candidates={ownerCandidates}
                          labelFor={(p) => (p.kind === 'group' ? `Group: ${p.handle}` : p.displayName ? `${p.displayName} (${p.handle})` : p.handle)}
                        />
                        <Button
                          variant="secondary"
                          size="compact"
                          type="button"
                          disabled={busyKey === `owner:${c.serviceId}`}
                          onClick={() => setPendingStepUp({
                            kind: 'owner',
                            serviceId: c.serviceId,
                            name: c.name,
                            ownerId: ownerDrafts[c.serviceId] || null,
                          })}
                        >
                          Update owner
                        </Button>
                      </div>

                      {shareOpen && (
                        <ToolSharingPanel
                          serviceId={c.serviceId}
                          toolName={c.name}
                          canManage
                          onUpdated={() => setReloadTick((n) => n + 1)}
                        />
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {pendingStepUp && (
        <StepUpDialog
          action={
            pendingStepUp.kind === 'manager_group'
              ? 'tool.manager_group.set'
              : pendingStepUp.kind === 'toggle'
                ? (pendingStepUp.enabled ? 'tool.connector.enable' : 'tool.connector.disable')
                : 'tool.connector.owner'
          }
          targetId={
            pendingStepUp.kind === 'manager_group'
              ? 'tool-registry-settings'
              : pendingStepUp.serviceId
          }
          description={
            pendingStepUp.kind === 'manager_group'
              ? 'Update Tool Managers Group'
              : pendingStepUp.kind === 'toggle'
                ? `${pendingStepUp.enabled ? 'Enable' : 'Disable'} unit dispatch for "${pendingStepUp.name}"`
                : `Update owner for "${pendingStepUp.name}"`
          }
          onToken={(token) => { void executeStepUp(token); }}
          onCancel={() => setPendingStepUp(null)}
        />
      )}

      <AddToolWizardModal
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        onCreated={() => {
          setAddModalOpen(false);
          setReloadTick((n) => n + 1);
          setNotice('Connector tool registered (arrived disabled and restricted to nobody).');
        }}
      />

      <ToolAreaAudienceDialog
        areaEntry={editingArea}
        onClose={() => setEditingArea(null)}
        onSaved={() => {
          setNotice('Tool area audience updated.');
          setReloadTick((n) => n + 1);
        }}
      />
    </div>
  );
}
