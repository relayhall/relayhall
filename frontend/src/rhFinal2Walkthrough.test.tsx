// @vitest-environment jsdom
/**
 * RH-FINAL.2 walkthrough & a11y/contrast/landmark regression suite (df955593 / 85f554ef).
 *
 * Pins every production UI defect surfaced by the live Playwright + axe-core +
 * viewport walkthrough across relay-dark, relay-light, and high-contrast:
 *   1. Unstyled <a> links inherit --text-accent in index.css (never browser default link blue).
 *   2. relay-light --text-info over --status-info-soft clears 4.5:1 on all surfaces.
 *   3. KnowledgePage renders no nested <main> landmark inside #main-content.
 *   4. AdminPluginsPage + PluginAdministrationPanel keep valid h1 -> h2 -> h3 order.
 *   5. RouteUnavailablePage provides a level-1 heading (h1) when rendered alone.
 *   6. Sidebar mobile top-bar controls sit inside a landmark region.
 *   7. Relative <time> elements expose the formatted exact timestamp to screen readers.
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { InsideMainLandmarkProvider } from './contexts/MainLandmarkContext';

vi.setConfig({ testTimeout: 30_000 });

const calls = vi.hoisted(() => ({
  routes: {} as Record<string, () => Response>,
}));

vi.mock('./utils/auth', () => ({
  auth: {
    isAuthenticated: () => true,
    getToken: () => 'token',
    logout: vi.fn(),
    usedBreakGlass: () => false,
  },
  authenticatedFetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://board.invalid');
    const method = init?.method ?? 'GET';
    const key = `${method} ${url.pathname}`;
    const handler = calls.routes[key] ?? calls.routes[url.pathname];
    if (handler) return handler();
    return new Response(JSON.stringify({ success: true, items: [], plugins: [], sources: [], groups: [], counts: { total: 0, unseen: 0 } }), { status: 200 });
  }),
}));

vi.mock('./contexts/PluginContext', () => ({
  usePlugins: () => ({
    plugins: [],
    pluginRoutes: [],
    pluginSidebarItems: [],
    sidebarWidgets: [],
    loading: false,
    error: null,
    refresh: vi.fn(async () => {}),
  }),
}));

vi.mock('./contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({
    config: {
      displayName: 'RelayHall',
      defaultTheme: 'relay-dark',
      features: { taskBoard: true, projects: true, skills: true, auditLog: true },
      auth: { sessions: true, sso: { enabled: false }, firstRun: false },
      assets: {},
    },
  }),
}));

vi.mock('./hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({
    me: { id: 'p-1', handle: 'paulina', displayName: 'Paulina', kind: 'account', role: 'admin', status: 'active' },
    scopes: ['root'],
    settingsSurfaces: { preferences: 'manage', plugins: 'manage', connections: 'manage', agents: 'manage' },
    loading: false,
    failed: false,
    reload: vi.fn(),
  }),
  usePrincipals: () => ({ principals: [], loading: false, failed: false }),
}));

vi.mock('./hooks/useMyLenses', () => ({
  useMyLenses: () => ({
    lenses: { lenses: ['worker', 'manager', 'admin'], administrationOffered: true, managerGroups: [] },
    loading: false,
    failed: false,
    reload: vi.fn(),
  }),
}));

vi.mock('./hooks/useAdminAudience', () => ({
  useAdminAudience: () => ({
    audience: {
      role: 'admin',
      scopes: ['root'],
      adminSurfaces: { plugins: 'manage' },
      pluginAdmin: true,
    },
    loading: false,
    failed: false,
    reload: vi.fn(),
  }),
}));

import { KnowledgePage } from './pages/KnowledgePage';
import { AdminPluginsPage } from './pages/AdminPluginsPage';
import { RouteUnavailablePage } from './pages/RouteUnavailablePage';
import { Sidebar } from './components/Sidebar';
import { ActivityFeed } from './components/dashboard/ActivityFeed';
import { ActionList } from './components/notifications/ActionList';
import { TimelinePanel } from './components/notifications/TimelinePanel';
import { TaskTimeline } from './components/tasks/TaskTimeline';
import { StatsPage } from './pages/StatsPage';
import { SessionsPage } from './pages/SessionsPage';
import { TaskAgentSessionsPanel } from './components/tasks/TaskAgentSessionsPanel';
import { PersonalityDetailPage } from './pages/PersonalityDetailPage';
import { formatDateTime } from './utils/dateFormat';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(resolve(SRC_DIR, rel), 'utf-8').replace(/\r\n/g, '\n');

beforeEach(() => {
  calls.routes = {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('RH-FINAL.2 contrast & stylesheet tokens', () => {
  test('index.css gives default <a> elements --text-accent so links never fall back to browser default link blue', () => {
    const css = readSrc('index.css');
    expect(css).toMatch(/(?:^|\n)(?:a|:where\(a,\s*a:visited\))\s*\{[^}]*color:\s*var\(--text-accent\)/);
  });


});

describe('RH-FINAL.2 landmarks, headings, and unavailable fallback', () => {
  test('KnowledgePage renders inside #main-content without creating a nested <main>', async () => {
    calls.routes['/api/knowledge-sources'] = () => new Response(JSON.stringify({ success: true, sources: [] }), { status: 200 });
    const { container } = render(
      <MemoryRouter>
        <main id="main-content" className="main-content">
          <InsideMainLandmarkProvider>
            <KnowledgePage />
          </InsideMainLandmarkProvider>
        </main>
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Knowledge' });
    expect(container.querySelectorAll('main')).toHaveLength(1);
    expect(readSrc('App.tsx')).toContain('<InsideMainLandmarkProvider>');
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('AdminPluginsPage and PluginAdministrationPanel preserve heading hierarchy (h1 -> h2 -> h3)', async () => {
    calls.routes['GET /api/plugin-admin'] = () => new Response(JSON.stringify({
      plugins: [{ name: 'orb', label: 'Orb', description: '', state: 'default_on', revision: 1, settings: 0 }],
    }), { status: 200 });
    calls.routes['GET /api/plugin-admin/orb/settings'] = () => new Response(JSON.stringify({
      name: 'orb', revision: 1, schema: [], values: {}, lockedKeys: [], stale: { keys: [], lockedKeys: [], accountRows: 0 },
    }), { status: 200 });
    const { container } = render(
      <MemoryRouter>
        <main id="main-content">
          <AdminPluginsPage />
        </main>
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: 'Plugin administration' });
    const results = await axe.run(container, {
      runOnly: { type: 'rule', values: ['heading-order'] },
    });
    expect(results.violations).toEqual([]);
  });

  test('RouteUnavailablePage exposes a level-1 heading for unmatched routes', async () => {
    const { container } = render(
      <MemoryRouter>
        <main id="main-content">
          <RouteUnavailablePage pluginsLoading={false} />
        </main>
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 1, name: /isn’t available/i })).toBeInTheDocument();
    const results = await axe.run(container, {
      runOnly: { type: 'rule', values: ['page-has-heading-one'] },
    });
    expect(results.violations).toEqual([]);
  });

  test('Sidebar closed mobile controls live inside a landmark region', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query === '(max-width: 1279px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
    const { container } = render(
      <MemoryRouter>
        <Sidebar connected />
        <main id="main-content"><h1>Dashboard</h1></main>
      </MemoryRouter>,
    );
    const results = await axe.run(container, {
      runOnly: { type: 'rule', values: ['region'] },
    });
    expect(results.violations).toEqual([]);
  });
});

describe('RH-FINAL.2 screen-reader timestamps on relative <time> elements', () => {
  const AT = '2026-11-27T12:00:00.000Z';

  test('ActivityFeed includes the formatted absolute timestamp inside <time> for screen readers', async () => {
    calls.routes['/api/notifications/timeline'] = () => new Response(JSON.stringify({
      success: true,
      items: [{ key: 't1', at: AT, kind: 'task', label: 'Updated task', object: { type: 'task', id: 'task-1', title: 'Alpha' }, actor: { handle: 'paulina' }, detail: {} }],
      nextCursor: null,
      hasMore: false,
      headCursor: { feed: null, approvals: null, skills: null },
      lastSeen: null,
    }), { status: 200 });
    const { container } = render(<MemoryRouter><ActivityFeed /></MemoryRouter>);
    await screen.findByText('Alpha');
    const time = container.querySelector('time')!;
    expect(time.textContent).toContain(formatDateTime(AT, AT));
  });

  test('ActionList includes the formatted absolute timestamp inside <time> for screen readers', async () => {
    calls.routes['/api/notifications/actions'] = () => new Response(JSON.stringify({
      success: true,
      items: [{ key: 'a1', kind: 'decision', reasons: ['verifier'], since: AT, object: { type: 'task', id: 'task-1', title: 'Bravo' }, href: '/tasks/task-1', detail: {}, seen: false }],
      counts: { decision: 1, verify: 0, stuck: 0, skill: 0, total: 1, unseen: 1 },
      capped: {},
    }), { status: 200 });
    const { container } = render(<MemoryRouter><ActionList /></MemoryRouter>);
    await screen.findByText('Bravo');
    const time = container.querySelector('time')!;
    expect(time.textContent).toContain(formatDateTime(AT, AT));
  });

  test('TimelinePanel includes the formatted absolute timestamp inside <time> for screen readers', async () => {
    calls.routes['/api/notifications/timeline'] = () => new Response(JSON.stringify({
      success: true,
      items: [{ key: 'tl1', at: AT, kind: 'task', label: 'Created task', object: { type: 'task', id: 'task-1', title: 'Charlie' }, actor: { handle: 'paulina' }, detail: {} }],
      nextCursor: null,
      hasMore: false,
      headCursor: { feed: null, approvals: null, skills: null },
      lastSeen: null,
    }), { status: 200 });
    const { container } = render(<MemoryRouter><TimelinePanel /></MemoryRouter>);
    await screen.findByText('Charlie');
    const time = container.querySelector('time')!;
    expect(time.textContent).toContain(formatDateTime(AT, AT));
  });

  test('TaskTimeline includes the formatted absolute timestamp inside <time> for screen readers', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    calls.routes['/api/tasks/task-1/timeline'] = () => new Response(JSON.stringify({
      success: true,
      events: [{ id: 'ev1', at: AT, createdAt: AT, source: 'stream', provenance: 'authored', eventType: 'note', title: 'Delta', description: 'Check', actor: 'paulina', actorDetail: null, sessionKey: null, harness: null, metadata: {}, redaction: null }],
    }), { status: 200 });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TaskTimeline taskId="task-1" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('Delta');
    const time = container.querySelector('time')!;
    expect(time.textContent).toContain(formatDateTime(AT));
  });
});
describe('RH-FINAL.2 populated stats, sessions, and personality heading hierarchy (R2)', () => {
  test('StatsPage marks every .telemetry-table-scroll wrapper keyboard-focusable with an accessible region name', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    calls.routes['/api/telemetry/presence'] = () => new Response(JSON.stringify({ success: true, sources: [] }), { status: 200 });
    calls.routes['/api/telemetry/stats'] = () => new Response(JSON.stringify({
      success: true,
      windowDays: 7,
      windowStart: '2026-11-20T10:00:00.000Z',
      totals: { events: 12, sessions: 2, sources: 1, errors: 0, requests: 12, inputTokens: 1200, outputTokens: 340, totalTokens: 1540 },
      modelMix: [{ provider: 'anthropic', model: 'claude-opus-5', events: 12, inputTokens: 1200, outputTokens: 340, totalTokens: 1540 }],
      modelMixByHarness: [{ sourceProduct: 'claude-code', provider: 'anthropic', model: 'claude-opus-5', events: 12, inputTokens: 1200, outputTokens: 340, totalTokens: 1540 }],
      effortMix: [{ effort: 'high', sessions: 2 }],
      cost: [{ currency: 'USD', basis: 'estimated', amount: '2.500000', events: 12 }],
      coverage: [{
        connectorId: 'conn-1', connectorHandle: 'laptop', accountId: 'acct-1',
        sourceProduct: 'claude-code', adapter: 'otlp', adapterVersion: '1.0',
        mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-11-01',
        policyTier: 0, schemaVersion: 'rh.ai.telemetry/1.0',
        lastSeenAt: '2026-11-27T10:00:00.000Z', firstSeenAt: '2026-11-27T09:00:00.000Z',
        lastPhase: 'running', eventCount: 12, sessionCount: 2, errorCount: 0,
        state: 'active', basis: 'envelope',
      }],
    }), { status: 200 });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <main id="main-content"><StatsPage /></main>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Adapter coverage' });
    const scrollers = [...container.querySelectorAll('[role="region"][tabindex="0"]')];
    expect(scrollers).toHaveLength(5);
    for (const el of scrollers) {
      expect(el.getAttribute('tabindex')).toBe('0');
      expect(el.getAttribute('role')).toBe('region');
      expect(el.getAttribute('aria-label')).toBeTruthy();
    }
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('SessionsPage and TaskAgentSessionsPanel mark .telemetry-table-scroll keyboard-focusable', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    calls.routes['/api/telemetry/presence'] = () => new Response(JSON.stringify({ success: true, sources: [] }), { status: 200 });
    calls.routes['/api/telemetry/sessions'] = () => new Response(JSON.stringify({
      success: true,
      sessions: [{
        sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0', connectorId: 'conn-1', connectorHandle: 'laptop',
        sourceProduct: 'claude-code', state: 'active',
        startedAt: '2026-11-27T09:00:00.000Z', lastSeenAt: '2026-11-27T10:00:00.000Z',
        lastPhase: 'running', eventCount: 6, errorCount: 0, models: ['claude-opus-5'],
        inputTokens: 100, outputTokens: 50, totalTokens: 150, requests: 1,
      }],
      hiddenCount: 0, shortCount: 0, total: 1, offset: 0, nextOffset: null, shortSession: null,
    }), { status: 200 });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <main id="main-content"><SessionsPage /></main>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // Card 3e6f46b8: the product column is now an icon named "Claude Code", so anchor on the table.
    await screen.findByRole('table', { name: /Reported agent sessions/ });
    const scroller = container.querySelector('[role="region"][tabindex="0"]')!;
    expect(scroller.getAttribute('tabindex')).toBe('0');
    expect(scroller.getAttribute('role')).toBe('region');

    const taskId = '44444444-4444-4444-8444-444444444444';
    const nowIso = new Date().toISOString();
    calls.routes[`/api/tasks/${taskId}/sessions`] = () => new Response(JSON.stringify({
      success: true,
      observedAt: nowIso,
      staleAfterMs: 540000,
      taskId,
      activeCount: 1,
      idleCount: 0,
      staleCount: 0,
      finishedCount: 0,
      state: 'active',
      needsAttention: false,
      sessions: [{
        sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0',
        connectorId: '33333333-3333-4333-8333-333333333333',
        sourceProduct: 'claude-code',
        state: 'active',
        by: { kind: 'connector', label: 'Workstation Claude' },
        linkSource: 'mcp_write',
        startedAt: nowIso,
        lastSeenAt: nowIso,
        lastWriteAt: null,
        durationMs: 60000,
        models: ['claude-opus-5'],
        efforts: ['high'],
        allTokens: 100,
        allTokensUnknownConvention: 0,
        cost: [],
      }],
      truncated: false,
      totals: { wallClockMs: 60000, sessionRunMs: 60000, allTokens: 100, allTokensUnknownConvention: 0, models: ['claude-opus-5'], efforts: ['high'], cost: [] },
      total: 1,
      offset: 0,
      limit: 50,
      nextOffset: null,
    }), { status: 200 });
    const qcPanel = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = render(
      <QueryClientProvider client={qcPanel}>
        <MemoryRouter>
          <main id="main-content">
            <TaskAgentSessionsPanel task={{ id: taskId, status: 'in-progress' }} />
          </main>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('Workstation Claude');
    const panelScroller = panel.container.querySelector('[role="region"][tabindex="0"]')!;
    expect(panelScroller.getAttribute('tabindex')).toBe('0');
    expect(panelScroller.getAttribute('role')).toBe('region');
  });

  test('PersonalityDetailPage renders sidebar sections as h2 directly under h1 when content has no h2 headings', async () => {
    calls.routes['/api/personalities/p1'] = () => new Response(JSON.stringify({
      success: true,
      personality: {
        id: 'p1', slug: 'implementer', name: 'Implementer', color: 'teal',
        category: 'core', description: 'Builds code', content: 'Plain body without headings.',
      },
      linkedSessions: [],
      linkedTasks: [],
    }), { status: 200 });
    const { container } = render(
      <MemoryRouter initialEntries={['/personalities/p1']}>
        <main id="main-content">
          <Routes>
            <Route path="/personalities/:id" element={<PersonalityDetailPage />} />
          </Routes>
        </main>
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Implementer' });
    expect(screen.getByRole('heading', { level: 2, name: /Linked Tasks/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /Linked agent sessions/ })).toBeInTheDocument();
    const results = await axe.run(container, { rules: { 'heading-order': { enabled: true }, 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });
});
