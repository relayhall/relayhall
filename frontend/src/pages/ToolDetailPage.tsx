import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Check, Copy, RefreshCw } from 'lucide-react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  toolAreaInfoOf,
  type AreaAudienceEntry,
  type BuiltinToolEntry,
  type ConnectorToolEntry,
  type ConnectorUnitView,
  type ToolArea,
  type ToolDetailAnswer,
} from '../types/tool';
import { fetchToolAreas, fetchToolDetail, refreshConnectorUnits } from '../services/tools';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { Button } from '../components/Button';
import { RequestStatus } from '../components/RequestStatus';
import { SkillToolLinksSection } from '../components/tools/SkillToolLinksSection';
import { ToolAreaAudienceDialog } from '../components/tools/ToolAreaAudienceDialog';
import { ToolSharingPanel } from '../components/tools/ToolSharingPanel';
import { OpenInAccessMapLink, hasAccessMapReadScope } from '../components/accessMap/OpenInAccessMapLink';
import './ToolDetailPage.css';
import { ScrollTable } from '../components/ui/ScrollTable';

function CopyCodeBlock({
  label,
  code,
}: {
  label: string;
  code: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="tool-example-block">
      <div className="tool-example-header">
        <span className="tool-example-label">{label}</span>
        <Button
          variant="secondary"
          size="compact"
          type="button"
          onClick={() => { void handleCopy(); }}
          ariaLabel={`Copy ${label}`}
          icon={copied ? <Check size={16} /> : <Copy size={16} />}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre className="tool-example-pre"><code>{code}</code></pre>
      <span className="sr-only" aria-live="polite">
        {copied ? `${label} copied to clipboard` : ''}
      </span>
    </div>
  );
}

function buildFallbackCliExample(tool: BuiltinToolEntry): string {
  return tool.cliExample ?? `relayhall tools call ${tool.name} --json '{}'`;
}

function buildFallbackMcpExample(tool: BuiltinToolEntry): string {
  return tool.mcpExample ?? JSON.stringify({ name: tool.name, arguments: {} }, null, 2);
}

function buildUnitTaskCreateUrl(connector: ConnectorToolEntry, unit?: ConnectorUnitView): string {
  const params = new URLSearchParams();
  params.set('create', '1');
  params.set('serviceId', connector.serviceId);
  if (unit?.unitRef) params.set('unitRef', unit.unitRef);
  if (connector.currentDescriptorVersion != null) {
    params.set('descriptorVersion', String(connector.currentDescriptorVersion));
  }
  return `/tasks?${params.toString()}`;
}

