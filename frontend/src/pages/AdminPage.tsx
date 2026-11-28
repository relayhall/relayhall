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

  return (
    <AdminFrame audience={audience}>
      <section aria-labelledby="admin-overview-heading">
        <h2 id="admin-overview-heading">Overview</h2>
        {sections.map(({ group, items }) => (
          <div key={group.id}>
            <h3>{group.label}</h3>
            <ul>
              {items.map(({ id, path, label, description }) => (
                <li key={id}>
                  <Link to={path}>{label}</Link> &mdash; {description}
                </li>
              ))}
            </ul>
          </div>
        ))}
        <h3>Elsewhere</h3>
        <ul>
          {config.features.auditLog && <li><Link to="/audit">Audit log</Link></li>}
          <li><Link to="/stats">Stats</Link></li>
          {sharedWriters && (
            <li>
              Shared-area writers are on the Knowledge page: <Link to="/knowledge?tab=access">Knowledge, Access</Link>
              {config.features.auditLog && <> &middot; <Link to="/audit?actionPrefix=knowledge.shared_writer">Audit trail of these changes</Link></>}
            </li>
          )}
        </ul>
      </section>
    </AdminFrame>
  );
};
