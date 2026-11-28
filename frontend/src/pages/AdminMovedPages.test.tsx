// @vitest-environment jsdom
/**
 * DIRECTORY AND GROUPS UNDER /admin (card 5f1e5cdb, slice ADM-S1; design
 * sections 4, 5.1 and 7.1 S1, ratified with Q-A option C).
 *
 * WHAT THESE PIN.
 *
 *  1. `/admin/directory` and `/admin/groups` render for each gate holder of
 *     design 5.2: root, an operator, and a `principals:read` member.
 *  2. Q-A C. The member reaches both by direct link with the SAME content the
 *     page renders on its own (byte-identical markup: nothing is wrapped
 *     around it), and sees no section menu.
 *  3. A session outside the gate meets the unknown-path page.
 *  4. The old paths are aliases that keep the query and the fragment.
 *
 * The pages, the generator, the guard and the alias table are the production
 * ones; only the board's answers are stubbed.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';

const useMyPrincipal = vi.fn();
// Card 94e78d19 (slice ADM-S3): Groups now reads the directory for its Group roles panel.
vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => useMyPrincipal(), usePrincipals: () => ({ principals: [] }) }));
vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: false, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));
vi.mock('../utils/pluginSettingsApi', () => ({
  fetchAdministeredPlugins: () => Promise.reject(Object.assign(new Error('refused'), { status: 403 })),
}));

let adminLens = false;
let rootReads = false;
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
vi.mock('../utils/auth', () => ({
  auth: { getToken: () => 't', clearToken: () => {}, isAuthenticated: () => true },
  authenticatedFetch: vi.fn(async (url: string) => {
    const path = String(url).replace(/^\/api/, '').split('?')[0];
    if (path === '/principals/me/lenses') {
      return json(200, adminLens ? { lenses: ['member', 'admin'], admin: true } : { lenses: ['member'], admin: false });
    }
    if (path === '/groups') {
      return json(200, { success: true, groups: [{ id: 'g-1', name: 'Engineering', description: 'Builders', memberCount: 3,
        identityProviderId: null, externalGroupRef: null, featured: false }] });
    }
    if (path === '/directory-group-references') {
      return json(200, { success: true, references: [{ id: 'r-1', identityProviderId: 'idp-1', externalGroupRef: 'cn=eng',
        displayName: 'Engineering', memberCount: 3, sources: ['scim'], lastSeenAt: null, boundGroupId: null, boundGroupName: null }] });
    }
    if (path === '/identity-providers') return rootReads ? json(200, { success: true, identityProviders: [] }) : json(403, {});
    if (path === '/groups/directory-sync') return rootReads ? json(200, { success: true, providers: [] }) : json(403, {});
    return json(404, {});
  }),
}));

import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import type { AdminPageId } from '../config/adminNavigation';
import { SETTINGS_ROUTE_ALIASES } from '../config/settingsRouteAliases';
import { SettingsRouteAlias } from './SettingsPage';
import { RouteUnavailablePage } from './RouteUnavailablePage';
import { DirectoryPage } from './DirectoryPage';
import { GroupsPage } from './GroupsPage';

// Only the two ADM-S1 pages render here; the ADM-S2 pages have their own file
// (`AdminMovedPagesS2.test.tsx`), so the others mount nothing in this one.
const PAGES: Partial<Record<AdminPageId, ReactNode>> = { groups: <GroupsPage />, directory: <DirectoryPage /> };

const ROOT = { me: { id: 'p-root', role: 'admin' }, scopes: ['root'] };
const OPERATOR = { me: { id: 'p-op', role: 'operator' }, scopes: ['principals:read', 'principals:admin'] };
const MEMBER = { me: { id: 'p-member', role: 'viewer' }, scopes: ['principals:read', 'tasks:read'] };
const NOBODY = { me: { id: 'p-none', role: null }, scopes: [] as string[] };

function session(who: { me: unknown; scopes: string[] }) {
  useMyPrincipal.mockReturnValue({ ...who, settingsSurfaces: null, loading: false, failed: false, reload: () => {} });
}

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

/** The App.tsx route table for the shell, the aliases and the catch-all. */
function renderApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
          {adminChildRoutes((entry) => PAGES[entry.id])}
          <Route path="*" element={<AdminUnavailable />} />
        </Route>
        {SETTINGS_ROUTE_ALIASES.map((alias) => (
          <Route key={alias.from} path={alias.from} element={<SettingsRouteAlias alias={alias} />} />
        ))}
        <Route path="*" element={<RouteUnavailablePage pluginsLoading={false} />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
}

