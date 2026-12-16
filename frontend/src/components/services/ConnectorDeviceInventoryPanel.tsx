import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import type { VerifiedDeviceBindingSummary } from '../../types/connections';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

interface DeviceInventoryApiResponse {
  success: boolean;
  items: VerifiedDeviceBindingSummary[];
  unboundRegistrations: VerifiedDeviceBindingSummary[];
  summary: {
    total: number;
    published: number;
    draft: number;
    confirmed: number;
    unbound: number;
    readyToLaunch: number;
    reportingFresh: number;
    offline: number;
    conflicting: number;
    stale: number;
    lostOrRevoked: number;
  };
}

/**
 * Administration -> Services registry inventory of published AND draft
 * connector registrations with verified device bindings, per-account and
 * per-organization grouping, and explicit separation of reporting freshness
 * from readiness to launch (Task e40a192e).
 */
export const ConnectorDeviceInventoryPanel: React.FC = () => {
  const [data, setData] = useState<DeviceInventoryApiResponse | null>(null);
  const [orgFilter, setOrgFilter] = useState<string>('all');

  const load = useCallback(async () => {
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/device-inventory?scope=registry&includeDraft=true`);
      if (!res.ok) return;
      const json = (await res.json()) as DeviceInventoryApiResponse;
      if (json && Array.isArray(json.items)) setData(json);
    } catch {
      // Unstubbed/disabled fixtures keep the panel silent.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const organizations = useMemo(() => {
    if (!data) return [];
    return Array.from(new Set(data.items.map((item) => item.organizationKey))).sort();
  }, [data]);

  const visibleItems = useMemo(() => {
    if (!data) return [];
    if (orgFilter === 'all') return data.items;
    return data.items.filter((item) => item.organizationKey === orgFilter);
  }, [data, orgFilter]);

  if (!data || data.items.length === 0) return null;

  return (
    <section
      className="pdd-services-panel"
      aria-label="Connector device inventory"
      data-testid="services-connector-device-inventory"
    >
      <div className="admin-page-section-head">
        <div>
          <h2 className="pdd-title">Connector Device Inventory (Published &amp; Draft)</h2>
          <p className="pdd-subtitle">
            Verified device ownership by account and organization. Reporting freshness is tracked separately from launch readiness.
          </p>
        </div>
        {organizations.length > 1 && (
          <label>
            <span className="sr-only">Filter inventory by organization</span>
            <select
              className="form-input"
              aria-label="Organization filter"
              value={orgFilter}
              onChange={(e) => setOrgFilter(e.target.value)}
            >
              <option value="all">All organizations ({data.items.length})</option>
              {organizations.map((org) => (
                <option key={org} value={org}>{org}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      {data.unboundRegistrations.length > 0 && (
        <p className="conn-warn" role="status" data-testid="registry-unbound-warning">
          {data.unboundRegistrations.length} live {data.unboundRegistrations.length === 1 ? 'registration has' : 'registrations have'} no confirmed device binding and require owner reconciliation on Connections.
        </p>
      )}

      <p className="pdd-subtitle" data-testid="registry-device-summary">
        Published: {data.summary.published} · Draft: {data.summary.draft} · Confirmed devices: {data.summary.confirmed} · Reporting fresh: {data.summary.reportingFresh} · Ready to launch: {data.summary.readyToLaunch}
      </p>

      <ul className="pdd-services-list">
        {visibleItems.map((item) => (
          <li key={item.connectorPrincipalId} className="pdd-services-item" data-testid={`registry-device-row-${item.connectorPrincipalId}`}>
            <div className="pdd-services-meta">
              <strong>
                {item.providerName} ({item.slug}) · {item.serviceStatus} · Org: {item.organizationKey}
              </strong>
              <span>
                Device: {item.visibleDeviceLabel ?? 'Unbound / Unknown'} · Binding: {item.bindingState} · Availability: {item.availability}
              </span>
              <span>
                Reporting: {item.reportingFreshness} · Launch readiness: {item.launchReadiness}
                {item.launchBlockers.length > 0 ? ` (${item.launchBlockers.join(', ')})` : ''}
                {item.clientVersion ? ` · Client v${item.clientVersion}` : ''}
                {item.enabledCapabilities.length > 0 ? ` · Capabilities: ${item.enabledCapabilities.join(', ')}` : ''}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
};
