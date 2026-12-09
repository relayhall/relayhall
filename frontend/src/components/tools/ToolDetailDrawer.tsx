import React, { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { ToolDetailAnswer } from '../../types/tool';
import { fetchToolDetail } from '../../services/tools';
import { RequestStatus } from '../RequestStatus';
import { IconButton } from '../ui/IconButton';
import { SkillToolLinksSection } from './SkillToolLinksSection';
import './ToolDetailDrawer.css';
import { ScrollTable } from '../ui/ScrollTable';

interface ToolDetailDrawerProps {
  idOrSlug: string | null;
  canEditSkills: boolean;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}

export const ToolDetailDrawer: React.FC<ToolDetailDrawerProps> = ({
  idOrSlug,
  canEditSkills,
  onClose,
  onChanged,
}) => {
  const [detail, setDetail] = useState<ToolDetailAnswer | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const load = useCallback((signal?: AbortSignal) => {
    if (!idOrSlug) return Promise.resolve();
    setLoading(true);
    setError(null);
    return fetchToolDetail(idOrSlug, signal)
      .then((res) => {
        setDetail(res);
      })
      .catch((e) => {
        if ((e as Error)?.name === 'AbortError') return;
        setDetail(null);
        setError(e instanceof Error ? e.message : 'Could not load tool details.');
      })
      .finally(() => {
        setLoading(false);
      });
  }, [idOrSlug]);

  useEffect(() => {
    if (!idOrSlug) {
      setDetail(null);
      setError(null);
      return;
    }
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [idOrSlug, reloadTick, load]);

  useEffect(() => {
    if (!idOrSlug) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [idOrSlug, onClose]);

  if (!idOrSlug) return null;

  const handleChanged = async () => {
    setReloadTick((n) => n + 1);
    await onChanged();
  };

  const title = detail?.origin === 'builtin_operation'
    ? detail.tool.name
    : detail?.origin === 'connector_unit'
      ? (detail.unit ? detail.unit.title : detail.connector.name)
      : 'Tool details';

  return (
    <div
      className="tool-drawer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="tool-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tool-drawer-title"
      >
        <div className="tool-drawer-header">
          <h2 id="tool-drawer-title">{title}</h2>
          <IconButton
            icon={<X size={20} />}
            ariaLabel="Close tool details"
            onClick={onClose}
          />
        </div>

        <div className="tool-drawer-body">
          <RequestStatus
            loading={loading}
            label="Loading tool details…"
            error={error}
            onRetry={() => setReloadTick((n) => n + 1)}
          />

          {!loading && !error && detail?.origin === 'builtin_operation' && (
            <div className="tool-drawer-section">
              <div className="tool-drawer-badges">
                <span className="tool-drawer-badge">Built-in operation</span>
                <span className="tool-drawer-badge">{detail.tool.plane}</span>
                <span className="tool-drawer-badge">{detail.tool.effect}</span>
              </div>
              <p className="tool-drawer-text">{detail.tool.description}</p>
              <dl className="tool-drawer-meta">
                <div>
                  <dt>Required permission</dt>
                  <dd>{detail.tool.requiredScope ?? 'Depends on the request'}</dd>
                </div>
                <div>
                  <dt>Status</dt>
                  <dd>Always available (governed by credential scopes)</dd>
                </div>
              </dl>

              <SkillToolLinksSection
                target={{ origin: 'builtin_operation', builtinName: detail.tool.name }}
                targetLabel={detail.tool.name}
                linkedSkills={detail.tool.linkedSkills}
                canEdit={canEditSkills}
                onChanged={handleChanged}
              />

              <section aria-labelledby="tool-drawer-schema-heading">
                <h3 id="tool-drawer-schema-heading" className="tool-drawer-subheading">Input schema</h3>
                <pre className="tool-drawer-pre">{JSON.stringify(detail.tool.inputSchema, null, 2)}</pre>
              </section>
            </div>
          )}

          {!loading && !error && detail?.origin === 'connector_unit' && (
            <div className="tool-drawer-section">
              <div className="tool-drawer-badges">
                <span className="tool-drawer-badge">Connector: {detail.connector.slug}</span>
                <span
                  className={detail.connector.isEnabled
                    ? 'tool-drawer-badge tool-drawer-badge--enabled'
                    : 'tool-drawer-badge tool-drawer-badge--disabled'}
                >
                  {detail.connector.isEnabled ? 'Enabled for unit dispatch' : 'Disabled for unit dispatch'}
                </span>
                <span className="tool-drawer-badge">{detail.connector.visibilityTier}</span>
              </div>

              {!detail.connector.isEnabled && (
                <p className="tool-drawer-note">
                  Unit dispatch is disabled for this Connector. Existing Connectors can still claim Tasks.
                </p>
              )}

              {detail.unit ? (
                <>
                  <dl className="tool-drawer-meta">
                    <div>
                      <dt>Unit ref</dt>
                      <dd className="tool-drawer-mono">{detail.unit.unitRef}</dd>
                    </div>
                    <div>
                      <dt>Kind</dt>
                      <dd>{detail.unit.kind}</dd>
                    </div>
                    <div>
                      <dt>Origin</dt>
                      <dd>{detail.unit.schemaOrigin}</dd>
                    </div>
                    <div>
                      <dt>Version</dt>
                      <dd>{detail.unit.version ?? 'Unspecified'}</dd>
                    </div>
                    <div>
                      <dt>Roles</dt>
                      <dd>{detail.unit.roles.join(', ')}</dd>
                    </div>
                    {detail.unit.tags.length > 0 && (
                      <div>
                        <dt>Tags</dt>
                        <dd>{detail.unit.tags.join(', ')}</dd>
                      </div>
                    )}
                  </dl>

                  {detail.unit.description && (
                    <p className="tool-drawer-text">{detail.unit.description}</p>
                  )}

                  <section aria-labelledby="tool-drawer-inputs-heading">
                    <h3 id="tool-drawer-inputs-heading" className="tool-drawer-subheading">
                      Inputs ({detail.unit.inputs.length})
                    </h3>
                    {detail.unit.inputs.length === 0 ? (
                      <p className="tool-drawer-note">No declared input parameters.</p>
                    ) : (
                      <ScrollTable caption="Input parameters">
                        <table className="tool-drawer-table">
                          <thead>
                            <tr>
                              <th scope="col">Name</th>
                              <th scope="col">Type</th>
                              <th scope="col">Required</th>
                              <th scope="col">Description</th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.unit.inputs.map((inp) => (
                              <tr key={inp.name}>
                                <td className="tool-drawer-mono">{inp.name}</td>
                                <td>{inp.type}</td>
                                <td>{inp.required ? 'Yes' : 'No'}</td>
                                <td>{inp.description ?? '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </ScrollTable>
                    )}
                  </section>

                  <SkillToolLinksSection
                    target={{
                      origin: 'connector_unit',
                      serviceId: detail.connector.serviceId,
                      unitRef: detail.unit.unitRef,
                    }}
                    targetLabel={detail.unit.title}
                    linkedSkills={detail.unit.linkedSkills}
                    canEdit={canEditSkills}
                    onChanged={handleChanged}
                  />
                </>
              ) : (
                <>
                  {detail.connector.description && (
                    <p className="tool-drawer-text">{detail.connector.description}</p>
                  )}
                  <section aria-labelledby="tool-drawer-units-heading">
                    <h3 id="tool-drawer-units-heading" className="tool-drawer-subheading">
                      Runnable units ({detail.connector.units.length})
                    </h3>
                    {detail.connector.units.length === 0 ? (
                      <p className="tool-drawer-note">No runnable units published.</p>
                    ) : (
                      <ul className="tool-drawer-unit-list">
                        {detail.connector.units.map((u) => (
                          <li key={u.unitRef} className="tool-drawer-unit-item">
                            <strong>{u.title}</strong>{' '}
                            <span className="tool-drawer-mono">({u.unitRef})</span> · {u.kind}
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                  {detail.connector.legacyListedTools.length > 0 && (
                    <section aria-labelledby="tool-drawer-legacy-heading">
                      <h3 id="tool-drawer-legacy-heading" className="tool-drawer-subheading">
                        Legacy descriptor tools (Listed, not runnable)
                      </h3>
                      <ul className="tool-drawer-unit-list">
                        {detail.connector.legacyListedTools.map((lt) => (
                          <li key={lt.name} className="tool-drawer-unit-item">
                            <span>{lt.name}</span> — Listed, not runnable
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
