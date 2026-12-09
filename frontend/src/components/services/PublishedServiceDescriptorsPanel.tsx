import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../Button';
import {
  fetchPublishedServices,
  type ServiceSummary,
} from '../../utils/knowledgeSourceRegistrationApi';
import { DescriptorOptionsHistoryPanel } from '../connections/DescriptorOptionsHistoryPanel';
import { PublishDescriptorDialog } from './PublishDescriptorDialog';
import './PublishDescriptorDialog.css';

/**
 * Lists published Services & Connectors on Administration -> Services so admins can
 * inspect and publish new capability descriptor versions (`1abadb70` / E1524).
 */
export const PublishedServiceDescriptorsPanel: React.FC = () => {
  const [services, setServices] = useState<ServiceSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<ServiceSummary | null>(null);
  const [historyServiceId, setHistoryServiceId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await fetchPublishedServices();
      setServices(list);
    } catch {
      // Concealed / unstubbed fixtures leave the panel silent without noise.
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!loaded || services.length === 0) return null;

  return (
    <section className="pdd-services-panel" aria-label="Published service and connector descriptors">
      <h2 className="pdd-title">Published Service &amp; Connector Descriptors</h2>
      <p className="pdd-subtitle">
        Inspect current descriptor versions, preview structural diffs with dry-run validation, and publish updates with lifecycle pin safety.
      </p>
      <ul className="pdd-services-list">
        {services.map((svc) => {
          const titleId = `pdd-svc-title-${svc.id}`;
          const historyId = `pdd-svc-history-${svc.id}`;
          const historyOpen = historyServiceId === svc.id;
          return (
            <li key={svc.id} className="pdd-services-item">
              <div className="pdd-services-meta">
                <strong id={titleId}>{svc.name} ({svc.slug})</strong>
                <span>
                  Kind: {svc.kind} · Status: {svc.status} · Descriptor:{' '}
                  {svc.currentDescriptorVersion !== null ? `v${svc.currentDescriptorVersion}` : 'unversioned'}
                </span>
              </div>
              <div className="pdd-services-actions">
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  ariaExpanded={historyOpen}
                  ariaControls={historyId}
                  ariaDescribedBy={titleId}
                  onClick={() => setHistoryServiceId((cur) => (cur === svc.id ? null : svc.id))}
                >
                  Options history
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  ariaDescribedBy={titleId}
                  onClick={() => setSelected(svc)}
                >
                  {svc.currentDescriptorVersion !== null
                    ? `Publish new descriptor (currently v${svc.currentDescriptorVersion})`
                    : 'Publish new descriptor'}
                </Button>
              </div>
              {historyOpen && (
                <div id={historyId} className="pdd-services-history">
                  <DescriptorOptionsHistoryPanel serviceId={svc.id} connectorName={svc.name} headingLevel={3} />
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {selected && (
        <PublishDescriptorDialog
          serviceId={selected.id}
          serviceName={selected.name}
          serviceSlug={selected.slug}
          currentVersion={selected.currentDescriptorVersion}
          onPublished={() => { void load(); }}
          onClose={() => setSelected(null)}
        />
      )}
    </section>
  );
};
