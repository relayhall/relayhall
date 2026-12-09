import React from 'react';
import { Shield } from 'lucide-react';
import { Link, Outlet, useOutletContext } from 'react-router-dom';
import { RouteUnavailablePage } from './RouteUnavailablePage';
import { RequestStatus } from '../components/RequestStatus';
import { AdminFrame, AdminUnavailable } from '../components/admin/AdminFrame';
import { useAdminAudience } from '../hooks/useAdminAudience';
import { useRelayHallConfig } from '../contexts/RelayHallConfigContext';
import { AdminNavAudience, adminAreaVisible, visibleAdminGroups } from '../config/adminNavigation';
import { mayChangeRoles } from '../utils/administratorSession';

interface ConnectorClientPlatformSummary {
  platform: string;
  version: string;
  sourceDigest: string;
  servable: boolean;
  verificationNote: string;
}

interface ConnectorClientStatus {
  configured: boolean;
  reason: string;
  message: string;
  trustMode: string;
  instanceKeyFingerprint: string | null;
  platforms: ConnectorClientPlatformSummary[];
}

function mayReadConnectorClients(audience: AdminNavAudience): boolean {
  const scopes = Array.isArray(audience.scopes) ? audience.scopes : [];
  return scopes.includes('root') || scopes.includes('services:read');
}

import './AdministrationPages.css';

/**
 * THE ADMINISTRATION SHELL (card 5f1e5cdb, slice ADM-S1; design "One
 * Administration area" v3, ratified E988 with Q-A option C).
 *
 * The shell draws nothing of its own. It computes the audience once and hands
 * it across the outlet, and each child decides: the overview, a generated
 * page guard (`config/adminRoutes`), or the in-shell catch-all. That is what
 * makes a hidden page, an empty `/admin` and a made-up `/admin/x` render the
 * same output — none of them is ever drawn inside a frame that the others lack.
 *
 * While the audience is loading, every path under `/admin` renders the
 * unknown-path page in its loading state, which is what the app's catch-all
 * renders while the plugin registry loads (design 5.3): no page-specific
 * spinner, no heading, nothing that says which path is real.
 *
 * WHEN THE IDENTITY READ FAILS (card 94e78d19, slice ADM-S3; review R1 N1),
 * the shell says so and offers a retry, as the Settings shell does, instead of
 * the unknown-path page: a root session whose read failed would otherwise be
 * told its pages do not exist. It still fails closed: no outlet is rendered,
 * so no guard, page, menu or entry is reached, and every path under `/admin`
 * — a real page, the overview and a made-up one — renders the same failure.
 * (Ported to beta.169 for the rehearsal's F1, review l29 R1 B1, with a bounded
 * automatic re-ask in `useAdminAudience`.)
 */
export const AdminShell: React.FC = () => {
  const { audience, loading, failed, reload } = useAdminAudience();
  if (loading) return <RouteUnavailablePage pluginsLoading />;
  if (failed) return <AdminLoadFailed onRetry={reload} />;
  return <Outlet context={audience} />;
};

/** The shell's one failure state: no page, no menu, no entry, and a retry. */
export const AdminLoadFailed: React.FC<{ onRetry: () => void }> = ({ onRetry }) => (
  <div className="settings-page">
    <header className="settings-header"><Shield aria-hidden="true" /><h1>Administration</h1></header>
    <RequestStatus loading={false} label="Loading administration…" error="Administration could not be loaded. Please try again." onRetry={onRetry} />
  </div>
);

/**
 * `/admin` itself: the entries this session can see, plus links to the
 * administration that lives elsewhere (design 3.1). Below the floor, or with
 * nothing visible, it is the unknown-path page (Q-A C, design 5.3).
 */
export const AdminOverview: React.FC = () => {
  const audience = useOutletContext<AdminNavAudience | null>();
  const { config } = useRelayHallConfig();
  if (!audience || !adminAreaVisible(audience)) return <AdminUnavailable />;
  const sections = visibleAdminGroups(audience);
  // The Shared-area writers pointer (design 3.2): the same sessions the Access
  // manager pointed to the Knowledge page, with the same audit-trail link
  // (it moved here from the Access manager in slice ADM-S3).
  const sharedWriters = mayChangeRoles(audience.role, Array.isArray(audience.scopes) ? audience.scopes : null);
  const canReadClients = mayReadConnectorClients(audience);
  const [clientStatus, setClientStatus] = React.useState<ConnectorClientStatus | null>(null);

  React.useEffect(() => {
    if (!canReadClients || typeof fetch !== 'function') return;
    let cancelled = false;
    fetch('/api/connectors/client/status', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data === 'object' && 'configured' in data) {
          setClientStatus(data as ConnectorClientStatus);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [canReadClients]);

  return (
    <AdminFrame audience={audience}>
      <section className="admin-page" aria-labelledby="admin-overview-heading">
        <div className="admin-page-panel">
          <h2 id="admin-overview-heading">Overview</h2>
          <div className="admin-page-overview-grid">
            {sections.map(({ group, items }) => (
              <section className="admin-page-panel admin-page-overview-card" key={group.id} aria-labelledby={`admin-overview-${group.id}`}>
                <h3 id={`admin-overview-${group.id}`}>{group.label}</h3>
                <ul className="admin-page-overview-list">
                  {items.map(({ id, path, label, description }) => (
                    <li key={id} className="admin-page-overview-item">
                      <Link to={path}>{label}</Link>
                      <span className="admin-page-muted">{description}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            <section className="admin-page-panel admin-page-overview-card" aria-labelledby="admin-overview-elsewhere">
              <h3 id="admin-overview-elsewhere">Elsewhere</h3>
              <ul className="admin-page-overview-list">
                {config.features.auditLog && (
                  <li className="admin-page-overview-item">
                    <Link to="/audit">Audit log</Link>
                    <span className="admin-page-muted">Recorded actions and governance trail.</span>
                  </li>
                )}
                <li className="admin-page-overview-item">
                  <Link to="/stats">Stats</Link>
                  <span className="admin-page-muted">Board and workspace activity metrics.</span>
                </li>
                {sharedWriters && (
                  <li className="admin-page-overview-item">
                    <span className="admin-page-muted">Shared-area writers are on the Knowledge page:</span>
                    <span className="admin-page-overview-inline-links">
                      <Link to="/knowledge?tab=access">Knowledge, Access</Link>
                      {config.features.auditLog && (
                        <>
                          <span aria-hidden="true">&middot;</span>
                          <Link to="/audit?actionPrefix=knowledge.shared_writer">Audit trail of these changes</Link>
                        </>
                      )}
                    </span>
                  </li>
                )}
              </ul>
            </section>
            {canReadClients && clientStatus && (
              <section className="admin-page-panel admin-page-overview-card" aria-labelledby="admin-overview-connector-clients">
                <h3 id="admin-overview-connector-clients">Connector clients</h3>
                <ul className="admin-page-overview-list">
                  <li className="admin-page-overview-item">
                    <span>
                      {clientStatus.configured
                        ? `Signing key configured (${(clientStatus.instanceKeyFingerprint ?? '').slice(0, 16)})`
                        : 'No signing key is set'}
                    </span>
                    <span className="admin-page-muted">{clientStatus.message}</span>
                  </li>
                  {clientStatus.platforms.map((item) => (
                    <li key={item.platform} className="admin-page-overview-item">
                      <span>{`${item.platform} · ${item.version}`}</span>
                      <span className="admin-page-muted">
                        {`${item.sourceDigest.slice(0, 12)} · ${item.servable ? 'served' : item.verificationNote}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      </section>
    </AdminFrame>
  );
};
