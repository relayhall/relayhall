import React from 'react';
import { Shield } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { usePlugins } from '../../contexts/PluginContext';
import { RouteUnavailablePage } from '../../pages/RouteUnavailablePage';
import { activeNavEntry } from '../../utils/navActive';
import { ADMIN_SHELL_PATH, AdminNavAudience, adminAreaVisible, visibleAdminGroups } from '../../config/adminNavigation';
import '../../pages/SettingsPage.css';

/**
 * WHAT A CONCEALED ADMINISTRATION PATH RENDERS (card 5f1e5cdb, slice ADM-S1;
 * design section 5.3): the unknown-path page itself, with the same
 * `pluginsLoading` argument the app's catch-all passes. A hidden admin page,
 * `/admin` with nothing visible and a made-up `/admin/x` are therefore the same
 * output as a path that never existed. The Settings refusal sentence is
 * deliberately NOT used here: it says that a page exists.
 */
export const AdminUnavailable: React.FC = () => {
  const { loading } = usePlugins();
  return <RouteUnavailablePage pluginsLoading={loading} />;
};

/**
 * THE ADMINISTRATION FRAME around a page or the overview.
 *
 * Q-A OPTION C (design 5.1 rule 3): the header and the section menu are drawn
 * only for a session at the administrator floor. A session below it that can
 * use a page reaches it by direct link and sees the page alone — exactly as
 * Groups and Directory rendered for it at their old `/groups` and `/directory`.
 *
 * The layout reuses the Settings shell's classes: one look for both shells,
 * and no second stylesheet to keep in step.
 */
export const AdminFrame: React.FC<{ audience: AdminNavAudience; children?: React.ReactNode }> = ({ audience, children }) => {
  const { pathname } = useLocation();
  if (!adminAreaVisible(audience)) return <>{children}</>;
  const sections = visibleAdminGroups(audience);
  const overview = { id: 'overview', path: ADMIN_SHELL_PATH };
  const activeId = activeNavEntry(pathname, [overview, ...sections.flatMap(({ items }) => items)])?.id ?? null;
  const linkClass = (id: string) => (id === activeId ? 'settings-nav-link settings-nav-link--active' : 'settings-nav-link');

  return (
    <div className="settings-page">
      <header className="settings-header">
        <Shield aria-hidden="true" />
        <div>
          <h1>Administration</h1>
          <p>The administration this identity is authorised for.</p>
        </div>
      </header>

      <div className="settings-body">
        <nav className="settings-nav" aria-label="Administration sections">
          <div className="settings-nav-group">
            <ul className="settings-nav-list">
              <li>
                <Link to={ADMIN_SHELL_PATH} className={linkClass(overview.id)} aria-current={overview.id === activeId ? 'page' : undefined}>
                  <span className="settings-nav-text">
                    <span className="settings-nav-label">Overview</span>
                  </span>
                </Link>
              </li>
            </ul>
          </div>
          {sections.map(({ group, items }) => (
            <div className="settings-nav-group" key={group.id}>
              <h2 className="settings-nav-heading" id={`admin-group-${group.id}`}>{group.label}</h2>
              <ul className="settings-nav-list" aria-labelledby={`admin-group-${group.id}`}>
                {items.map(({ id, path, label, description, icon: Icon }) => (
                  <li key={id}>
                    <Link to={path} className={linkClass(id)} aria-current={id === activeId ? 'page' : undefined}>
                      <Icon size={16} aria-hidden="true" className="settings-nav-icon" />
                      <span className="settings-nav-text">
                        <span className="settings-nav-label">{label}</span>
                        <span className="settings-nav-description">{description}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <div className="settings-content">{children}</div>
      </div>
    </div>
  );
};
