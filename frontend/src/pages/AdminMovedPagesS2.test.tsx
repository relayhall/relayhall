// @vitest-environment jsdom
/**
 * IDENTITIES, ACCESS GRANTS, SERVICES AND APPEARANCE UNDER /admin (card
 * 94e78d19, slice ADM-S2; design "One Administration area" v3, ratified E988
 * with Q-A option C; sections 3.2, 4, 5.1 and 7.1 S2).
 *
 * WHAT THESE PIN.
 *
 *  1. EACH PAGE SHOWS TO EXACTLY THE SESSIONS IT SHOWED TO BEFORE. The gate is
 *     the one its Settings entry had: the catalogue answer for its key, else
 *     the root fallback. Root sees all four; an operator and a member see none.
 *  2. THE IDENTITIES PAGE GATE IS NOT WEAKENED. An operator or a
 *     `principals:read` member who could not see the Identities directory in
 *     Settings still cannot — at `/admin/identities`, through the old
 *     `/settings/principals` and `/principals` aliases, and with
 *     `?identity=<id>`, which opens the detail view inside the same guarded
 *     page. That holds with the catalogue answering `visible: false` and with
 *     no answer at all (the fallback is root). What such a session meets is
 *     the unknown-path page, byte for byte, and no directory read is made.
 *  3. HEADINGS EQUAL MENU LABELS. Each page's level-1 heading is its
 *     Administration entry's label.
 *  4. EVERY OLD PATH RESOLVES, with the query and the fragment.
 *
 * The pages, the generator, the guard and the alias table are the production
 * ones; only the board's answers are stubbed.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';

// Whole-page renders (machinery 9b761f09): bounded per file, a real hang still fails.
vi.setConfig({ testTimeout: 30_000 });

const ADA = '0a0a0a0a-0000-4000-8000-00000000a0a0';
const TESSA = '1b1b1b1b-0000-4000-8000-00000000b1b1';
const DIRECTORY = [
  { id: ADA, kind: 'human', handle: 'ada', displayName: 'Ada', status: 'active', role: 'admin', parentPrincipalId: null, harness: null, lastSeenAt: null, provenance: 'managed' },
  { id: TESSA, kind: 'human', handle: 'tessa', displayName: 'Tessa Quinn', status: 'active', role: 'viewer', parentPrincipalId: null, harness: null, lastSeenAt: null, provenance: 'managed' },
];

const useMyPrincipal = vi.fn();
const usePrincipals = vi.fn(() => ({
  principals: DIRECTORY, total: DIRECTORY.length, loading: false, unavailable: false, failed: false, reload: () => {},
}));
vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => useMyPrincipal(),
  usePrincipals: () => usePrincipals(),
}));
vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: false, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true }, assets: {}, defaultTheme: 'relay-dark' }, reload: () => {} }),
}));
vi.mock('../utils/pluginSettingsApi', () => ({
  fetchAdministeredPlugins: () => Promise.reject(Object.assign(new Error('refused'), { status: 403 })),
}));
// The Appearance page reads through its own service module; the same view the
// page's own test uses (no hex literal, as the design-system ratchet asks).
const TEST_ACCENT = `${String.fromCharCode(35)}3366cc`;
const APPEARANCE_VIEW = {
  overrides: {
    displayName: 'My Hall', loginTitle: null, loginSubtitle: null,
    defaultTheme: 'relay-light', accentColor: TEST_ACCENT, description: null,
    links: [], teamMarkdown: null,
  },
  effective: {
    displayName: 'My Hall', loginTitle: 'Welcome to RelayHall',
    loginSubtitle: 'Your governed work hub', defaultTheme: 'relay-light',
    accentColor: TEST_ACCENT, description: '', links: [], teamMarkdown: '',
  },
  assets: {}, updatedAt: '2026-08-12T12:00:00.000Z',
};
vi.mock('../services/appearance', () => ({
  APPEARANCE_LINK_KINDS: ['support', 'contact', 'privacy', 'status', 'custom'],
  loadAppearance: async () => APPEARANCE_VIEW,
  saveAppearance: async () => APPEARANCE_VIEW,
  resetAppearance: async () => APPEARANCE_VIEW,
  listAppearanceVersions: async () => [],
  revertAppearance: async () => APPEARANCE_VIEW,
  uploadAppearanceAsset: async () => ({ id: 'a', kind: 'logo' }),
}));
const fetched: string[] = [];
vi.mock('../utils/auth', () => ({
  auth: { getToken: () => 't', clearToken: () => {}, isAuthenticated: () => true },
  authenticatedFetch: vi.fn(async (url: string) => {
    fetched.push(String(url));
    return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
  }),
}));

import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import { adminNavEntries, type AdminPageId } from '../config/adminNavigation';
import { SETTINGS_ROUTE_ALIASES } from '../config/settingsRouteAliases';
import { SettingsRouteAlias } from './SettingsPage';
import { RouteUnavailablePage } from './RouteUnavailablePage';
import { PrincipalsPage } from './PrincipalsPage';
import { GrantsPage } from './GrantsPage';
import { ServicesPage } from './ServicesPage';
import { AppearancePage } from './AppearancePage';
import { DirectoryPage } from './DirectoryPage';
import { GroupsPage } from './GroupsPage';
import { AccessReviewPage } from './AccessReviewPage';
import { AccessMapPage } from './AccessMapPage';
import { AdminPluginsPage } from './AdminPluginsPage';
import { AdminToolsPage } from './AdminToolsPage';
import { KnowledgeDigestionAdminPage } from './KnowledgeDigestionAdminPage';

/** The same element per id as `ADMIN_PAGES` in App.tsx. */
const PAGES: Record<AdminPageId, ReactNode> = {
  identities: <PrincipalsPage />,
  groups: <GroupsPage />,
  directory: <DirectoryPage />,
  'access-review': <AccessReviewPage />,
  'access-map': <AccessMapPage />,
  'access-grants': <GrantsPage />,
  services: <ServicesPage />,
  tools: <AdminToolsPage />,
  plugins: <AdminPluginsPage />,
  appearance: <AppearancePage />,
  digestion: <KnowledgeDigestionAdminPage />,
  forge: null,
};

