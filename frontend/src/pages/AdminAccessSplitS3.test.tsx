// @vitest-environment jsdom
/**
 * THE ACCESS MANAGER, SPLIT (card 94e78d19, slice ADM-S3; design "One
 * Administration area" v3, ratified E988 with Q-A option C; sections 3.2, 4,
 * 5.1 rule 7, 5.2 and 7.1 S3).
 *
 * WHAT THESE PIN.
 *
 *  1. THE B1 GUARD, `identitiesDirectoryVisible` (design 7.1 S3). Identities
 *     admits an operator for Roles and Set password, and the WHOLE directory
 *     part stays behind its own guard: the list, its count and request-change
 *     button, the intro, the table, Create identity and its wizard, and the
 *     `?identity=<id>` detail view in its found and not-found states. Root sees
 *     all of it. With `settingsSurfaces: null` the fallback is root, so an
 *     operator still sees none of it. The two-mutation proof (list branch,
 *     detail branch) is in the slice evidence.
 *  2. A STORED APPROVAL LINK (`/dashboard/settings/access-manager?approval=<id>`)
 *     opens that approval's drawer in the hub, for a pending AND a decided one
 *     (the hub's default status is pending). Any other visit lands on Agents
 *     and warrants, with the moved box for a session the Administration link
 *     is shown to, and nothing for a member.
 *  3. THE HUB LISTS EVERY ITEM THE OLD MOUNT LISTED, for root, an operator and
 *     a member, at both of the old mount's filters (design F19, K7). The board
 *     itself is pinned the same way, against PostgreSQL, by approvalsHubLive
 *     ("the hub lists exactly the ids the default list does, for every
 *     session").
 *  4. A MEMBER (Q-A C) has only personal pages in Settings, Agents and warrants
 *     among them, and the Group-roles pointer when it holds principals:read.
 *  5. ACCESS REVIEW and the DIRECTORY editors are root-only, as their panels
 *     were in the Access manager.
 *  6. A FAILED IDENTITY READ (review R1 N1) shows the Settings-style failure
 *     with a retry on every path under `/admin`, and still mounts no page.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
// The wizard is a marker here, so "no CreateIdentityWizard in the DOM" is a
// statement about the page's mount and not about the wizard's own markup.
vi.mock('../components/identity/CreateIdentityWizard', () => ({
  CreateIdentityWizard: () => <div data-testid="create-identity-wizard" />,
}));

function approval(id: string, status: string, handle: string, title: string) {
  return {
    id, status, requesterPrincipalId: `p-${handle}`, requesterHandle: handle,
    targetTaskId: `t-${id}`, targetTaskTitle: title, requestedScopes: ['tasks:read'],
    requestedRules: [], approvedScopes: null, lapseReason: null, denialReason: status === 'denied' ? 'too broad' : null,
    requestedAt: '2026-11-20T10:00:00.000Z', pendingExpiresAt: '2026-11-27T10:00:00.000Z', collectExpiresAt: null,
  };
}
const PENDING_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DECIDED_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const APPROVALS = [
  approval(PENDING_ID, 'pending', 'conn-alpha', 'Fix the flux'),
  approval('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'pending', 'conn-beta', 'Tune the relay'),
  approval(DECIDED_ID, 'denied', 'conn-gamma', 'Old request'),
  approval('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'approved', 'conn-delta', 'Ship the report'),
];
const EVENTS = (id: string) => [
  { id: 2, occurredAt: '2026-11-20T12:00:00.000Z', approvalId: id, action: 'approval.denied', actorPrincipalId: 'p-root', actorHandle: 'root', metadata: {} },
  { id: 1, occurredAt: '2026-11-20T10:00:00.000Z', approvalId: id, action: 'approval.requested', actorPrincipalId: 'p-x', actorHandle: 'conn', metadata: {} },
];
/** What the board's self-scope arm lets each session list (the server decides; this is its answer). */
let visibleApprovals: typeof APPROVALS = APPROVALS;

