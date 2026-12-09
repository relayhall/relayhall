import { useCallback, useEffect, useMemo, useState } from 'react';
import { Code2, Plus, Search, ShieldCheck, Wrench } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  TOOL_AREA_INFO,
  type AreaAudienceEntry,
  type BuiltinToolEntry,
  type ConnectorToolEntry,
  type ConnectorUnitView,
  type ToolArea,
  type ToolEffect,
} from '../types/tool';
import { fetchTools, type ToolListFilters } from '../services/tools';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { Button } from '../components/Button';
import { PageHeader } from '../components/ui/PageHeader';
import { RequestStatus } from '../components/RequestStatus';
import { Select } from '../components/ui/Select';
import { SkillToolLinksSection } from '../components/tools/SkillToolLinksSection';
import { AddToolWizardModal } from '../components/tools/AddToolWizardModal';
import { ToolAreaAudienceDialog } from '../components/tools/ToolAreaAudienceDialog';
import './ToolsPage.css';

interface UnifiedAreaItem {
  key: string;
  origin: 'builtin_operation' | 'connector_unit';
  area: ToolArea;
  title: string;
  summary: string;
  effectLabel: string;
  effectValue: ToolEffect | 'unit';
  detailSlug: string;
  permissionAllowed: boolean;
  permissionBadge: string;
  permissionNeeded: string;
  shareStatusLabel?: string;
  technicalId: string;
  builtin?: BuiltinToolEntry;
  connector?: ConnectorToolEntry;
  unit?: ConnectorUnitView;
}