type Who = { me: unknown; scopes: string[] | null; settingsSurfaces: unknown };
const ROOT: Who = { me: DIRECTORY[0], scopes: ['root'], settingsSurfaces: null };
const OPERATOR_CONCEALED: Who = {
  me: { id: 'p-op', handle: 'olga', role: 'operator' },
  scopes: ['principals:read', 'principals:admin', 'services:read', 'tasks:read'],
  settingsSurfaces: [
    { key: 'settings.identities', visible: false },
    { key: 'settings.access-grants', visible: false },
    { key: 'settings.appearance', visible: false },
  ],
};
const OPERATOR_UNANSWERED: Who = { ...OPERATOR_CONCEALED, settingsSurfaces: null };
const MEMBER: Who = { me: { id: 'p-member', handle: 'tessa', role: 'viewer' }, scopes: ['principals:read', 'tasks:read'], settingsSurfaces: null };

function session(who: Who) {
  useMyPrincipal.mockReturnValue({ ...who, loading: false, failed: false, reload: () => {} });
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
  for (let i = 0; i < 8; i += 1) await act(async () => { await Promise.resolve(); });
}

async function htmlAt(path: string): Promise<string> {
  const view = renderApp(path);
  await settle();
  const html = view.container.innerHTML;
  cleanup();
  return html;
}

const label = (id: string) => adminNavEntries.find((entry) => entry.id === id)!.label;

afterEach(() => { cleanup(); vi.clearAllMocks(); fetched.length = 0; });

describe('the Identities page gate is not weakened (design 5.1 rule 7; S3 adds its panel guard)', () => {
  const PATHS = [
    '/admin/identities',
    `/admin/identities?identity=${TESSA}`,
    '/admin/identities?identity=not-a-real-id',
    `/settings/principals?identity=${TESSA}`,
    `/principals?identity=${TESSA}`,
    '/settings/principals',
    '/principals',
  ];
  // Card 94e78d19 (slice ADM-S3): an operator now reaches the page for Roles
  // and Set password, and the directory part is behind its own guard; the
  // operator cases moved to `AdminAccessSplitS3.test.tsx` (design 7.1 S3, B1).
  test.each([
    ['a principals:read member', MEMBER],
  ] as const)('%s meets the unknown-path page on every spelling, ?identity= included', async (_label, who) => {
    session(who);
    const unknown = await htmlAt('/nowhere-at-all');
    expect(unknown).toContain('route-unavailable');
    for (const path of PATHS) {
      session(who);
      const view = renderApp(path);
      await settle();
      expect(screen.queryByRole('heading', { name: 'Identities' }), path).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 1, name: 'tessa' }), path).not.toBeInTheDocument();
      for (const heading of ['Credentials', 'Grants held', 'Warrants', 'Recent audit']) {
        expect(screen.queryByRole('heading', { name: heading }), `${path} ${heading}`).not.toBeInTheDocument();
      }
      expect(screen.queryByRole('button', { name: 'Create identity' }), path).not.toBeInTheDocument();
      expect(screen.queryByText('That identity is not in the directory this session can read.'), path).not.toBeInTheDocument();
      expect(view.container.innerHTML, path).toBe(unknown);
      cleanup();
    }
    // The page never mounted, so the directory was never asked for.
    expect(usePrincipals).not.toHaveBeenCalled();
  });

  test('root sees the directory, Create identity and, on ?identity=, the detail view', async () => {
    session(ROOT);
    renderApp('/admin/identities');
    expect(await screen.findByRole('heading', { level: 1, name: 'Identities' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create identity' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open tessa' })).toHaveAttribute('href', `/admin/identities?identity=${TESSA}`);
    cleanup();

    for (const path of [`/admin/identities?identity=${TESSA}`, `/settings/principals?identity=${TESSA}`, `/principals?identity=${TESSA}`]) {
      session(ROOT);
      renderApp(path);
      expect(await screen.findByRole('heading', { level: 1, name: 'tessa' }), path).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Credentials' }), path).toBeInTheDocument();
      cleanup();
    }

    session(ROOT);
    renderApp('/admin/identities?identity=not-a-real-id');
    expect(await screen.findByText('That identity is not in the directory this session can read.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Identities' })).toHaveAttribute('href', '/admin/identities');
  });

  test('a session the catalogue answers visible for still sees it, as it did in Settings', async () => {
    session({ ...MEMBER, settingsSurfaces: [{ key: 'settings.identities', visible: true }] });
    renderApp('/admin/identities');
    expect(await screen.findByRole('heading', { level: 1, name: 'Identities' })).toBeInTheDocument();
  });
});