export function ToolDetailPage() {
  const { idOrSlug } = useParams<{ idOrSlug: string }>();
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

  const [detail, setDetail] = useState<ToolDetailAnswer | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [editingArea, setEditingArea] = useState<AreaAudienceEntry | null>(null);
  const [liveShareSummary, setLiveShareSummary] = useState<{
    serviceId: string;
    audienceMode: 'restricted' | 'everyone';
    shareCount: number;
  } | null>(null);

  const load = useCallback((signal?: AbortSignal) => {
    if (!idOrSlug) return Promise.resolve();
    setLoading(true);
    setError(null);
    return fetchToolDetail(idOrSlug, signal)
      .then((ans) => {
        setDetail(ans);
      })
      .catch((e) => {
        if ((e as Error)?.name === 'AbortError') return;
        setDetail(null);
        setError(e instanceof Error ? e.message : 'Could not load tool.');
      })
      .finally(() => {
        setLoading(false);
      });
  }, [idOrSlug]);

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

  const handleRefreshUnits = async (serviceId: string) => {
    setRefreshing(true);
    setRefreshMessage(null);
    try {
      await refreshConnectorUnits(serviceId);
      setRefreshMessage('Refresh request sent to Connector.');
    } catch (e) {
      setRefreshMessage(e instanceof Error ? e.message : 'Could not request Connector refresh.');
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenAreaAudience = async (
    area: ToolArea,
    title: string,
    explanation: string,
    audienceMode: 'everyone' | 'restricted',
    allowedForMe: boolean,
  ) => {
    try {
      const all = await fetchToolAreas();
      const matched = all.find((entry) => entry.area === area);
      if (matched) {
        setEditingArea(matched);
        return;
      }
    } catch {
      // Fall back to current tool area snapshot if area list fetch fails.
    }
    setEditingArea({
      area,
      title,
      explanation,
      audienceMode,
      allowedForMe,
      revision: '0',
      updatedByPrincipalId: null,
      updatedAt: '',
      members: [],
    });
  };

  const backHref = isDevView ? '/tools?dev=1' : '/tools';

  return (
    <div className="tool-detail-page">
      <div className="tool-detail-topbar">
        <Link className="tool-detail-back" to={backHref}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Back to Tools</span>
        </Link>
        <Button
          variant="secondary"
          size="compact"
          type="button"
          ariaPressed={isDevView}
          onClick={toggleDevView}
        >
          {isDevView ? 'People view' : 'Developer view'}
        </Button>
      </div>

      <RequestStatus
        loading={loading}
        label="Loading tool details…"
        error={error}
        onRetry={() => setReloadTick((n) => n + 1)}
      />

      {!loading && !error && detail?.origin === 'builtin_operation' && (() => {
        const b = detail.tool;
        const areaInfo = toolAreaInfoOf(b.area);
        const propEntries = Object.entries(
          ((b.inputSchema?.properties ?? {}) as Record<string, { type?: string; description?: string }>),
        );
        const requiredSet = new Set<string>(
          Array.isArray(b.inputSchema?.required) ? (b.inputSchema.required as string[]) : [],
        );

        return (
          <article className="tool-detail-card">
            <header className="tool-detail-header">
              <div className="tool-detail-badges">
                <span className="tool-origin-pill tool-origin-builtin">Built-in</span>
                <span className="tool-area-pill">{areaInfo.title}</span>
                <span className="tool-effect-pill">{b.effect === 'read' ? 'Reads data' : b.effect === 'change' ? 'Makes changes' : 'Session'}</span>
                <span className={b.audienceMode === 'restricted' && b.audienceAllowed === false ? 'tool-aud-pill tool-aud-blocked' : 'tool-aud-pill tool-aud-ok'}>
                  {b.audienceMode === 'restricted'
                    ? (b.audienceAllowed === false ? 'Area restricted' : 'Restricted area (allowed)')
                    : 'Audience: Everyone'}
                </span>
              </div>
              <h1>{isDevView ? b.name : (b.humanTitle ?? b.name)}</h1>
              <p className="tool-detail-summary">{b.humanSummary ?? b.description}</p>
              {b.humanLongDescription && b.humanLongDescription !== (b.humanSummary ?? b.description) && (
                <p className="tool-detail-long-desc">{b.humanLongDescription}</p>
              )}
              <p className="tool-detail-perm">
                <strong>Permission:</strong> {b.permissionLabel ?? b.requiredScope ?? 'Dynamic authorization check'}
              </p>
            </header>

            <section className="tool-detail-section" aria-labelledby="tool-examples-heading">
              <h2 id="tool-examples-heading">How to call this tool</h2>
              <div className="tool-examples-grid">
                <CopyCodeBlock label="MCP call" code={buildFallbackMcpExample(b)} />
                <CopyCodeBlock label="CLI command" code={buildFallbackCliExample(b)} />
              </div>
            </section>

            <section className="tool-detail-section" aria-labelledby="builtin-audience-heading">
              <div className="tool-detail-audience-row">
                <div>
                  <h2 id="builtin-audience-heading">Who can use this tool</h2>
                  <p className="tool-detail-note">
                    {b.audienceMode === 'restricted'
                      ? `Restricted to named people and groups in the ${areaInfo.title} area (${b.audienceAllowed === false ? 'your account is not currently included' : 'your account is included'}).`
                      : `Everyone on this board can reach the ${areaInfo.title} area when their credential holds ${b.permissionLabel ?? b.requiredScope ?? 'the required permission'}.`}
                  </p>
                </div>
                {isAdmin && (
                  <div className="tool-detail-cta-row">
                    <Button
                      variant="secondary"
                      size="compact"
                      type="button"
                      onClick={() => {
                        void handleOpenAreaAudience(
                          areaInfo.area,
                          areaInfo.title,
                          areaInfo.explanation,
                          b.audienceMode ?? 'everyone',
                          b.audienceAllowed ?? true,
                        );
                      }}
                    >
                      Manage area audience
                    </Button>
                    <Link className="tool-inspect-link" to="/admin/tools">
                      Tools governance
                    </Link>
                  </div>
                )}
              </div>
            </section>

            <section className="tool-detail-section">
              <SkillToolLinksSection
                target={{ origin: 'builtin_operation', builtinName: b.name }}
                targetLabel={b.humanTitle ?? b.name}
                linkedSkills={b.linkedSkills}
                canEdit={canEditSkills}
                onChanged={() => setReloadTick((n) => n + 1)}
              />
            </section>

            <section className="tool-detail-section">
              <details open={isDevView}>
                <summary className="tool-tech-summary">Technical reference ({b.name})</summary>
                <dl className="tool-tech-dl">
                  <div>
                    <dt>Operation ID</dt>
                    <dd className="tool-mono">{b.name}</dd>
                  </div>
                  <div>
                    <dt>Area &amp; plane</dt>
                    <dd>{areaInfo.title} ({b.plane})</dd>
                  </div>
                  <div>
                    <dt>Required scope</dt>
                    <dd className="tool-mono">{b.requiredScope ?? 'dynamic'}</dd>
                  </div>
                </dl>
                {propEntries.length > 0 && (
                  <ScrollTable caption="Input parameters">
                    <table className="tool-inputs-table">
                      <thead>
                        <tr>
                          <th>Parameter</th>
                          <th>Type</th>
                          <th>Required</th>
                          <th>Description</th>
                        </tr>
                      </thead>
                      <tbody>
                        {propEntries.map(([paramName, schema]) => (
                          <tr key={paramName}>
                            <td className="tool-mono">{paramName}</td>
                            <td>{schema?.type ?? 'any'}</td>
                            <td>{requiredSet.has(paramName) ? 'Yes' : 'Optional'}</td>
                            <td>{schema?.description ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollTable>
                )}
              </details>
            </section>
          </article>
        );
      })()}

      {!loading && !error && detail?.origin === 'connector_unit' && (() => {
        const c = detail.connector;
        const unit = detail.unit;
        const canManageShares = Boolean(
          c.canManageShares
          ?? (
            isAdmin
            || (me?.id && c.ownerPrincipalId && me.id.toLowerCase() === c.ownerPrincipalId.toLowerCase())
            || Array.isArray(c.shares)
          ),
        );
        const primaryArea = toolAreaInfoOf(unit?.area ?? c.units[0]?.area ?? 'rest');
        const effectiveAudienceMode = (liveShareSummary?.serviceId === c.serviceId ? liveShareSummary.audienceMode : c.audienceMode) ?? 'restricted';
        const effectiveShareCount = liveShareSummary?.serviceId === c.serviceId ? liveShareSummary.shareCount : (c.shareCount ?? 0);

        return (
          <article className="tool-detail-card">
            <header className="tool-detail-header">
              <div className="tool-detail-badges">
                <span className="tool-origin-pill tool-origin-connector">Installed Connector</span>
                <span className="tool-area-pill">{primaryArea.title}</span>
                <span className={c.isEnabled ? 'tool-state-pill tool-state-on' : 'tool-state-pill tool-state-off'}>
                  {c.isEnabled ? 'Enabled for unit dispatch' : 'Disabled for unit dispatch'}
                </span>
                <span className="tool-aud-pill">
                  {effectiveAudienceMode === 'everyone'
                    ? 'Shared with everyone (with permission)'
                    : `Restricted (${effectiveShareCount} share${effectiveShareCount === 1 ? '' : 's'})`}
                </span>
              </div>

              <h1>{unit ? (isDevView ? `${c.slug}:${unit.unitRef}` : unit.title) : c.name}</h1>
              <p className="tool-detail-summary">
                {unit ? (unit.summary ?? unit.description ?? c.description) : c.description}
              </p>
              <div className="tool-detail-actions">
                <OpenInAccessMapLink nodeId={`tool:${c.serviceId}`} allowed={hasAccessMapReadScope(scopes)} ariaLabel={`Open in Access map: ${c.name}`} />
              </div>
              {!c.isEnabled && (
                <p className="tool-detail-note">
                  Unit dispatch is off right now. Existing Connectors can still claim regular Tasks assigned to them.
                </p>
              )}

              <div className="tool-detail-cta-row">
                <Link
                  className="tool-create-task-link"
                  to={buildUnitTaskCreateUrl(c, unit ?? c.units[0])}
                >
                  Create a task with this tool
                </Link>
                {canManageShares && (
                  <Button
                    variant="secondary"
                    size="compact"
                    type="button"
                    disabled={refreshing}
                    icon={<RefreshCw size={16} />}
                    onClick={() => { void handleRefreshUnits(c.serviceId); }}
                  >
                    {refreshing ? 'Requesting refresh…' : 'Refresh units'}
                  </Button>
                )}
              </div>
              {refreshMessage && <p className="tool-detail-note" role="status">{refreshMessage}</p>}
            </header>

            {unit && (
              <>
                <section className="tool-detail-section" aria-labelledby="unit-examples-heading">
                  <h2 id="unit-examples-heading">How to dispatch this unit</h2>
                  <div className="tool-examples-grid">
                    <CopyCodeBlock
                      label="CLI command"
                      code={unit.cliExample ?? `relayhall create ${JSON.stringify(`Run ${unit.title}`)} --service ${c.slug} --unit ${unit.unitRef}`}
                    />
                    <CopyCodeBlock
                      label="MCP call"
                      code={unit.mcpExample ?? JSON.stringify({
                        name: 'relayhall_task_create',
                        arguments: {
                          title: `Run ${unit.title}`,
                          executionProfile: {
                            serviceId: c.serviceId,
                            ...(c.currentDescriptorVersion != null ? { descriptorVersion: c.currentDescriptorVersion } : {}),
                            unitRef: unit.unitRef,
                            options: {},
                          },
                        },
                      }, null, 2)}
                    />
                  </div>
                </section>

                <section className="tool-detail-section">
                  <SkillToolLinksSection
                    target={{ origin: 'connector_unit', serviceId: c.serviceId, unitRef: unit.unitRef }}
                    targetLabel={unit.title}
                    linkedSkills={unit.linkedSkills}
                    canEdit={canEditSkills}
                    onChanged={() => setReloadTick((n) => n + 1)}
                  />
                </section>

                {unit.inputs.length > 0 && (
                  <section className="tool-detail-section">
                    <h2>Declared unit inputs</h2>
                    <ScrollTable caption="Declared unit inputs">
                      <table className="tool-inputs-table">
                        <thead>
                          <tr>
                            <th>Input</th>
                            <th>Type</th>
                            <th>Required</th>
                            <th>Description</th>
                          </tr>
                        </thead>
                        <tbody>
                          {unit.inputs.map((inp) => (
                            <tr key={inp.name}>
                              <td className="tool-mono">{inp.name}</td>
                              <td>{inp.type}</td>
                              <td>{inp.required ? 'Yes' : 'Optional'}</td>
                              <td>{inp.description ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollTable>
                  </section>
                )}
              </>
            )}

            {!unit && c.units.length > 0 && (
              <section className="tool-detail-section">
                <h2>Capability units ({c.units.length})</h2>
                <ul className="tool-unit-list">
                  {c.units.map((u) => (
                    <li key={u.unitRef} className="tool-unit-list-item">
                      <div>
                        <Link to={`/tools/${encodeURIComponent(`connector:${c.slug}:${u.unitRef}`)}${isDevView ? '?dev=1' : ''}`}>
                          <strong>{u.title}</strong>
                        </Link>
                        {isDevView && <span className="tool-mono"> ({u.unitRef})</span>}
                        <p>{u.summary ?? u.description ?? 'Declared Connector capability unit'}</p>
                      </div>
                      <Link className="tool-create-task-link" to={buildUnitTaskCreateUrl(c, u)}>
                        Create a task with this tool
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {c.legacyListedTools.length > 0 && (
              <section className="tool-detail-section">
                <h2>Legacy descriptor entries (listed, not runnable)</h2>
                <ul className="tool-legacy-list">
                  {c.legacyListedTools.map((lt) => (
                    <li key={lt.name}>
                      <span className="tool-mono">{lt.name}</span> — {lt.description ?? 'Listed, not runnable'}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <section className="tool-detail-section">
              <ToolSharingPanel
                serviceId={c.serviceId}
                toolName={c.name}
                canManage={canManageShares}
                onLoaded={(summary) => setLiveShareSummary({
                  serviceId: c.serviceId,
                  audienceMode: summary.audienceMode,
                  shareCount: summary.shareCount,
                })}
                onUpdated={() => setReloadTick((n) => n + 1)}
              />
            </section>

            <section className="tool-detail-section">
              <details open={isDevView}>
                <summary className="tool-tech-summary">Technical reference ({c.slug})</summary>
                <dl className="tool-tech-dl">
                  <div>
                    <dt>Service ID</dt>
                    <dd className="tool-mono">{c.serviceId}</dd>
                  </div>
                  <div>
                    <dt>Slug</dt>
                    <dd className="tool-mono">{c.slug}</dd>
                  </div>
                  <div>
                    <dt>Status &amp; visibility</dt>
                    <dd>{c.status} · {c.visibilityTier}</dd>
                  </div>
                  <div>
                    <dt>Descriptor version</dt>
                    <dd>{c.currentDescriptorVersion != null ? `v${c.currentDescriptorVersion}` : 'None'}</dd>
                  </div>
                </dl>
              </details>
            </section>
          </article>
        );
      })()}

      <ToolAreaAudienceDialog
        areaEntry={editingArea}
        onClose={() => setEditingArea(null)}
        onSaved={() => setReloadTick((n) => n + 1)}
      />
    </div>
  );
}
