// @vitest-environment jsdom
/**
 * PLUGINS, SETTINGS PERSONAL ONLY (card 94e78d19, slice ADM-S4; design "One
 * Administration area" v3, ratified E988 with Q-A option C and Q-C option A;
 * sections 3.1, 4 rule 5, 7.1 S4, 9 and 10).
 *
 * WHAT THESE PIN.
 *
 *  1. Settings lists only personal pages, for root and member alike, in one
 *     Personal group.
 *  2. An operator the board admits (`GET /plugin-admin` 200) reaches plugin
 *     administration on Administration -> Plugins.
 *  3. An orchestrator is not offered it (design F17: the board refuses it).
 *     It reaches the page only when it is offered a deployment setting, and
 *     then sees that setting and no administration panel.
 *  4. An old deployment-setting link (`/settings/plugins?plugin=&setting=`)
 *     opens on `/admin/plugins`, query and fragment kept, for a session that
 *     sees it there; a session below the floor keeps it in Settings (Q-C A),
 *     and a personal setting never leaves Settings.
 *  5. Plugin settings carries no administration panel, and shows deployment
 *     settings only to a session below the floor.
 * The sidebar's one Administration link is pinned in `Sidebar.lenses.test.tsx`
 * and, unchanged, `Sidebar.access.test.tsx`.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.setConfig({ testTimeout: 30_000 });

const useMyPrincipal = vi.fn();
vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => useMyPrincipal() }));

const plugins = vi.hoisted(() => ({ list: [] as unknown[], loading: false, error: null as Error | null }));
vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({
    plugins: plugins.list, loading: plugins.loading, error: plugins.error, refresh: async () => {},
    pluginRoutes: [], pluginSidebarItems: [],
  }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));

const fetchAdministeredPlugins = vi.fn();
vi.mock('../utils/pluginSettingsApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/pluginSettingsApi')>()),
  fetchAdministeredPlugins: () => fetchAdministeredPlugins(),
}));
vi.mock('../components/plugins/MyPluginsPanel', () => ({ MyPluginsPanel: () => <section aria-label="My plugins" /> }));
vi.mock('../components/PluginFrame', () => ({
  PluginFrame: ({ pluginName, proxyPath }: { pluginName: string; proxyPath: string }) => <div data-testid="settings-frame">{pluginName}:{proxyPath}</div>,
}));

import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import type { AdminPageId } from '../config/adminNavigation';
import { settingsChildRoutes } from '../config/settingsRoutes';
import { settingsNavEntries, type SettingsNavEntryId } from '../config/settingsNavigation';
import { SettingsIndexRedirect, SettingsPage } from './SettingsPage';
import { PluginSettingsPage } from './PluginSettingsPage';
import { AdminPluginsPage } from './AdminPluginsPage';
import { RouteUnavailablePage } from './RouteUnavailablePage';
import { PluginSettingsRequestError } from '../utils/pluginSettingsApi';

const stub = (label: string) => <div>{label} page</div>;
/** As `ADMIN_PAGES` in App.tsx for Plugins; the other pages are drilled in their own suites. */
const ADMIN: Record<AdminPageId, ReactNode> = {
  identities: stub('Identities'), groups: stub('Groups'), directory: stub('Directory'),
  'access-grants': stub('Access grants'), 'access-review': stub('Access review'), 'access-map': stub('Access map'), services: stub('Services'), tools: stub('Tools'),
  plugins: <AdminPluginsPage />, appearance: stub('Appearance'), digestion: stub('Digestion'), forge: null,
};
const SETTINGS: Record<SettingsNavEntryId, ReactNode> = {
  preferences: stub('Preferences'), connections: stub('My connections'), agents: stub('Agents and warrants'),
  plugins: <PluginSettingsPage />,
};

type Who = { me: unknown; scopes: string[] | null; settingsSurfaces: unknown };
const ADMIN_ROOT: Who = { me: { id: 'p-root', role: 'admin', handle: 'ada' }, scopes: ['root'], settingsSurfaces: null };
const ORCHESTRATOR: Who = { me: { id: 'p-orc', role: 'orchestrator', handle: 'orla' }, scopes: ['root'], settingsSurfaces: null };
const OPERATOR: Who = { me: { id: 'p-op', role: 'operator', handle: 'olga' }, scopes: ['principals:read', 'principals:admin', 'tasks:read'], settingsSurfaces: null };
const MEMBER: Who = { me: { id: 'p-m', role: 'viewer', handle: 'tessa' }, scopes: ['principals:read', 'tasks:read'], settingsSurfaces: null };