const fetched: string[] = [];
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
vi.mock('../utils/auth', () => ({
  auth: { getToken: () => 't', clearToken: () => {}, isAuthenticated: () => true },
  authenticatedFetch: vi.fn(async (url: string) => {
    const text = String(url);
    fetched.push(text);
    const item = text.match(/\/approvals\/([^/?]+)$/);
    if (item) {
      const found = visibleApprovals.find((candidate) => candidate.id === decodeURIComponent(item[1]));
      return found ? reply(200, { success: true, approval: found, events: EVENTS(found.id) })
        : reply(404, { error: 'Not Found', code: 'APPROVAL_NOT_FOUND', message: 'No such approval' });
    }
    if (/\/approvals(\?|$)/.test(text)) {
      const status = new URL(text, 'http://board.test').searchParams.get('status');
      const listed = visibleApprovals.filter((candidate) => (status === 'pending' ? candidate.status === 'pending'
        : status === 'decided' ? candidate.status !== 'pending' : true));
      return reply(200, { success: true, approvals: listed });
    }
    return reply(404, { error: 'Not Found' });
  }),
}));

import { AdminOverview, AdminShell } from './AdminPage';
import { AdminUnavailable, adminChildRoutes } from '../config/adminRoutes';
import { type AdminPageId } from '../config/adminNavigation';
import { visibleSettingsGroups } from '../config/settingsNavigation';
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
import { AgentsAndWarrantsPage } from './AccessManagerPage';
import { ApprovalsPage } from './ApprovalsPage';
import { AccessManagerQueueMount } from '../components/approvals/__fixtures__/accessManagerQueueMount';

/** The same element per id as `ADMIN_PAGES` in App.tsx. */
const PAGES: Record<AdminPageId, ReactNode> = {
  identities: <PrincipalsPage />,
  groups: <GroupsPage />,
  directory: <DirectoryPage />,
  'access-grants': <GrantsPage />,
  'access-review': <AccessReviewPage />,
  'access-map': <AccessMapPage />,
  services: <ServicesPage />,
  tools: <AdminToolsPage />,
  plugins: <AdminPluginsPage />,
  appearance: <AppearancePage />,
  digestion: <KnowledgeDigestionAdminPage />,
  forge: null,
};

type Who = { me: unknown; scopes: string[] | null; settingsSurfaces: unknown };
const ROOT: Who = { me: { ...DIRECTORY[0], role: 'admin' }, scopes: ['root'], settingsSurfaces: [{ key: 'settings.identities', visible: true }] };
const ROOT_UNANSWERED: Who = { ...ROOT, settingsSurfaces: null };
/** Design 7.1 S3: role operator, no root, `settings.identities` answered `visible: false`. */
const OPERATOR: Who = {
  me: { id: 'p-op', handle: 'olga', role: 'operator' },
  scopes: ['principals:read', 'principals:admin', 'services:read', 'tasks:read'],
  settingsSurfaces: [
    { key: 'settings.identities', visible: false },
    { key: 'settings.access-grants', visible: false },
    { key: 'settings.appearance', visible: false },
    { key: 'settings.access-manager', visible: true },
  ],
};
const OPERATOR_UNANSWERED: Who = { ...OPERATOR, settingsSurfaces: null };
const MEMBER: Who = { me: { id: 'p-member', handle: 'tessa', role: 'viewer' }, scopes: ['principals:read', 'tasks:read'], settingsSurfaces: null };
const PLAIN_MEMBER: Who = { me: { id: 'p-plain', handle: 'pat', role: 'user' }, scopes: ['tasks:read'], settingsSurfaces: null };

function session(who: Who, extra: Record<string, unknown> = {}) {
  useMyPrincipal.mockReturnValue({ ...who, loading: false, failed: false, reload: () => {}, ...extra });
}

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