beforeEach(() => { adminLens = false; rootReads = false; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the moved pages render for each gate holder (design 5.2)', () => {
  test.each([['root', ROOT], ['an operator', OPERATOR], ['a principals:read member', MEMBER]] as const)(
    '/admin/groups and /admin/directory render for %s', async (_label, who) => {
      session(who);
      rootReads = who === ROOT;
      adminLens = who === ROOT;
      renderApp('/admin/groups');
      expect(await screen.findByRole('table', { name: 'Every board group' })).toBeInTheDocument();
      cleanup();
      renderApp('/admin/directory');
      expect(await screen.findByText('cn=eng')).toBeInTheDocument();
    },
  );

  test('root sees them inside the Administration frame, with the current entry marked', async () => {
    session(ROOT);
    rootReads = true;
    adminLens = true;
    renderApp('/admin/groups');
    await screen.findByRole('table', { name: 'Every board group' });
    const menu = screen.getByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Groups/ })).toHaveAttribute('aria-current', 'page');
    expect(within(menu).getByRole('link', { name: /^Directory/ })).not.toHaveAttribute('aria-current');
  });
});

describe('Q-A C: a principals:read member, by direct link', () => {
  test.each([['/admin/groups', () => <GroupsPage />, 'Every board group'], ['/admin/directory', () => <DirectoryPage />, null]] as const)(
    '%s shows exactly what the page shows on its own, with no section menu', async (path, page, table) => {
      session(MEMBER);
      const routed = renderApp(path);
      if (table) await screen.findByRole('table', { name: table }); else await screen.findByText('cn=eng');
      await settle();
      const routedHtml = routed.container.innerHTML;
      expect(screen.queryByRole('navigation', { name: 'Administration sections' })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Administration' })).not.toBeInTheDocument();
      cleanup();

      const alone = render(<MemoryRouter initialEntries={[path]}>{page()}</MemoryRouter>);
      if (table) await screen.findByRole('table', { name: table }); else await screen.findByText('cn=eng');
      await settle();
      expect(routedHtml).toBe(alone.container.innerHTML);
    },
  );

  test('the member is not offered the overview', async () => {
    session(MEMBER);
    const view = renderApp('/admin');
    await settle();
    const html = view.container.innerHTML;
    cleanup();
    const unknown = renderApp('/nowhere-at-all');
    await settle();
    expect(html).toBe(unknown.container.innerHTML);
  });
});

describe('outside the gate, the unknown-path page', () => {
  test.each(['/admin/groups', '/admin/directory'])('%s for a session with no principals:read', async (path) => {
    session(NOBODY);
    const view = renderApp(path);
    await settle();
    const html = view.container.innerHTML;
    cleanup();
    const unknown = renderApp('/nowhere-at-all');
    await settle();
    expect(html).toContain('route-unavailable');
    expect(html).toBe(unknown.container.innerHTML);
  });
});

describe('the old paths still resolve, with the query and the fragment', () => {
  test.each([['/groups', '/admin/groups'], ['/directory', '/admin/directory']])('%s lands on %s', async (from, to) => {
    session(ROOT);
    render(
      <MemoryRouter initialEntries={[`${from}?tab=x&approval=1#row`]}>
        <Routes>
          {SETTINGS_ROUTE_ALIASES.map((alias) => (
            <Route key={alias.from} path={alias.from} element={<SettingsRouteAlias alias={alias} />} />
          ))}
          <Route path="/admin/*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('where').textContent).toBe(`${to}?tab=x&approval=1#row`);
  });
});
