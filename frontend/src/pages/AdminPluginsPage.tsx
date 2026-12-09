import { useOutletContext } from 'react-router-dom';
import { usePlugins } from '../contexts/PluginContext';
import { PluginAdministrationPanel } from '../components/plugins/PluginAdministrationPanel';
import { PluginSettingsEntries } from './PluginSettingsPage';
import { AdminNavAudience, adminCatalogueVisible, deploymentPluginSettingsInAdministration } from '../config/adminNavigation';
import './PluginSettingsPage.css';

/**
 * ADMINISTRATION -> PLUGINS (card 94e78d19, slice ADM-S4; design "One
 * Administration area" v3, sections 3.1, 3.2, 4 rule 5 and Q-C option A).
 *
 * Two panels, each keeping its own gate (design 5.1 rule 7):
 *  - plugin administration, which asks the board itself (`GET /plugin-admin`)
 *    and renders NOTHING for a session the board refuses — an orchestrator
 *    among them (design F17);
 *  - the deployment plugin settings this Account is offered (server-filtered,
 *    design F18), for a session at the administrator floor. A session below
 *    it keeps them in Settings -> Plugin settings.
 *
 * The page guard in front of it is the union, "P, or (floor and D)"
 * (`config/adminNavigation`). Nothing here grants authority; every read and
 * write is checked by the server again.
 */
export function AdminPluginsPage() {
  const audience = useOutletContext<AdminNavAudience | null>();
  const { loading, error, refresh } = usePlugins();
  const deployment = Boolean(audience) && deploymentPluginSettingsInAdministration(audience as AdminNavAudience);
  return <section className="plugin-settings">
    <h1>Plugins</h1>
    <p>Plugin availability and the shared plugin settings this identity is offered. Access is checked by the server.</p>
    <PluginAdministrationPanel onChanged={() => void refresh()} />
    {deployment && (loading
      ? <p role="status">Loading plugin settings…</p>
      : error
        ? <div role="alert">Plugin settings could not be loaded. <button onClick={() => void refresh()}>Retry</button></div>
        : <PluginSettingsEntries scopes={['deployment']} headingLevel={2} emptyText="No deployment plugin settings are available to this account." canOpenAppearance={Boolean(audience) && adminCatalogueVisible('appearance', audience as AdminNavAudience)} />)}
  </section>;
}