/** The App.tsx route table for the shell, the aliases, the hub, Agents and warrants and the catch-all. */
function renderApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
          {adminChildRoutes((entry) => PAGES[entry.id])}
          <Route path="*" element={<AdminUnavailable />} />
        </Route>
        <Route path="/approvals" element={<><ApprovalsPage /><Where /></>} />
        <Route path="/settings/agents" element={<><AgentsAndWarrantsPage /><Where /></>} />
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

const DIRECTORY_HEADINGS = ['Credentials', 'Grants held', 'Warrants', 'Recent audit'];

/** Nothing of the directory part: list, count, request-change, intro, table, Create identity, wizard. */
function expectNoDirectoryList(container: HTMLElement, label: string) {
  expect(screen.queryByRole('link', { name: 'Open tessa' }), label).not.toBeInTheDocument();
  expect(screen.queryByRole('table', { name: 'Accounts' }), label).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Search principals' }), label).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create identity' }), label).not.toBeInTheDocument();
  expect(screen.queryByTestId('create-identity-wizard'), label).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Request a change' }), label).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Disable' }), label).not.toBeInTheDocument();
  expect(container.querySelector('.principals-count'), label).toBeNull();
  expect(container.querySelector('.principals-intro'), label).toBeNull();
}

/** Nothing of the `?identity=` detail view, found or not found. */
function expectNoDetail(container: HTMLElement, label: string) {
  expect(screen.queryByRole('heading', { level: 1, name: 'tessa' }), label).not.toBeInTheDocument();
  for (const heading of DIRECTORY_HEADINGS) {
    expect(screen.queryByRole('heading', { name: heading }), `${label} ${heading}`).not.toBeInTheDocument();
  }
  expect(screen.queryByText('That identity is not in the directory this session can read.'), label).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Back to Identities' }), label).not.toBeInTheDocument();
  expect(container.querySelector('.principals-count'), label).toBeNull();
  expect(screen.queryByRole('button', { name: 'Request a change' }), label).not.toBeInTheDocument();
}

afterEach(() => { cleanup(); vi.clearAllMocks(); fetched.length = 0; visibleApprovals = APPROVALS; });