/** What the board answers a session it does not admit (design F17): the panel then renders nothing. */
const forbidden = () => new PluginSettingsRequestError(403, 'FORBIDDEN', 'refused');
function session(who: Who, pluginAdmin: boolean) {
  useMyPrincipal.mockReturnValue({ ...who, loading: false, failed: false, reload: () => {} });
  fetchAdministeredPlugins.mockReset();
  if (pluginAdmin) fetchAdministeredPlugins.mockResolvedValue([]);
  else fetchAdministeredPlugins.mockRejectedValue(forbidden());
}

const SHARED = { id: 'shared', label: 'Source configuration', scope: 'deployment', path: '/shared', capability: 'manage', readOnly: true };
const MINE = { id: 'mine', label: 'Reading', scope: 'personal', path: '/reading', capability: 'view', readOnly: false };
const registry = (...settings: unknown[]) => [{ name: 'sample', schema_version: 'rh.plugin/1', healthy: true, settings }];

beforeEach(() => { plugins.list = []; plugins.loading = false; plugins.error = null; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

function renderApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
          {adminChildRoutes((entry) => ADMIN[entry.id])}
          <Route path="*" element={<AdminUnavailable />} />
        </Route>
        <Route path="/settings" element={<SettingsPage />}>
          <Route index element={<SettingsIndexRedirect />} />
          {settingsChildRoutes((entry) => SETTINGS[entry.id])}
        </Route>
        <Route path="*" element={<RouteUnavailablePage pluginsLoading={false} />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await act(async () => { await Promise.resolve(); });
}

describe('Settings lists only personal pages, for root and member alike', () => {
  test.each([['root', ADMIN_ROOT], ['an operator', OPERATOR], ['a member', MEMBER]] as const)('%s sees one Personal group of four personal pages', async (_label, who) => {
    session(who, false);
    renderApp('/settings/preferences');
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Personal']);
    expect(within(nav).getAllByRole('link').map((link) => link.querySelector('.settings-nav-label')?.textContent))
      .toEqual(['Preferences', 'My connections', 'Plugin settings', 'Agents and warrants']);
    for (const admin of ['Identities', 'Access grants', 'Appearance', 'Services', 'Plugins', 'Access manager', 'Directory', 'Groups']) {
      expect(within(nav).queryByText(admin), admin).not.toBeInTheDocument();
    }
  });

  test('the navigation data holds exactly those four, in one group', () => {
    expect(settingsNavEntries.map((entry) => entry.id).sort()).toEqual(['agents', 'connections', 'plugins', 'preferences']);
    expect(new Set(settingsNavEntries.map((entry) => entry.group))).toEqual(new Set(['personal']));
  });
});

describe('an operator reaches plugin administration (Administration -> Plugins)', () => {
  test('the board admits it: Plugins is in its menu and the page carries the administration panel', async () => {
    session(OPERATOR, true);
    renderApp('/admin/plugins');
    expect(await screen.findByRole('heading', { level: 1, name: 'Plugins' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Plugin administration' })).toBeInTheDocument();
    const menu = screen.getByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Plugins/ })).toHaveAttribute('href', '/admin/plugins');
  });

  test('Plugin settings no longer carries the administration panel, even for the admitted operator', async () => {
    session(OPERATOR, true);
    renderApp('/settings/plugins');
    expect(await screen.findByRole('heading', { name: 'Plugin settings' })).toBeInTheDocument();
    await settle();
    expect(screen.getByRole('region', { name: 'My plugins' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Plugin administration' })).not.toBeInTheDocument();
  });
});

describe('an orchestrator is not offered plugin administration (design F17)', () => {
  test('refused by the board and offered no deployment setting: no Plugins entry, and the page is the unknown-path page', async () => {
    session(MEMBER, false);
    const unknown = renderApp('/nowhere');
    await settle();
    const unknownHtml = unknown.container.innerHTML.replace(/<output[^>]*>.*<\/output>/, '');
    cleanup();

    session(ORCHESTRATOR, false);
    renderApp('/admin');
    const menu = await screen.findByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Services/ })).toBeInTheDocument();
    expect(within(menu).queryByRole('link', { name: /^Plugins/ })).not.toBeInTheDocument();
    cleanup();

    session(ORCHESTRATOR, false);
    const page = renderApp('/admin/plugins');
    await settle();
    expect(page.container.innerHTML.replace(/<output[^>]*>.*<\/output>/, '')).toBe(unknownHtml);
  });

  test('offered a deployment setting, it reaches the page for that setting, with no administration panel', async () => {
    plugins.list = registry(SHARED);
    session(ORCHESTRATOR, false);
    renderApp('/admin/plugins');
    expect(await screen.findByRole('heading', { level: 1, name: 'Plugins' })).toBeInTheDocument();
    await settle();
    expect(screen.getByRole('region', { name: 'Deployment plugin settings' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Plugin administration' })).not.toBeInTheDocument();
    expect(fetchAdministeredPlugins).toHaveBeenCalled();
  });
});

describe('an old deployment-setting link (design section 4 rule 5, Q-C A)', () => {
  test.each([['root', ADMIN_ROOT, false], ['an orchestrator', ORCHESTRATOR, false], ['an admitted operator', OPERATOR, true]] as const)(
    '%s opens it on /admin/plugins, query and fragment kept', async (_label, who, admitted) => {
      plugins.list = registry(SHARED, MINE);
      session(who, admitted);
      renderApp('/settings/plugins?plugin=sample&setting=shared#top');
      expect(await screen.findByRole('heading', { level: 1, name: 'Plugins' })).toBeInTheDocument();
      expect(screen.getByTestId('where')).toHaveTextContent('/admin/plugins?plugin=sample&setting=shared#top');
      const detail = screen.getByRole('region', { name: 'Source configuration' });
      expect(detail).toHaveTextContent('Registered as a deployment setting.');
      expect(screen.getByTestId('settings-frame')).toHaveTextContent('sample:/shared');
    });

  test('a member below the floor keeps it in Settings: the page renders where it is', async () => {
    plugins.list = registry(SHARED, MINE);
    session(MEMBER, false);
    renderApp('/settings/plugins?plugin=sample&setting=shared');
    expect(await screen.findByRole('heading', { name: 'Plugin settings' })).toBeInTheDocument();
    await settle();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/plugins?plugin=sample&setting=shared');
    expect(screen.getByRole('region', { name: 'Deployment plugin settings' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Source configuration' })).toHaveTextContent('Registered as a deployment setting.');
    // and the member is not offered the Administration page for it
    cleanup();
    session(MEMBER, false);
    renderApp('/admin/plugins');
    await settle();
    expect(screen.queryByRole('heading', { level: 1, name: 'Plugins' })).not.toBeInTheDocument();
  });

  test('a personal setting never leaves Settings, even for root', async () => {
    plugins.list = registry(SHARED, MINE);
    session(ADMIN_ROOT, true);
    renderApp('/settings/plugins?plugin=sample&setting=mine');
    expect(await screen.findByRole('heading', { name: 'Plugin settings' })).toBeInTheDocument();
    await settle();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/plugins?plugin=sample&setting=mine');
    expect(screen.getByRole('region', { name: 'Reading' })).toHaveTextContent('Registered as a personal setting.');
    // At the floor, deployment settings are listed under Administration, with a pointer there.
    expect(screen.queryByRole('region', { name: 'Deployment plugin settings' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Administration, Plugins' })).toHaveAttribute('href', '/admin/plugins');
  });

  test('nothing moves while the plugins are loading: the scope is not yet known', async () => {
    plugins.list = registry(SHARED);
    plugins.loading = true;
    session(ADMIN_ROOT, true);
    renderApp('/settings/plugins?plugin=sample&setting=shared');
    await settle();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/plugins?plugin=sample&setting=shared');
    expect(screen.queryByTestId('settings-frame')).not.toBeInTheDocument();
  });

  test('an unknown entry is not redirected: it is not available, where it was asked for', async () => {
    plugins.list = registry(SHARED);
    session(ADMIN_ROOT, true);
    renderApp('/settings/plugins?plugin=sample&setting=forged');
    expect(await screen.findByRole('heading', { name: 'Plugin settings' })).toBeInTheDocument();
    await settle();
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/plugins?plugin=sample&setting=forged');
    expect(screen.getByText('This settings page is not available to this account.')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-frame')).not.toBeInTheDocument();
  });

  test('shows Appearance Orb branding link on relayhall-orb deployment settings for admin with appearance access', async () => {
    const ORB_SHARED = { id: 'orb-deploy', label: 'Orb defaults', scope: 'deployment', path: '/admin', capability: 'manage' };
    plugins.list = [{ name: 'relayhall-orb', schema_version: 'rh.plugin/1', healthy: true, settings: [ORB_SHARED], hostProxyAccess: { writeCapable: true } }];
    session(ADMIN_ROOT, true);
    renderApp('/admin/plugins?plugin=relayhall-orb&setting=orb-deploy');
    await settle();
    expect(await screen.findByRole('link', { name: /Customize Orb logo & colors in Administration → Appearance/ }))
      .toHaveAttribute('href', '/admin/appearance#orb-branding');
  });
});