describe('each moved page shows to exactly the sessions it showed to before (design 7.1 S2)', () => {
  const MOVED = [
    ['identities', '/admin/identities'],
    ['access-grants', '/admin/access'],
    ['services', '/admin/services'],
    ['appearance', '/admin/appearance'],
  ] as const;

  test.each(MOVED)('root: %s at %s renders inside the frame, its heading equal to its menu label', async (id, path) => {
    session(ROOT);
    renderApp(path);
    expect(await screen.findByRole('heading', { level: 1, name: label(id) })).toBeInTheDocument();
    const menu = screen.getByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: new RegExp(`^${label(id)}`) })).toHaveAttribute('aria-current', 'page');
  });

  test.each([
    ['a principals:read member', MEMBER],
  ] as const)('%s: none of the four, each the unknown-path page', async (_label, who) => {
    session(who);
    const unknown = await htmlAt('/nowhere-at-all');
    for (const [, path] of MOVED) {
      session(who);
      expect(await htmlAt(path), path).toBe(unknown);
    }
  });

  // Card 94e78d19 (slice ADM-S3): Identities admits an operator for Roles and
  // Set password (design 5.1 table); the other three are still not its pages.
  test.each([
    ['an operator, concealed', OPERATOR_CONCEALED],
    ['an operator, unanswered', OPERATOR_UNANSWERED],
  ] as const)('%s: none of the other three, each the unknown-path page', async (_label, who) => {
    session(who);
    const unknown = await htmlAt('/nowhere-at-all');
    for (const [id, path] of MOVED) {
      if (id === 'identities') continue;
      session(who);
      expect(await htmlAt(path), path).toBe(unknown);
    }
  });

  test('a catalogue answer opens a keyed page to a non-root session, as it opened the Settings entry', async () => {
    session({ ...MEMBER, settingsSurfaces: [{ key: 'settings.appearance', visible: true }] });
    renderApp('/admin/appearance');
    // The page itself still refuses a non-root session (design K9, kept as it is).
    expect(await screen.findByRole('heading', { level: 1, name: 'Appearance' })).toBeInTheDocument();
    cleanup();
    session({ ...MEMBER, settingsSurfaces: [{ key: 'settings.access-grants', visible: true }] });
    renderApp('/admin/access');
    await settle();
    expect(screen.queryByRole('navigation', { name: 'Administration sections' })).toBeInTheDocument();
  });
});

describe('every old path resolves, with the query and the fragment (design section 4)', () => {
  test.each([
    ['/settings/principals', '/admin/identities'],
    ['/principals', '/admin/identities'],
    ['/settings/access', '/admin/access'],
    ['/settings/appearance', '/admin/appearance'],
    ['/appearance', '/admin/appearance'],
    ['/settings/services', '/admin/services'],
  ])('%s lands on %s', (from, to) => {
    session(ROOT);
    render(
      <MemoryRouter initialEntries={[`${from}?identity=x&fulfils=y&connector=relaybrain#row`]}>
        <Routes>
          {SETTINGS_ROUTE_ALIASES.map((alias) => (
            <Route key={alias.from} path={alias.from} element={<SettingsRouteAlias alias={alias} />} />
          ))}
          <Route path="/admin/*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('where').textContent).toBe(`${to}?identity=x&fulfils=y&connector=relaybrain#row`);
  });
});