describe('B1: identitiesDirectoryVisible guards the whole directory part of Identities (design 7.1 S3)', () => {
  test.each([
    ['answered visible:false', OPERATOR],
    ['settingsSurfaces: null (the canManage fallback is false)', OPERATOR_UNANSWERED],
  ] as const)('an operator, %s, sees Roles and Set password and none of the list, count, request-change or Create identity', async (_label, who) => {
    session(who);
    const view = renderApp('/admin/identities');
    expect(await screen.findByRole('heading', { level: 1, name: 'Identities' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Passwords/ })).toBeInTheDocument();
    expectNoDirectoryList(view.container, 'operator list');
  });

  test.each([
    ['answered visible:false', OPERATOR],
    ['settingsSurfaces: null (the canManage fallback is false)', OPERATOR_UNANSWERED],
  ] as const)('an operator, %s, gets no ?identity= detail view and no not-found state', async (_label, who) => {
    for (const path of [`/admin/identities?identity=${TESSA}`, '/admin/identities?identity=not-a-real-id',
      `/settings/principals?identity=${TESSA}`, `/principals?identity=${TESSA}`]) {
      session(who);
      const view = renderApp(path);
      expect(await screen.findByRole('heading', { name: /^Roles$/ }), path).toBeInTheDocument();
      expectNoDetail(view.container, path);
      expectNoDirectoryList(view.container, path);
      cleanup();
    }
  });

  test.each([
    ['answered visible', ROOT],
    ['settingsSurfaces: null (the canManage fallback is true)', ROOT_UNANSWERED],
  ] as const)('root, %s, sees the list, Create identity and its wizard, Roles, Set password and, on ?identity=, the detail view', async (_label, who) => {
    session(who);
    const view = renderApp('/admin/identities');
    expect(await screen.findByRole('link', { name: 'Open tessa' })).toHaveAttribute('href', `/admin/identities?identity=${TESSA}`);
    expect(view.container.querySelector('.principals-count')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Request a change' })).toBeInTheDocument();
    expect(screen.queryByTestId('create-identity-wizard')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Create identity' }));
    expect(screen.getByTestId('create-identity-wizard')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Roles & passwords' }));
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Passwords/ })).toBeInTheDocument();
    cleanup();

    session(who);
    renderApp(`/admin/identities?identity=${TESSA}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'tessa' })).toBeInTheDocument();
    for (const heading of DIRECTORY_HEADINGS) expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    cleanup();

    session(who);
    renderApp('/admin/identities?identity=not-a-real-id');
    expect(await screen.findByText('That identity is not in the directory this session can read.')).toBeInTheDocument();
  });

  /**
   * Review R1 N3 (carried to slice ADM-S4): the role acts' OWN gate. Roles and
   * Set password mount behind `mayChangeRoles`, not behind the page guard and
   * not behind the directory's answer. A session the catalogue shows the
   * directory to, holding no role-act role, sees the directory and neither
   * panel; the board would refuse its role change anyway, so this pins what
   * the dashboard offers. The mutation proof (the gate removed) is in the
   * slice evidence.
   */
  test('a non-issuer shown the directory by its answer sees the list, and neither Roles nor Set password (R1 N3)', async () => {
    const editor: Who = {
      me: { id: 'p-ed', handle: 'eli', role: 'editor' },
      scopes: ['principals:read', 'services:read', 'tasks:read'],
      settingsSurfaces: [{ key: 'settings.identities', visible: true }],
    };
    session(editor);
    renderApp('/admin/identities');
    expect(await screen.findByRole('link', { name: 'Open tessa' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Roles & passwords' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Roles$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Passwords/ })).not.toBeInTheDocument();
    cleanup();

    // Not vacuous: the same answer with a role-act role offers the Roles & passwords tab.
    session({ ...editor, me: { id: 'p-op2', handle: 'oli', role: 'operator' } });
    renderApp('/admin/identities');
    expect(await screen.findByRole('link', { name: 'Open tessa' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Roles & passwords' }));
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Passwords/ })).toBeInTheDocument();
  });

  test('root answered settings.identities visible:false keeps Roles and Set password and gets no directory (R1 N1)', async () => {
    session({ ...ROOT, settingsSurfaces: [{ key: 'settings.identities', visible: false }] });
    const view = renderApp('/admin/identities');
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
    expectNoDirectoryList(view.container, 'root answered false');
  });

  test('a member below the floor still meets the unknown-path page, as in slice S2', async () => {
    session(MEMBER);
    const unknown = await htmlAt('/nowhere-at-all');
    session(MEMBER);
    expect(await htmlAt('/admin/identities')).toBe(unknown);
  });
});

describe('a stored approval link opens the item in the hub (design section 4, 7.1 S3)', () => {
  test.each([
    ['a pending approval', PENDING_ID, 'conn-alpha'],
    ['an already decided (denied) approval', DECIDED_ID, 'conn-gamma'],
  ])('%s: the drawer opens on its history', async (_label, id) => {
    session(ROOT);
    renderApp(`/settings/access-manager?approval=${id}#note`);
    const drawer = await screen.findByRole('dialog', { name: 'Approval history' });
    expect(await within(drawer).findByText('Who did what')).toBeInTheDocument();
    expect(fetched.some((url) => url.endsWith(`/approvals/${id}`))).toBe(true);
    expect(screen.getByTestId('where').textContent).toBe(`/approvals?approval=${id}#note`);
  });

  test('any other visit lands on Agents and warrants, query and fragment kept', async () => {
    session(MEMBER);
    renderApp('/settings/access-manager?tab=x#warrants');
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents and warrants' })).toBeInTheDocument();
    expect(screen.getByTestId('where').textContent).toBe('/settings/agents?tab=x#warrants');
  });
});

describe('the moved box (design section 4 rule 4)', () => {
  const BOX = 'Administration panels moved to Administration.';

  test.each([['root', ROOT], ['an operator', OPERATOR]] as const)('%s who arrives through the old link sees it once', async (_label, who) => {
    session(who);
    renderApp('/settings/access-manager');
    expect(await screen.findByText(BOX, { exact: false })).toBeInTheDocument();
    expect(screen.getAllByText(BOX, { exact: false })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Open Administration' })).toHaveAttribute('href', '/admin');
    // Router state, never a query marker.
    expect(screen.getByTestId('where').textContent).toBe('/settings/agents');
  });

  test.each([['a principals:read member', MEMBER], ['a member without it', PLAIN_MEMBER]] as const)('%s is never shown it', async (_label, who) => {
    session(who);
    renderApp('/settings/access-manager');
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents and warrants' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByText(BOX, { exact: false })).not.toBeInTheDocument();
  });

  test('a direct visit to Agents and warrants shows no box, even to root', async () => {
    session(ROOT);
    renderApp('/settings/agents');
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents and warrants' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByText(BOX, { exact: false })).not.toBeInTheDocument();
  });
});

describe('the hub lists every item the old Access manager mount listed (design F19, K7)', () => {
  const titles = (root: HTMLElement) => [...root.querySelectorAll('.axm-item-title')].map((node) => node.textContent ?? '');

  async function oldMount(filter: 'pending' | 'all'): Promise<string[]> {
    const view = render(<MemoryRouter initialEntries={['/settings/access-manager']}><AccessManagerQueueMount /></MemoryRouter>);
    await screen.findByRole('heading', { name: /Pending approvals/ });
    if (filter === 'all') {
      const queue = screen.getByRole('region', { name: /Pending approvals/ });
      await userEvent.selectOptions(within(queue).getByRole('combobox'), 'all');
    }
    await settle();
    const listed = titles(view.container);
    cleanup();
    return listed;
  }

  async function hub(filter: 'pending' | 'all'): Promise<string[]> {
    const view = render(<MemoryRouter initialEntries={[filter === 'all' ? '/approvals?status=all' : '/approvals']}><ApprovalsPage /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Approvals' });
    await settle();
    const listed = titles(view.container);
    cleanup();
    return listed;
  }

  test.each([
    ['root', ROOT, APPROVALS],
    ['an operator', OPERATOR, APPROVALS],
    ['a member, self-scoped to its own requests', MEMBER, APPROVALS.filter((item) => ['conn-beta', 'conn-gamma'].includes(item.requesterHandle))],
  ] as const)('%s, at the old mount\'s pending and all filters', async (_label, who, visible) => {
    for (const filter of ['pending', 'all'] as const) {
      session(who);
      visibleApprovals = [...visible];
      const before = await oldMount(filter);
      session(who);
      const after = await hub(filter);
      // Not vacuous: the old mount listed something for this session.
      expect(before.length, filter).toBeGreaterThan(0);
      for (const title of before) expect(after, `${filter}: ${title}`).toContain(title);
    }
  });
});

describe('a member keeps only personal Settings, plus the Group-roles pointer (Q-A C, design 5.2)', () => {
  test('Settings lists Preferences, My connections, Plugin settings and Agents and warrants, and nothing administrative', () => {
    for (const canManage of [false, true]) {
      const labels = visibleSettingsGroups({ surfaces: null, canManage }).flatMap(({ items }) => items.map((item) => item.label));
      expect(labels).toEqual(['Preferences', 'My connections', 'Plugin settings', 'Agents and warrants']);
    }
  });

  test.each([
    ['a principals:read member below the floor', MEMBER, true],
    ['a member without principals:read', PLAIN_MEMBER, false],
    ['an operator (at the floor: Groups is in its menu)', OPERATOR, false],
    ['root', ROOT, false],
  ] as const)('%s: pointer %s', async (_label, who, shown) => {
    session(who);
    renderApp('/settings/agents');
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents and warrants' })).toBeInTheDocument();
    const pointer = screen.queryByRole('link', { name: 'Groups' });
    if (shown) expect(pointer).toHaveAttribute('href', '/admin/groups');
    else expect(pointer).not.toBeInTheDocument();
    for (const moved of [/^Roles$/, /Granted-access inventory/, /Remediation queues/, /Pending approvals/, /Group roles/]) {
      expect(screen.queryByRole('heading', { name: moved }), String(moved)).not.toBeInTheDocument();
    }
  });

  test('the member reaches Groups by that link, read-only, with the Group roles panel', async () => {
    session(MEMBER);
    renderApp('/admin/groups');
    expect(await screen.findByRole('heading', { level: 1, name: 'Groups' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /Group roles/ })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Administration sections' })).not.toBeInTheDocument();
  });
});

describe('Access review and the Directory editors are root-only, as in the Access manager', () => {
  test('root sees Access review in the menu and on its page', async () => {
    session(ROOT);
    renderApp('/admin/access-review');
    expect(await screen.findByRole('heading', { level: 1, name: 'Access review' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Granted-access inventory/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Remediation queues/ })).toBeInTheDocument();
    const menu = screen.getByRole('navigation', { name: 'Administration sections' });
    expect(within(menu).getByRole('link', { name: /^Access review/ })).toHaveAttribute('aria-current', 'page');
  });

  test.each([['an operator', OPERATOR], ['a member', MEMBER]] as const)('%s meets the unknown-path page there', async (_label, who) => {
    session(who);
    const unknown = await htmlAt('/nowhere-at-all');
    session(who);
    expect(await htmlAt('/admin/access-review')).toBe(unknown);
  });

  test('root edits Identity providers and Directory bindings on Directory; an operator sees neither', async () => {
    session(ROOT);
    renderApp('/admin/directory');
    expect(await screen.findByRole('heading', { level: 1, name: 'Directory' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /Group directory bindings/ })).toBeInTheDocument();
    expect(document.getElementById('axm-idp-heading')).not.toBeNull();
    cleanup();
    session(OPERATOR);
    renderApp('/admin/directory');
    expect(await screen.findByRole('heading', { level: 1, name: 'Directory' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByRole('heading', { name: /Group directory bindings/ })).not.toBeInTheDocument();
    expect(document.getElementById('axm-idp-heading')).toBeNull();
  });
});

describe('a failed identity read (review R1 N1): the Settings-style failure, still closed', () => {
  test('every path under /admin renders the same failure with a retry, and no page', async () => {
    const reload = vi.fn();
    const html: string[] = [];
    for (const path of ['/admin', '/admin/identities', '/admin/access-review', '/admin/nowhere']) {
      session({ me: null, scopes: undefined as unknown as null, settingsSurfaces: undefined }, { failed: true, reload });
      const view = renderApp(path);
      await settle();
      expect(screen.getByRole('heading', { level: 1, name: 'Administration' }), path).toBeInTheDocument();
      expect(screen.getByText(/Administration could not be loaded/), path).toBeInTheDocument();
      expect(screen.queryByRole('navigation', { name: 'Administration sections' }), path).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /^Roles$/ }), path).not.toBeInTheDocument();
      expect(view.container.querySelector('.route-unavailable'), path).toBeNull();
      html.push(view.container.innerHTML);
      if (path === '/admin/identities') {
        await userEvent.click(screen.getByRole('button', { name: /Retry/ }));
        expect(reload).toHaveBeenCalled();
      }
      cleanup();
    }
    expect(new Set(html).size).toBe(1);
    // Outside the shell the unknown-path page is unchanged.
    session({ me: null, scopes: undefined as unknown as null, settingsSurfaces: undefined }, { failed: true, reload });
    expect(await htmlAt('/nowhere-at-all')).toContain('route-unavailable');
  });
});
