import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { usePlugins } from '../contexts/PluginContext';
import { PluginFrame } from '../components/PluginFrame';
import { MyPluginsPanel } from '../components/plugins/MyPluginsPanel';
import { useAdminAudience } from '../hooks/useAdminAudience';
import { adminCatalogueVisible, deploymentPluginSettingsInAdministration } from '../config/adminNavigation';
import type { PluginInfo, PluginSettingsEntry } from '../types/plugin';
import './PluginSettingsPage.css';

/** Scope identifies the registered setting; proxy-write access describes the
 * entire plugin connection and is checked again by the server on each request.
 */
export function settingsEffect(setting: { scope: 'personal' | 'deployment' },
  access?: { writeCapable: boolean }): { scope: string; access: string } {
  return {
    scope: setting.scope === 'personal' ? 'Registered as a personal setting.' : 'Registered as a deployment setting.',
    access: access === undefined
      ? 'Access through this plugin’s RelayHall connection is checked on each request.'
      : access.writeCapable
        ? 'Your account has permission to make changes through this plugin’s RelayHall connection.'
        : 'You can view this plugin; changes through its RelayHall connection are not permitted.',
  };
}

/** The server's per-entry statement for this Account; null when an older
 * registry response carries no flag (the plugin-level statement then applies).
 */
export function settingEditability(setting: { readOnly?: boolean }): { detail: string; badge: string } | null {
  if (setting.readOnly === true) return {
    detail: 'Read-only for your account: you can view this page, but your account cannot change these settings.',
    badge: 'Read-only for you',
  };
  if (setting.readOnly === false) return { detail: 'Your account can change these settings.', badge: 'You can change this' };
  return null;
}

type SettingScope = PluginSettingsEntry['scope'];

/** Every registered settings entry the registry offers this Account (server-filtered). */
function registeredEntries(plugins: PluginInfo[]): Array<{ plugin: PluginInfo; setting: PluginSettingsEntry }> {
  return plugins.filter(p => p.schema_version === 'rh.plugin/1').flatMap(plugin =>
    (plugin.settings ?? []).map(setting => ({ plugin, setting })));
}

/**
 * THE REGISTERED SETTINGS ENTRIES OF THE GIVEN SCOPES, with the one selected
 * by `?plugin=<name>&setting=<id>` opened below them. Shared by Plugin settings
 * (personal entries, and deployment entries for a session below the
 * administrator floor) and Administration -> Plugins (deployment entries), so
 * the list, the statements and the frame are drawn one way (card 94e78d19,
 * slice ADM-S4). The query is a link, never authority: an entry the registry
 * did not offer cannot mount a frame.
 */