export function ToolsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const isDevView = searchParams.get('dev') === '1';

  const { me, scopes } = useMyPrincipal();
  const canEditSkills = Boolean(scopes?.includes('root') || scopes?.includes('skills:write'));
  const isAdmin = Boolean(
    scopes?.includes('root')
    || scopes?.includes('tools:admin')
    || me?.role === 'root'
    || me?.role === 'admin',
  );
  const [builtins, setBuiltins] = useState<BuiltinToolEntry[]>([]);
  const [connectors, setConnectors] = useState<ConnectorToolEntry[]>([]);
  const [areas, setAreas] = useState<AreaAudienceEntry[]>([]);
  const [viewerCanAddTools, setViewerCanAddTools] = useState<boolean | undefined>(undefined);
  const canAddConnector = Boolean(viewerCanAddTools ?? isAdmin);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [searchText, setSearchText] = useState('');
  const [originFilter, setOriginFilter] = useState<'all' | 'builtin_operation' | 'connector_unit'>('all');
  const [areaFilter, setAreaFilter] = useState<ToolArea | 'all'>('all');
  const [effectFilter, setEffectFilter] = useState<'all' | ToolEffect>('all');
  const [permissionFilter, setPermissionFilter] = useState<'all' | 'allowed' | 'restricted'>('all');
  const [permissionNeededFilter, setPermissionNeededFilter] = useState<string>('all');
  const [enabledFilter, setEnabledFilter] = useState<'all' | 'true' | 'false'>('all');

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [editingArea, setEditingArea] = useState<AreaAudienceEntry | null>(null);

  const load = useCallback((signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    const filters: ToolListFilters = {};
    return fetchTools(filters, signal)
      .then((res) => {
        setBuiltins(res.builtins);
        setConnectors(res.connectors);
        setAreas(res.areas);
        setViewerCanAddTools(res.viewerCanAddTools);
      })
      .catch((e) => {
        if ((e as Error)?.name === 'AbortError') return;
        setError(e instanceof Error ? e.message : 'Could not load tools.');
      })
      .finally(() => {
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadTick]);

  const toggleDevView = () => {
    const next = new URLSearchParams(searchParams);
    if (isDevView) next.delete('dev');
    else next.set('dev', '1');
    setSearchParams(next, { replace: true });
  };

  const detailHref = (idOrSlug: string) =>
    `/tools/${encodeURIComponent(idOrSlug)}${isDevView ? '?dev=1' : ''}`;

  const areaByKey = useMemo(() => {
    const map = new Map<ToolArea, AreaAudienceEntry>();
    for (const a of areas) map.set(a.area, a);
    return map;
  }, [areas]);

  const unifiedItems = useMemo<UnifiedAreaItem[]>(() => {
    const items: UnifiedAreaItem[] = [];
    const q = searchText.trim().toLowerCase();

    for (const b of builtins) {
      if (originFilter !== 'all' && originFilter !== 'builtin_operation') continue;
      const area: ToolArea = b.area ?? 'rest';
      if (areaFilter !== 'all' && areaFilter !== area) continue;
      if (effectFilter !== 'all' && b.effect !== effectFilter) continue;
      if (enabledFilter === 'false') continue;

      const areaMeta = areaByKey.get(area);
      const allowed = b.audienceAllowed ?? areaMeta?.allowedForMe ?? true;
      if (permissionFilter === 'allowed' && !allowed) continue;
      if (permissionFilter === 'restricted' && allowed) continue;

      const permissionNeeded = b.permissionLabel ?? b.requiredScope ?? 'No extra permission';
      if (permissionNeededFilter !== 'all' && permissionNeeded !== permissionNeededFilter) continue;

      const skillNames = b.linkedSkills.map((s) => `${s.skillName} ${s.relationNote ?? ''}`).join(' ');
      const haystack = `${b.name} ${b.humanTitle ?? ''} ${b.humanSummary ?? ''} ${b.description} ${permissionNeeded} ${b.requiredScope ?? ''} ${b.plane} ${area} ${skillNames}`.toLowerCase();
      if (q && !haystack.includes(q)) continue;

      items.push({
        key: `builtin:${b.name}`,
        origin: 'builtin_operation',
        area,
        title: isDevView ? b.name : (b.humanTitle ?? b.name),
        summary: b.humanSummary ?? b.description,
        effectLabel: b.effect === 'read' ? 'Read' : b.effect === 'change' ? 'Change' : 'Session',
        effectValue: b.effect,
        detailSlug: b.name,
        permissionAllowed: allowed,
        permissionBadge: allowed ? permissionNeeded : 'Area restricted',
        permissionNeeded,
        technicalId: b.name,
        builtin: b,
      });
    }

    const connectorPermissionNeeded = 'Connector share + Services: invoke';
    for (const c of connectors) {
      if (originFilter !== 'all' && originFilter !== 'connector_unit') continue;
      if (enabledFilter === 'true' && !c.isEnabled) continue;
      if (enabledFilter === 'false' && c.isEnabled) continue;
      if (effectFilter !== 'all' && effectFilter !== 'change') continue;
      if (permissionNeededFilter !== 'all' && connectorPermissionNeeded !== permissionNeededFilter) continue;

      const sharedWithMe = c.sharedWithMe ?? (c.audienceMode === 'everyone');
      const allowed = c.isEnabled && (sharedWithMe || isAdmin);
      if (permissionFilter === 'allowed' && !allowed) continue;
      if (permissionFilter === 'restricted' && allowed) continue;

      const shareStatusLabel = c.audienceMode === 'everyone'
        ? 'Shared with everyone'
        : (sharedWithMe ? 'Shared with you' : 'Restricted');

      if (c.units.length === 0) {
        const area: ToolArea = 'rest';
        if (areaFilter !== 'all' && areaFilter !== area) continue;
        const haystack = `${c.name} ${c.slug} ${c.description} ${connectorPermissionNeeded} services:invoke ${c.legacyListedTools.map((l) => l.name).join(' ')}`.toLowerCase();
        if (q && !haystack.includes(q)) continue;

        items.push({
          key: `connector:${c.serviceId}`,
          origin: 'connector_unit',
          area,
          title: c.name,
          summary: c.description || 'Installed Connector service',
          effectLabel: 'Makes changes',
          effectValue: 'change',
          detailSlug: `connector:${c.slug}`,
          permissionAllowed: allowed,
          permissionBadge: connectorPermissionNeeded,
          permissionNeeded: connectorPermissionNeeded,
          shareStatusLabel,
          technicalId: c.slug,
          connector: c,
        });
        continue;
      }

      for (const u of c.units) {
        const area: ToolArea = u.area ?? 'rest';
        if (areaFilter !== 'all' && areaFilter !== area) continue;
        const skillNames = u.linkedSkills.map((s) => `${s.skillName} ${s.relationNote ?? ''}`).join(' ');
        const haystack = `${c.name} ${c.slug} ${c.description} ${u.unitRef} ${u.title} ${u.summary ?? ''} ${u.description ?? ''} ${u.kind} ${u.tags.join(' ')} ${connectorPermissionNeeded} services:invoke ${skillNames}`.toLowerCase();
        if (q && !haystack.includes(q)) continue;

        items.push({
          key: `unit:${c.serviceId}:${u.unitRef}`,
          origin: 'connector_unit',
          area,
          title: isDevView ? `${c.name} · ${u.unitRef}` : u.title,
          summary: u.summary ?? u.description ?? c.description,
          effectLabel: 'Makes changes',
          effectValue: 'change',
          detailSlug: `connector:${c.slug}:${u.unitRef}`,
          permissionAllowed: allowed,
          permissionBadge: connectorPermissionNeeded,
          permissionNeeded: connectorPermissionNeeded,
          shareStatusLabel,
          technicalId: `${c.slug}:${u.unitRef}`,
          connector: c,
          unit: u,
        });
      }
    }

    return items;
  }, [builtins, connectors, areaByKey, searchText, originFilter, areaFilter, effectFilter, permissionFilter, permissionNeededFilter, enabledFilter, isDevView, isAdmin]);

  const permissionNeededOptions = useMemo(() => {
    const set = new Set<string>();
    for (const b of builtins) {
      set.add(b.permissionLabel ?? b.requiredScope ?? 'No extra permission');
    }
    if (connectors.length > 0) {
      set.add('Connector share + Services: invoke');
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [builtins, connectors]);

  const itemsByArea = useMemo(() => {
    const grouped = new Map<ToolArea, UnifiedAreaItem[]>();
    for (const info of TOOL_AREA_INFO) grouped.set(info.area, []);
    for (const item of unifiedItems) {
      const arr = grouped.get(item.area) ?? grouped.get('rest')!;
      arr.push(item);
    }
    return grouped;
  }, [unifiedItems]);

  const hasActiveFilter = Boolean(
    searchText.trim()
    || originFilter !== 'all'
    || areaFilter !== 'all'
    || effectFilter !== 'all'
    || permissionFilter !== 'all'
    || permissionNeededFilter !== 'all'
    || enabledFilter !== 'all',
  );

  const visibleAreas = useMemo(() => {
    if (areaFilter !== 'all') {
      return TOOL_AREA_INFO.filter((info) => info.area === areaFilter);
    }
    if (hasActiveFilter) {
      return TOOL_AREA_INFO.filter((info) => (itemsByArea.get(info.area)?.length ?? 0) > 0);
    }
    return TOOL_AREA_INFO;
  }, [areaFilter, hasActiveFilter, itemsByArea]);

  return (
    <div className="tools-page">
      <PageHeader
        icon={<Wrench size={24} aria-hidden="true" />}
        title="Tools"
        subtitle="Explore built-in RelayHall operations and installed Connector tools across every area."
        className="tools-page-header"
        actionsClassName="tools-page-header-actions"
        secondaryActions={[
          {
            id: 'toggle-dev-view',
            label: isDevView ? 'People view' : 'Developer view',
            icon: <Code2 size={16} aria-hidden="true" />,
            active: isDevView,
            onClick: toggleDevView,
          },
        ]}
        primaryAction={canAddConnector ? (
          <Button
            variant="primary"
            size="compact"
            type="button"
            icon={<Plus size={16} />}
            onClick={() => setAddModalOpen(true)}
          >
            Add tool
          </Button>
        ) : undefined}
      />

      <div className="tools-manual-banner" role="note">
        <ShieldCheck size={20} aria-hidden="true" />
        <p>
          <strong>Listing a tool here grants nothing</strong> — a person’s Account or Agent credential still needs the matching permission, and each area or installed Connector tool can also be restricted or turned off.
        </p>
      </div>

      <section className="tools-filters-bar" aria-label="Filter tools">
        <div className="tools-search-wrap">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            role="searchbox"
            aria-label="Search tools"
            placeholder="Search tools, areas, permissions, or linked skills…"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
          />
        </div>

        <div className="tools-filter-selects">
          <Select
            aria-label="Tool origin"
            value={originFilter}
            onChange={(e) => setOriginFilter(e.target.value as 'all' | 'builtin_operation' | 'connector_unit')}
          >
            <option value="all">All origins</option>
            <option value="builtin_operation">Built-in only</option>
            <option value="connector_unit">Installed Connectors only</option>
          </Select>

          <Select
            aria-label="Tool area"
            value={areaFilter}
            onChange={(e) => setAreaFilter(e.target.value as ToolArea | 'all')}
          >
            <option value="all">All 8 areas</option>
            {TOOL_AREA_INFO.map((info) => (
              <option key={info.area} value={info.area}>{info.title}</option>
            ))}
          </Select>

          <Select
            aria-label="Operation type"
            value={effectFilter}
            onChange={(e) => setEffectFilter(e.target.value as 'all' | ToolEffect)}
          >
            <option value="all">Read &amp; Change</option>
            <option value="read">Reads data</option>
            <option value="change">Makes changes</option>
            <option value="session">Session</option>
          </Select>

          <Select
            aria-label="Permission needed"
            value={permissionNeededFilter}
            onChange={(e) => setPermissionNeededFilter(e.target.value)}
          >
            <option value="all">All permissions</option>
            {permissionNeededOptions.map((label) => (
              <option key={label} value={label}>{label}</option>
            ))}
          </Select>

          <Select
            aria-label="Permission availability"
            value={permissionFilter}
            onChange={(e) => setPermissionFilter(e.target.value as 'all' | 'allowed' | 'restricted')}
          >
            <option value="all">Any access</option>
            <option value="allowed">Allowed for me</option>
            <option value="restricted">Restricted or disabled</option>
          </Select>

          {originFilter !== 'builtin_operation' && (
            <Select
              aria-label="Dispatch switch"
              value={enabledFilter}
              onChange={(e) => setEnabledFilter(e.target.value as 'all' | 'true' | 'false')}
            >
              <option value="all">Any switch state</option>
              <option value="true">Enabled only</option>
              <option value="false">Disabled only</option>
            </Select>
          )}
        </div>
      </section>

      <RequestStatus
        loading={loading}
        label="Loading tools…"
        error={error}
        onRetry={() => setReloadTick((n) => n + 1)}
      />

      {!loading && !error && builtins.length === 0 && connectors.length === 0 && (
        <div className="tools-empty-state">
          <p>No tools are visible to your current account or credential.</p>
        </div>
      )}

      {!loading && !error && (builtins.length > 0 || connectors.length > 0) && unifiedItems.length === 0 && (
        <div className="tools-empty-state">
          <p>No tools match the active search or filters.</p>
        </div>
      )}

      {!loading && !error && unifiedItems.length > 0 && (
        <div className="tools-areas-stack">
          {visibleAreas.map((info) => {
            const areaItems = itemsByArea.get(info.area) ?? [];
            if (areaItems.length === 0 && hasActiveFilter) return null;
            const areaEntry = areaByKey.get(info.area) ?? {
              area: info.area,
              title: info.title,
              explanation: info.explanation,
              audienceMode: 'everyone' as const,
              allowedForMe: true,
              revision: '0',
              updatedByPrincipalId: null,
              updatedAt: '',
              members: [],
            };

            return (
              <section
                key={info.area}
                className="tools-area-section"
                aria-labelledby={`area-heading-${info.area}`}
              >
                <div className="tools-area-header">
                  <div className="tools-area-title-wrap">
                    <div className="tools-area-title-row">
                      <h2 id={`area-heading-${info.area}`}>{info.title}</h2>
                      <span className="tools-area-count">{areaItems.length}</span>
                      <span
                        className={
                          areaEntry.audienceMode === 'restricted'
                            ? (areaEntry.allowedForMe ? 'tools-area-aud-pill tools-area-aud-pill--restricted-ok' : 'tools-area-aud-pill tools-area-aud-pill--restricted-blocked')
                            : 'tools-area-aud-pill tools-area-aud-pill--everyone'
                        }
                      >
                        {areaEntry.audienceMode === 'everyone'
                          ? 'Everyone'
                          : areaEntry.allowedForMe
                            ? 'Restricted (you are included)'
                            : 'Restricted (not in list)'}
                      </span>
                    </div>
                    <p className="tools-area-explanation">{areaEntry.explanation}</p>
                  </div>
                  {isAdmin && (
                    <Button
                      variant="secondary"
                      size="compact"
                      type="button"
                      onClick={() => setEditingArea(areaEntry)}
                    >
                      Manage area audience
                    </Button>
                  )}
                </div>

                {areaItems.length === 0 ? (
                  <p className="tools-area-empty">No tools in this area.</p>
                ) : (
                  <div className="tools-list">
                    {areaItems.map((item) => {
                      if (item.origin === 'builtin_operation' && item.builtin) {
                        const b = item.builtin;
                        return (
                          <article key={item.key} className="tool-row-card tool-row-builtin">
                            <div className="tool-row-main">
                              <div className="tool-row-top">
                                <span className="tool-badge tool-badge-builtin">Built-in</span>
                                <span className="tool-badge tool-badge-effect">{item.effectLabel}</span>
                                <span className={item.permissionAllowed ? 'tool-badge tool-badge-ok' : 'tool-badge tool-badge-muted'}>
                                  {item.permissionBadge}
                                </span>
                              </div>
                              <h3 className="tool-row-heading">
                                <Link to={detailHref(item.detailSlug)}>{item.title}</Link>
                              </h3>
                              <p className="tool-row-summary">{item.summary}</p>
                              {isDevView && (
                                <p className="tool-row-dev-meta">
                                  <code>{b.name}</code> · plane: {b.plane} · scope: <code>{b.requiredScope ?? 'dynamic'}</code>
                                </p>
                              )}
                              {b.linkedSkills.length > 0 && (
                                <SkillToolLinksSection
                                  target={{ origin: 'builtin_operation', builtinName: b.name }}
                                  targetLabel={item.title}
                                  linkedSkills={b.linkedSkills}
                                  canEdit={canEditSkills}
                                  onChanged={() => setReloadTick((n) => n + 1)}
                                />
                              )}
                            </div>
                            <div className="tool-row-actions">
                              {canEditSkills && b.linkedSkills.length === 0 && (
                                <SkillToolLinksSection
                                  target={{ origin: 'builtin_operation', builtinName: b.name }}
                                  targetLabel={item.title}
                                  linkedSkills={b.linkedSkills}
                                  canEdit={canEditSkills}
                                  onChanged={() => setReloadTick((n) => n + 1)}
                                />
                              )}
                              <Link className="tool-inspect-link" to={detailHref(item.detailSlug)}>
                                View details
                              </Link>
                            </div>
                          </article>
                        );
                      }

                      const c = item.connector!;
                      const u = item.unit;
                      return (
                        <article key={item.key} className="tool-row-card tool-row-connector">
                          <div className="tool-row-main">
                            <div className="tool-row-top">
                              <span className="tool-badge tool-badge-installed">Installed</span>
                              <span className={c.isEnabled ? 'tool-badge tool-badge-ok' : 'tool-badge tool-badge-warn'}>
                                {c.isEnabled ? 'Enabled for unit dispatch' : 'Disabled for unit dispatch'}
                              </span>
                              <span className={item.permissionAllowed ? 'tool-badge tool-badge-ok' : 'tool-badge tool-badge-muted'}>
                                {item.shareStatusLabel}
                              </span>
                              <span className="tool-badge tool-badge-muted">{c.name}</span>
                              {u && <span className="tool-badge tool-badge-muted">{u.kind}</span>}
                              <span className="tool-badge tool-badge-effect">{item.effectLabel}</span>
                              <span className={item.permissionAllowed ? 'tool-badge tool-badge-ok' : 'tool-badge tool-badge-muted'}>
                                {item.permissionBadge}
                              </span>
                            </div>
                            <h3 className="tool-row-heading">
                              <Link to={detailHref(item.detailSlug)}>{item.title}</Link>
                            </h3>
                            <p className="tool-row-summary">{item.summary}</p>
                            {!c.isEnabled && (
                              <p className="tool-row-claim-note">
                                existing Connectors can still claim Tasks
                              </p>
                            )}
                            {c.legacyListedTools.length > 0 && !u && (
                              <p className="tool-row-claim-note">
                                {c.legacyListedTools.map((lt) => `${lt.name} (Listed, not runnable)`).join(', ')}
                              </p>
                            )}
                            {isDevView && (
                              <p className="tool-row-dev-meta">
                                slug: <code>{c.slug}</code>{u ? <> · unit: <code>{u.unitRef}</code></> : null} · permission: <code>services:invoke</code> · visibility: {c.visibilityTier}
                              </p>
                            )}
                            {u && (
                              <SkillToolLinksSection
                                target={{ origin: 'connector_unit', serviceId: c.serviceId, unitRef: u.unitRef }}
                                targetLabel={u.title}
                                linkedSkills={u.linkedSkills}
                                canEdit={canEditSkills}
                                onChanged={() => setReloadTick((n) => n + 1)}
                              />
                            )}
                          </div>
                          <div className="tool-row-actions">
                            <Link className="tool-inspect-link" to={detailHref(item.detailSlug)}>
                              View details
                            </Link>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <AddToolWizardModal
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        onCreated={(connector) => {
          setAddModalOpen(false);
          setReloadTick((n) => n + 1);
          navigate(detailHref(`connector:${connector.slug}`));
        }}
      />

      <ToolAreaAudienceDialog
        areaEntry={editingArea}
        onClose={() => setEditingArea(null)}
        onSaved={() => setReloadTick((n) => n + 1)}
      />
    </div>
  );
}
