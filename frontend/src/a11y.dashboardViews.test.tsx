// @vitest-environment jsdom
/**
 * DV-WALK (2085126 / 5854f0d6) — Dashboard Views accessibility & view-switch
 * walkthrough across Board, Map (+ Reports Collapsed/Expanded), Content
 * (Knowledge Search/Overview/Sources), and Evidence (Reports list & detail).
 *
 * Every surface is audited POPULATED inside `<main id="main-content">` with an
 * explicit negative control proving `axe` reports violations on invalid markup.
 *
 * Honest scope (shared with a11y.lenses.test.tsx / a11y.smoke.test.tsx):
 * jsdom has no layout engine, so `color-contrast` is disabled here; all colour
 * tokens are covered separately by `scripts/check-design-contrast.py`.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axe from 'axe-core';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

// CPU-heavy axe walk budget (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('./utils/auth', () => ({
  authenticatedFetch: vi.fn(),
  auth: { isAuthenticated: () => true, getToken: () => 't', clearToken: () => {}, logout: () => {} },
}));
vi.mock('./hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: vi.fn(() => vi.fn()), connected: false, send: () => {} }),
}));
vi.mock('./hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: vi.fn(), warning: vi.fn() }),
}));
vi.mock('./hooks/usePrincipals', () => ({
  usePrincipals: () => ({
    byId: new Map([['p-1', { id: 'p-1', handle: 'ada', displayName: 'Ada', kind: 'human', status: 'active' }]]),
    principals: [{ id: 'p-1', handle: 'ada', displayName: 'Ada', kind: 'human', status: 'active' }],
  }),
  useMyPrincipal: () => ({
    me: { id: 'p-1', handle: 'ada', displayName: 'Ada', kind: 'human', role: 'admin', status: 'active' },
    scopes: ['root'],
    loading: false,
  }),
}));
vi.mock('./hooks/useTaskSessionActivity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hooks/useTaskSessionActivity')>();
  return {
    ...actual,
    useTaskSessionActivity: () => new Map(),
  };
});
vi.mock('./components/Toast', () => ({ TOAST_UNTIL_CLOSED: Number.POSITIVE_INFINITY, ToastContainer: () => null }));

import { ThemeProvider } from './contexts/ThemeContext';
import { RelayHallConfigProvider } from './contexts/RelayHallConfigContext';
import { InsideMainLandmarkProvider } from './contexts/MainLandmarkContext';
import { TasksPage } from './pages/TasksPage';
import { KnowledgePage } from './pages/KnowledgePage';
import { ReportsPage } from './pages/ReportsPage';
import { ReportDetailPage } from './pages/ReportDetailPage';
import graphTaskFixture from './components/map/__fixtures__/graph.task.json';
import { authenticatedFetch } from './utils/auth';

const fetchMock = vi.mocked(authenticatedFetch);
const RULES_JSDOM_CANNOT_JUDGE = { 'color-contrast': { enabled: false } } as const;

async function expectAxeClean(container: Element): Promise<void> {
  const results = await axe.run(container, { rules: RULES_JSDOM_CANNOT_JUDGE, resultTypes: ['violations'] });
  const summary = results.violations
    .map((v) => `${v.id} (${v.impact}): ${v.help}\n  ${v.nodes.map((n) => n.html).join('\n  ')}`)
    .join('\n');
  expect(summary).toBe('');
}

const ALL_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];

const sampleTask = (id: string, status: string, title: string) => ({
  id,
  title,
  description: `Work item ${title}`,
  status,
  priority: 'normal',
  project: 'RelayHall Core',
  projectId: 'proj-1',
  phaseId: 'phase-1',
  phaseName: 'Release Prep',
  tags: ['dv-walk'],
  subtasks: [{ id: `${id}-sub-1`, text: 'Verify step', status: 'todo' }],
  dependsOn: [],
  blockingTasks: [],
  dependentTasks: [],
  created: '2026-12-01T10:00:00.000Z',
  updated: '2026-12-08T10:00:00.000Z',
});

const templateNode = (graphTaskFixture as any).nodes[0];

function graphPayload() {
  return {
    success: true,
    lod: 'task',
    generatedAt: '2026-12-08T12:00:00.000Z',
    fullCount: 2,
    etag: '"dv-walk-graph"',
    nodes: [
      { ...templateNode, id: 'task-1', title: 'Board task in todo', status: 'todo', project: 'RelayHall Core', phaseId: 'phase-1', agent: null },
      { ...templateNode, id: 'task-2', title: 'Map task in review', status: 'review', project: 'RelayHall Core', phaseId: 'phase-1', agent: null },
    ],
    edges: [{ from: 'task-1', to: 'task-2' }],
    phases: [{ id: 'phase-1', name: 'Release Prep', goal: null, projectId: 'proj-1', position: 0 }],
    reports: [
      { id: 'rep-1', taskId: 'task-1', title: 'Verification receipt 1' },
      { id: 'rep-2', taskId: 'task-1', title: 'Verification receipt 2' },
    ],
  };
}

const LocationEcho = () => {
  const loc = useLocation();
  return <output data-testid="location-search">{loc.search}</output>;
};

function Shell({ children, initialEntry = '/' }: { children: ReactNode; initialEntry?: string }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <RelayHallConfigProvider>
          <ThemeProvider authenticated>
            <main id="main-content">
              <InsideMainLandmarkProvider>{children}</InsideMainLandmarkProvider>
            </main>
          </ThemeProvider>
        </RelayHallConfigProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof window.matchMedia === 'undefined') {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  }
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/config')) {
      return new Response(JSON.stringify({ success: true, config: { knowledge: { enabled: true } } }), { status: 200 });
    }
    if (url.includes('/preferences')) {
      return new Response(JSON.stringify({ success: true, data: { theme: null, reducedMotion: 'system', mapReportsMode: 'collapsed' } }), { status: 200 });
    }
    if (url.includes('/tasks/filter-options')) {
      return new Response(JSON.stringify({ success: true, tags: ['dv-walk'], projects: ['RelayHall Core'] }), { status: 200 });
    }
    if (url.includes('/tasks/board?')) {
      const columns: Record<string, { items: Array<ReturnType<typeof sampleTask>>; total: number; offset: number; limit: number; hasMore: boolean }> =
        Object.fromEntries(ALL_STATUSES.map((s) => [s, { items: [], total: 0, offset: 0, limit: 50, hasMore: false }]));
      columns.todo = { items: [sampleTask('task-1', 'todo', 'Board task in todo')], total: 1, offset: 0, limit: 50, hasMore: false };
      columns.review = { items: [sampleTask('task-2', 'review', 'Map task in review')], total: 1, offset: 0, limit: 50, hasMore: false };
      return new Response(JSON.stringify({ success: true, columns }), { status: 200 });
    }
    if (url.includes('/tasks/graph')) {
      return new Response(JSON.stringify(graphPayload()), { status: 200, headers: { ETag: '"dv-walk-graph"' } });
    }
    if (url.endsWith('/phases')) {
      return new Response(JSON.stringify({ success: true, phases: [{ id: 'phase-1', name: 'Release Prep', projectId: 'proj-1' }] }), { status: 200 });
    }
    if (url.endsWith('/principals/me')) {
      return new Response(JSON.stringify({ principal: { id: 'p-1', handle: 'ada', kind: 'human', status: 'active' } }), { status: 200 });
    }
    if (url.includes('/knowledge-source-administration')) {
      return new Response(JSON.stringify({
        sources: [{
          id: 'ks-1',
          slug: 'relaybrain',
          name: 'RelayBrain Vault',
          description: 'Built-in knowledge repository.',
          inProcess: false,
          registrationOrigin: 'built-in',
          builtInDefault: true,
          protocolVersion: 2,
          compartmentMode: 'dynamic-opaque',
          categories: ['relaybrain:note'],
          classes: [],
          compartments: [],
          confirmedByLabel: 'Ada',
          ownerPlane: {
            queryEndpoint: 'https://relaybrain.example.org/knowledge/search',
            getEndpoint: 'https://relaybrain.example.org/knowledge/get',
            writeEndpoint: null,
            credentialReference: 'knowledge-source/relaybrain',
            credentialResolves: true,
            claimsMode: 'asserted',
            subjectMode: 'pairwise',
            relevantGroups: [],
            allowedNetworks: [],
          },
          registration: null,
        }],
      }), { status: 200 });
    }
    if (url.includes('/knowledge-source-status/')) {
      return new Response(JSON.stringify({
        success: true,
        schemaVersion: 'rh.knowledge-source.status/1',
        sourceId: 'ks-1',
        audience: 'estate',
        windowDays: 7,
        windowStart: '2026-12-01T00:00:00.000Z',
        recorded: {
          reached: { searches: 3, gets: 1, lastAt: '2026-12-08T10:00:00.000Z' },
          sourceFailure: { searches: 0, gets: 0, lastAt: null },
          refusedForCaller: { searches: 0, gets: 0, lastAt: null },
        },
      }), { status: 200 });
    }
    if (url.includes('/knowledge-sources')) {
      return new Response(JSON.stringify({
        sources: [{
          id: 'ks-1',
          slug: 'relaybrain',
          name: 'RelayBrain Vault',
          status: 'healthy',
          categories: ['relaybrain:note'],
          claimsMode: 'asserted',
        }],
      }), { status: 200 });
    }
    if (url.includes('/knowledge-queries')) {
      return new Response(JSON.stringify({
        coverage: {
          consulted: ['ks-1'],
          answered: ['ks-1'],
          timedOut: [],
          unavailable: [],
          refusedBySource: [],
          refusedByPolicy: [],
          skipped: [],
          truncatedResults: [],
          invalidResults: [],
          searchedCategories: [{ id: 'ks-1', categories: ['relaybrain:note'] }],
          archive: { included: false, declaredBy: ['ks-1'] },
        },
        groups: [{
          sourceId: 'ks-1',
          sourceSlug: 'relaybrain',
          results: [{
            id: 'note-1',
            title: 'DV-WALK Knowledge Note',
            snippet: 'Dashboard views walkthrough verification reference.',
            category: 'relaybrain:note',
            score: 0.94,
          }],
        }],
        auditRef: 'audit-dv-walk',
      }), { status: 200 });
    }
    if (url.includes('/projects?includeArchived=true') || url.endsWith('/projects')) {
      return new Response(JSON.stringify({ success: true, projects: [{ id: 'proj-1', name: 'RelayHall Core', status: 'active' }] }), { status: 200 });
    }
    if (url.includes('/reports/rep-1')) {
      return new Response(JSON.stringify({
        success: true,
        report: {
          id: 'rep-1',
          title: 'Evidence Walkthrough Report',
          content: '## Evidence Summary\n\nAll four dashboard views verified cleanly.',
          summary: 'Summary of DV-WALK',
          tags: ['dv-walk', 'qa'],
          project_id: 'proj-1',
          project_name: 'RelayHall Core',
          task_ids: ['task-1'],
          author: 'ada',
          author_actor_name: 'Ada',
          visibility: 'project',
          pinned: true,
          handover: {
            schema_version: 1,
            decisions: ['Keep Board and Map switcher as radiogroup'],
            assumptions: ['jsdom omits layout contrast checks'],
            alternatives_rejected: ['Hidden tabs without aria-checked'],
            unresolved_questions: [],
          },
          created_at: '2026-12-08T10:00:00.000Z',
          updated_at: '2026-12-08T11:00:00.000Z',
        },
      }), { status: 200 });
    }
    if (url.includes('/reports')) {
      return new Response(JSON.stringify({
        success: true,
        reports: [{
          id: 'rep-1',
          title: 'Evidence Walkthrough Report',
          summary: 'Summary of DV-WALK',
          tags: ['dv-walk'],
          project_id: 'proj-1',
          project_name: 'RelayHall Core',
          task_ids: ['task-1'],
          author: 'ada',
          author_actor_name: 'Ada',
          visibility: 'project',
          pinned: true,
          handover: null,
          created_at: '2026-12-08T10:00:00.000Z',
          updated_at: '2026-12-08T11:00:00.000Z',
        }],
        total: 1,
        hasMore: false,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the audit itself', () => {
  test('fails on markup it should fail on', async () => {
    const { container } = render(
      <main>
        <h1>Title</h1>
        <h3>Skipped level</h3>
        <button type="button" />
      </main>,
    );
    const results = await axe.run(container, { rules: RULES_JSDOM_CANNOT_JUDGE, resultTypes: ['violations'] });
    const ids = results.violations.map((v) => v.id);
    expect(ids).toContain('button-name');
    expect(ids).toContain('heading-order');
  });
});

describe('DV-WALK: Dashboard Views (Board, Map, Content, Evidence) are axe-clean', () => {
  test('Board -> Map view switch keeps radiogroup state, query param, Reports display switch, and axe cleanliness', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/tasks']}>
          <RelayHallConfigProvider>
            <ThemeProvider authenticated>
              <main id="main-content">
                <InsideMainLandmarkProvider>
                  <Routes>
                    <Route path="/tasks" element={<><TasksPage /><LocationEcho /></>} />
                  </Routes>
                </InsideMainLandmarkProvider>
              </main>
            </ThemeProvider>
          </RelayHallConfigProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText('Board task in todo');
    const switcher = screen.getByRole('radiogroup', { name: 'Task view' });
    expect(within(switcher).getByRole('radio', { name: 'Board' })).toHaveAttribute('aria-checked', 'true');
    expect(within(switcher).getByRole('radio', { name: 'Map' })).toHaveAttribute('aria-checked', 'false');
    await expectAxeClean(container.querySelector('main')!);

    fireEvent.click(within(switcher).getByRole('radio', { name: 'Map' }));
    await waitFor(() => expect(screen.getByTestId('location-search')).toHaveTextContent('view=map'));
    await waitFor(() => expect(document.querySelector('[data-project-ground="RelayHall Core"]')).not.toBeNull());
    expect(within(switcher).getByRole('radio', { name: 'Map' })).toHaveAttribute('aria-checked', 'true');
    expect(document.querySelector('.tasks-page-board-inner')).toBeNull();
    await expectAxeClean(container.querySelector('main')!);

    const reportsSwitch = screen.getByRole('radiogroup', { name: 'Reports display' });
    fireEvent.click(within(reportsSwitch).getByRole('radio', { name: 'Expanded' }));
    await waitFor(() => expect(document.querySelector('.map-report-area[data-report-task="task-1"]')).not.toBeNull());
    await expectAxeClean(container.querySelector('main')!);
  });

  test('Content view (KnowledgePage Search populated, Overview tab, Sources tab) stays axe-clean without nested <main>', async () => {
    const { container } = render(
      <Shell initialEntry="/knowledge">
        <KnowledgePage />
      </Shell>,
    );

    await screen.findByText(/^Searching /);
    expect(container.querySelectorAll('main')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'walkthrough' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText('DV-WALK Knowledge Note');
    await expectAxeClean(container.querySelector('main')!);

    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await screen.findByRole('heading', { level: 2 });
    await expectAxeClean(container.querySelector('main')!);

    fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
    await screen.findByText('RelayBrain Vault');
    await expectAxeClean(container.querySelector('main')!);
  });

  test('Evidence view (ReportsPage populated list and ReportDetailPage handover) stays axe-clean', async () => {
    const reportsView = render(
      <Shell initialEntry="/reports">
        <Routes>
          <Route path="/reports" element={<ReportsPage />} />
        </Routes>
      </Shell>,
    );
    await screen.findByText('Evidence Walkthrough Report');
    await expectAxeClean(reportsView.container.querySelector('main')!);
    cleanup();

    const detailView = render(
      <Shell initialEntry="/reports/rep-1">
        <Routes>
          <Route path="/reports/:id" element={<ReportDetailPage />} />
        </Routes>
      </Shell>,
    );
    await screen.findByText('Evidence Walkthrough Report');
    await screen.findByText('Keep Board and Map switcher as radiogroup');
    await expectAxeClean(detailView.container.querySelector('main')!);
  });
});