export function PluginSettingsEntries({ scopes, emptyText, headingLevel = 3, canOpenAppearance = false }: { scopes: readonly SettingScope[]; emptyText: string; headingLevel?: 2 | 3; canOpenAppearance?: boolean }) {
  const GroupHeading = headingLevel === 2 ? 'h2' : 'h3';
  const { plugins } = usePlugins();
  const [params, setParams] = useSearchParams();
  const entries = registeredEntries(plugins).filter(({ setting }) => scopes.includes(setting.scope));
  const selected = entries.find(({ plugin, setting }) => plugin.name === params.get('plugin') && setting.id === params.get('setting'));
  const selectedEditability = selected ? settingEditability(selected.setting) : null;
  return <>
    {entries.length === 0 && <p>{emptyText}</p>}
    {scopes.map(scope => {
      const group = entries.filter(e => e.setting.scope === scope);
      return group.length > 0 && <section key={scope} aria-label={scope === 'personal' ? 'Personal plugin settings' : 'Deployment plugin settings'}>
        <GroupHeading>{scope === 'personal' ? 'Personal — your account' : 'Deployment — shared configuration'}</GroupHeading>
        <ul className="plugin-settings-list">{group.map(({ plugin, setting }) => {
          const editability = settingEditability(setting);
          return <li key={plugin.name + ':' + setting.id}>
            <button onClick={() => setParams({ plugin: plugin.name, setting: setting.id })} aria-pressed={selected?.plugin.name === plugin.name && selected.setting.id === setting.id}>
              {setting.label}<small>{plugin.name}{!plugin.healthy ? ' — unavailable' : ''}{editability ? ' — ' + editability.badge : ''}</small>
            </button>
          </li>;
        })}</ul>
      </section>;
    })}
    {(params.has('plugin') || params.has('setting')) && !selected && <p role="status">This settings page is not available to this account.</p>}
    {selected && <section aria-label={selected.setting.label} className="plugin-settings-detail">
      <GroupHeading>{selected.setting.label}</GroupHeading><p>{settingsEffect(selected.setting, selected.plugin.hostProxyAccess).scope}</p>
      <p>{selectedEditability ? selectedEditability.detail : settingsEffect(selected.setting, selected.plugin.hostProxyAccess).access}</p>
      {selected.plugin.name === 'relayhall-orb' && canOpenAppearance && (
        <p className="plugin-settings-appearance-link">
          <Link to="/admin/appearance#orb-branding">Customize Orb logo &amp; colors in Administration → Appearance</Link>
        </p>
      )}
      <PluginFrame surface="embedded" key={selected.plugin.name + ':' + selected.setting.id} pluginName={selected.plugin.name} proxyPath={selected.setting.path} apiBase={import.meta.env.VITE_API_BASE_URL || '/api'} />
    </section>}
  </>;
}

/**
 * SETTINGS -> PLUGIN SETTINGS: a person's own plugins (card 94e78d19, slice
 * ADM-S4; design "One Administration area" v3, section 4 rule 5 and Q-C
 * option A).
 *
 * My plugins and the personal settings, for everyone. Plugin administration
 * moved to Administration -> Plugins, and so did the deployment settings for a
 * session at the administrator floor; a session below it keeps them here, so
 * nobody loses one. Navigation metadata is server-filtered; it never grants
 * settings authority.
 *
 * AN OLD LINK TO A DEPLOYMENT SETTING (`?plugin=&setting=`) is redirected in
 * place, with `replace` and the same query and fragment, to `/admin/plugins`
 * — but only once the plugins have loaded, the entry's scope is known to be
 * `deployment`, and this session sees it there. Otherwise it renders here.
 * It is a redirect inside the page, not an alias: `/settings/plugins` stays a
 * page.
 */
export function PluginSettingsPage() {
  const { plugins, loading, error, refresh } = usePlugins();
  const { audience, loading: audienceLoading } = useAdminAudience();
  const [params] = useSearchParams();
  const location = useLocation();
  if (loading || audienceLoading) return <p role="status">Loading plugin settings…</p>;
  if (error) return <div role="alert">Plugin settings could not be loaded. <button onClick={() => void refresh()}>Retry</button></div>;
  const inAdministration = deploymentPluginSettingsInAdministration(audience);
  const linked = registeredEntries(plugins).find(({ plugin, setting }) => plugin.name === params.get('plugin') && setting.id === params.get('setting'));
  if (linked && linked.setting.scope === 'deployment' && inAdministration) {
    return <Navigate to={`/admin/plugins${location.search}${location.hash}`} replace />;
  }
  return <section className="plugin-settings">
    <h2>Plugin settings</h2>
    <p>Each page identifies who its changes affect and whether your account can change it. Access is checked by the server.</p>
    {/* Card bedf50cc (E380): the host-rendered My plugins list for every
        person. Plugins with custom pages keep them below. */}
    <MyPluginsPanel onChanged={() => void refresh()} />
    {inAdministration && <p>Shared deployment plugin settings are under <Link to="/admin/plugins">Administration, Plugins</Link>.</p>}
    <PluginSettingsEntries
      scopes={inAdministration ? ['personal'] : ['personal', 'deployment']}
      emptyText="No plugin settings are available to this account. Installed plugins may not provide a settings page."
      canOpenAppearance={adminCatalogueVisible('appearance', audience)}
    />
  </section>;
}
