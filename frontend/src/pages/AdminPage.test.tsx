// @vitest-environment jsdom
/**
 * THE ADMINISTRATION SHELL (card 5f1e5cdb, slice ADM-S1; design sections 3.1,
 * 5.1 and 5.3, ratified with Q-A option C).
 *
 * WHAT THESE PIN.
 *
 *  1. CONCEALMENT (5.3). A hidden admin page, `/admin` with nothing visible and
 *     a made-up `/admin/x` render the SAME output, which is the unknown-path
 *     output (`RouteUnavailablePage`) — while the audience is still loading
 *     and after it resolves. Nothing page-specific shows while loading.
 *  2. Q-A C. A `principals:read` member gets no overview and no section menu,
 *     but reaches a page it can use by direct link, without the menu.
 *  3. THE PROBE (K3). The shell asks the board once, `GET /plugin-admin`; 200
 *     admits, anything else does not.
 *
 * The harness mounts the production shell pieces the way `App.tsx` does, plus
 * one synthetic guarded child per visibility, so concealment is measured on a
 * page whose gate is fixed by the test. The moved pages themselves are drilled
 * in `AdminMovedPages.test.tsx`.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Users } from 'lucide-react';
import { AdminOverview, AdminShell } from './AdminPage';
import { AdminEntryGuard, AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import { guardedChildRoutes } from '../config/guardedChildRoutes';
import type { AdminNavEntry } from '../config/adminNavigation';
import { RouteUnavailablePage } from './RouteUnavailablePage';

const useMyPrincipal = vi.fn();
vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => useMyPrincipal() }));

const pluginsState = { loading: false };
vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: pluginsState.loading, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));

vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));

const fetchAdministeredPlugins = vi.fn();
vi.mock('../utils/pluginSettingsApi', () => ({
  fetchAdministeredPlugins: () => fetchAdministeredPlugins(),
}));

beforeEach(() => {
  pluginsState.loading = false;
  fetchAdministeredPlugins.mockReset();
  fetchAdministeredPlugins.mockRejectedValue(Object.assign(new Error('refused'), { status: 403 }));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const ROOT = { me: { id: 'p-root', role: 'admin' }, scopes: ['root'] };
const OPERATOR = { me: { id: 'p-op', role: 'operator' }, scopes: ['principals:read', 'principals:admin'] };
const MEMBER = { me: { id: 'p-member', role: 'editor' }, scopes: ['principals:read', 'tasks:read'] };
const NOBODY = { me: { id: 'p-none', role: null }, scopes: [] as string[] };

function session(who: { me: unknown; scopes: string[] }, loading = false) {
  useMyPrincipal.mockReturnValue({ ...who, settingsSurfaces: null, loading, failed: false, reload: () => {} });
}

function syntheticEntry(id: string, visible: AdminNavEntry['visible']): AdminNavEntry {
  return {
    id: 'groups', path: `/admin/${id}`, label: `Synthetic ${id}`, description: 'test', icon: Users,
    group: 'identity', order: 99, visible,
  } as AdminNavEntry;
}

const HIDDEN = syntheticEntry('test-hidden', () => false);
const READABLE = syntheticEntry('test-readable', (a) => Array.isArray(a.scopes) && a.scopes.includes('principals:read'));

function renderAt(path: string) {
  const view = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
          {adminChildRoutes(() => <div>real admin page</div>)}
          {guardedChildRoutes('/admin', [HIDDEN, READABLE], (entry, page) => <AdminEntryGuard entry={entry}>{page}</AdminEntryGuard>,
            (entry) => <div>{`${entry.label} content`}</div>)}
          <Route path="*" element={<AdminUnavailable />} />
        </Route>
        <Route path="*" element={<RouteUnavailablePage pluginsLoading={pluginsState.loading} />} />
      </Routes>
    </MemoryRouter>,
  );
  return view;
}

async function htmlAt(path: string): Promise<string> {
  const view = renderAt(path);
  await act(async () => { await Promise.resolve(); });
  const html = view.container.innerHTML;
  cleanup();
  return html;
}

describe('concealment (design 5.3): hidden, empty and made-up are one output', () => {
  test('after the audience resolves, for a session below the floor', async () => {
    session(MEMBER);
    const unknown = await htmlAt('/nowhere-at-all');
    expect(unknown).toContain('route-unavailable');
    expect(await htmlAt('/admin')).toBe(unknown);
    expect(await htmlAt('/admin/x')).toBe(unknown);
    expect(await htmlAt('/admin/test-hidden')).toBe(unknown);
  });

  test('after the audience resolves, for a session with no role at all', async () => {
    session(NOBODY);
    const unknown = await htmlAt('/nowhere-at-all');
    expect(await htmlAt('/admin')).toBe(unknown);
    expect(await htmlAt('/admin/x')).toBe(unknown);
    expect(await htmlAt('/admin/test-readable')).toBe(unknown);
  });

  test('for an administrator, a made-up path and a hidden page are still the unknown-path output, with no menu', async () => {
    session(ROOT);
    const unknown = await htmlAt('/nowhere-at-all');
    expect(await htmlAt('/admin/x')).toBe(unknown);
    expect(await htmlAt('/admin/test-hidden')).toBe(unknown);
  });

  test('while the principal is loading, every /admin path renders the same loading state', async () => {
    session(ROOT, true);
    pluginsState.loading = true;
    const loadingUnknown = await htmlAt('/nowhere-at-all');
    expect(loadingUnknown).toContain('Loading');
    for (const path of ['/admin', '/admin/x', '/admin/test-hidden', '/admin/test-readable']) {
      const html = await htmlAt(path);
      expect(html, path).toBe(loadingUnknown);
      expect(html, path).not.toContain('Administration');
    }
  });

  test('while only the plugin-admin probe is pending, every /admin path renders the same loading state', async () => {
    session(ROOT);
    fetchAdministeredPlugins.mockReturnValue(new Promise(() => {}));
    const outputs = [];
    for (const path of ['/admin', '/admin/x', '/admin/test-hidden', '/admin/test-readable']) outputs.push(await htmlAt(path));
    pluginsState.loading = true;
    const loadingUnknown = await htmlAt('/nowhere-at-all');
    for (const html of outputs) expect(html).toBe(loadingUnknown);
  });
});

describe('Q-A C: the area is for administrators; pages stay reachable by direct link', () => {
  test('a principals:read member reaches a page it can use, without the section menu', async () => {
    session(MEMBER);
    renderAt('/admin/test-readable');
    expect(await screen.findByText('Synthetic test-readable content')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Administration sections' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Administration' })).not.toBeInTheDocument();
  });

  test('an administrator gets the overview and the section menu', async () => {
    session(ROOT);
    renderAt('/admin');
    expect(await screen.findByRole('heading', { level: 1, name: 'Administration' })).toBeInTheDocument();
    const menu = screen.getByRole('navigation', { name: 'Administration sections' });
    for (const [label, href] of [
      ['Overview', '/admin'], ['Identities', '/admin/identities'], ['Groups', '/admin/groups'], ['Directory', '/admin/directory'],
      ['Access grants', '/admin/access'], ['Services', '/admin/services'], ['Appearance', '/admin/appearance'],
    ]) {
      expect(within(menu).getByRole('link', { name: new RegExp(`^${label}`) })).toHaveAttribute('href', href);
    }
    // The probe refused this session, so Plugins is not offered.
    expect(within(menu).queryByRole('link', { name: /^Plugins/ })).not.toBeInTheDocument();
    expect(within(menu).getByRole('link', { name: /^Overview/ })).toHaveAttribute('aria-current', 'page');
  });

  test('the overview links Audit log, Stats and the Shared-area writers pointer', async () => {
    session(ROOT);
    renderAt('/admin');
    const overview = await screen.findByRole('region', { name: 'Overview' });
    expect(within(overview).getByRole('link', { name: 'Audit log' })).toHaveAttribute('href', '/audit');
    expect(within(overview).getByRole('link', { name: 'Stats' })).toHaveAttribute('href', '/stats');
    expect(within(overview).getByRole('link', { name: 'Knowledge, Access' })).toHaveAttribute('href', '/knowledge?tab=access');
    expect(within(overview).getByRole('link', { name: /^Groups/ })).toHaveAttribute('href', '/admin/groups');
  });

  test('a session with an administrator page but outside mayChangeRoles gets no Shared-area writers pointer', async () => {
    useMyPrincipal.mockReturnValue({
      me: { id: 'p-member', role: 'editor' }, scopes: ['principals:read'],
      settingsSurfaces: [{ key: 'settings.access-grants', visible: true }], loading: false, failed: false, reload: () => {},
    });
    renderAt('/admin');
    const overview = await screen.findByRole('region', { name: 'Overview' });
    expect(within(overview).getByRole('link', { name: /^Access grants/ })).toBeInTheDocument();
    expect(within(overview).queryByRole('link', { name: 'Knowledge, Access' })).not.toBeInTheDocument();
  });

  test('an operator is offered the area', async () => {
    session(OPERATOR);
    renderAt('/admin');
    const menu = await screen.findByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Groups/ })).toBeInTheDocument();
    // Card 94e78d19 (slice ADM-S3): Identities admits an operator for Roles
    // and Set password; root-only pages stay out of its menu.
    expect(within(menu).getByRole('link', { name: /^Identities/ })).toBeInTheDocument();
    expect(within(menu).queryByRole('link', { name: /^Access review/ })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('link', { name: /^Access grants/ })).not.toBeInTheDocument();
  });
});

describe('the plugin-admin probe (K3): the board answers, once', () => {
  test('200 admits: the operator is offered Plugins', async () => {
    session(OPERATOR);
    fetchAdministeredPlugins.mockResolvedValue([]);
    renderAt('/admin');
    const menu = await screen.findByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Plugins/ })).toHaveAttribute('href', '/admin/plugins');
    expect(fetchAdministeredPlugins).toHaveBeenCalledTimes(1);
  });

  test('a refusal or a failure is not an admission', async () => {
    for (const failure of [Object.assign(new Error('x'), { status: 401 }), Object.assign(new Error('x'), { status: 500 }), new Error('network')]) {
      session(OPERATOR);
      fetchAdministeredPlugins.mockReset();
      fetchAdministeredPlugins.mockRejectedValue(failure);
      renderAt('/admin');
      const menu = await screen.findByRole('navigation', { name: 'Administration sections' });
      expect(within(menu).queryByRole('link', { name: /^Plugins/ })).not.toBeInTheDocument();
      cleanup();
    }
  });

  test('an admitted probe alone lifts a member to the area', async () => {
    session(MEMBER);
    fetchAdministeredPlugins.mockResolvedValue([]);
    renderAt('/admin');
    const menu = await screen.findByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Plugins/ })).toBeInTheDocument();
  });
});

test('overview uses shared admin-page panels and structured lists', async () => {
  session(ROOT);
  const { container } = renderAt('/admin');
  const overview = await screen.findByRole('region', { name: 'Overview' });
  expect(overview).toHaveClass('admin-page');
  expect(overview.querySelector('.admin-page-panel')).not.toBeNull();
  expect(overview.querySelectorAll('.admin-page-overview-card').length).toBeGreaterThanOrEqual(2);
  expect(container.querySelector('.admin-page-overview-list')).not.toBeNull();
});
