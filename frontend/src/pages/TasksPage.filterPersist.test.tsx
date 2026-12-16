// @vitest-environment jsdom
//
// Card 20242a20 on the production TasksPage under a real router, on the Board
// AND on the Map: the Assignee choice ("Mine", a handle, "Unassigned") and
// "Without a usable Verifier" are kept across a navigation exactly as Project
// and the search text are - the same browser storage, the same key - and
// Clear All clears them there too. A stored choice that no longer applies
// falls back: a handle that has left the directory to "Any assignee", a
// "Mine" with nobody signed in to off.

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../utils/auth';
import { TasksPage } from './TasksPage';
import { chooseIdentityValue } from '../components/principals/identityPickerTestUtils';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const identity = vi.hoisted(() => ({
  me: null as null | { id: string; handle: string; kind: string },
  principals: [] as Array<{ id: string; handle: string; kind: string }>,
}));

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: vi.fn(() => vi.fn()) }),
}));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: vi.fn(), warning: vi.fn() }),
}));
vi.mock('../hooks/usePrincipals', () => ({
  usePrincipals: () => ({
    byId: new Map(identity.principals.map(p => [p.id, p])),
    principals: identity.principals,
    loading: false,
    unavailable: false,
    failed: false,
  }),
  useMyPrincipal: () => ({ me: identity.me, loading: false, failed: false }),
}));
vi.mock('../components/tasks/TaskColumn', () => ({
  TaskColumn: ({ status }: { status: string }) => <section data-status={status} />,
}));
vi.mock('../components/Toast', () => ({ TOAST_UNTIL_CLOSED: Number.POSITIVE_INFINITY, ToastContainer: () => null }));
// The Map's own rendering is not under test: what it is asked for is.
vi.mock('../components/map/MapView', () => ({
  MapView: ({ query }: { query: unknown }) => <output data-testid="map-query">{JSON.stringify(query)}</output>,
}));

const ME = { id: '33333333-3333-4333-8333-333333333333', handle: 'paulina', kind: 'human' };
const ALICE = { id: '44444444-4444-4444-8444-444444444444', handle: 'alice', kind: 'human' };
const STORAGE_KEY = 'relayhall-task-filters';
const ALL_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
const createBoardColumns = () => Object.fromEntries(
  ALL_STATUSES.map(status => [status, { items: [], total: 0, offset: 0, limit: 6, hasMore: false }]),
);

const flushRequests = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }
};

const LocationProbe = () => {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
};

const renderTasksPage = async (initialEntry: string) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/tasks" element={<><TasksPage /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await flushRequests();
};

/** Leave the page and come back by the sidebar: a bare address, no filters in it. */
const navigateAwayAndBack = async (view: 'board' | 'map') => {
  cleanup();
  vi.mocked(authenticatedFetch).mockClear();
  await renderTasksPage(`/tasks?view=${view}`);
};

const addressBar = () => new URLSearchParams(screen.getByTestId('location-search').textContent!);
const lastBoardQuery = () => new URLSearchParams(vi.mocked(authenticatedFetch).mock.calls
  .map(([input]) => String(input))
  .filter(url => url.includes('/tasks/board?'))
  .map(url => new URL(url, 'https://relayhall.local').searchParams.toString())
  .at(-1) ?? '');
/** The Assignee/Verifier part of what the view on screen asks the server for. */
const requested = (view: 'board' | 'map') => {
  if (view === 'map') {
    const query = JSON.parse(screen.getByTestId('map-query').textContent!);
    return {
      mine: query.mine ?? null, owner: query.owner ?? null,
      unassigned: query.unassigned ?? null, verifierUnusable: query.verifierUnusable ?? null,
    };
  }
  const query = lastBoardQuery();
  const flag = (key: string) => (query.get(key) === 'true' ? true : null);
  return {
    mine: flag('mine'), owner: query.get('owner'),
    unassigned: flag('unassigned'), verifierUnusable: flag('verifierUnusable'),
  };
};
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
const mineToggle = () => screen.getByRole('button', { name: /^Mine$/ });
const verifierToggle = () => screen.getByRole('button', { name: 'Without a usable Verifier' });
const workerPicker = () => screen.getByRole('button', { name: /Filter by worker/i });
const projectsOpen = (view: 'board' | 'map') => `/tasks?view=${view}&projects=Storefront`;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  identity.me = ME;
  identity.principals = [ME, ALICE];
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  vi.mocked(authenticatedFetch).mockImplementation(async input => {
    const url = String(input);
    if (url.includes('/tasks/filter-options')) {
      return new Response(JSON.stringify({ success: true, tags: ['alpha'], projects: ['RelayHall', 'Storefront'] }));
    }
    if (url.includes('/tasks/board?')) {
      return new Response(JSON.stringify({ success: true, columns: createBoardColumns() }));
    }
    if (url.endsWith('/phases')) return new Response(JSON.stringify({ success: true, phases: [] }));
    if (url.endsWith('/projects?includeHidden=true&includeArchived=true')) {
      return new Response(JSON.stringify({ success: true, projects: [] }));
    }
    throw new Error(`Unexpected request: ${url}`);
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe.each(['board', 'map'] as const)('on the %s', view => {
  test('"Mine" is kept across a navigation, with Project and the search text', async () => {
    await renderTasksPage(`${projectsOpen(view)}&q=lease`);
    fireEvent.click(mineToggle());
    await flushRequests();
    expect(mineToggle()).toHaveAttribute('aria-pressed', 'true');

    await navigateAwayAndBack(view);
    expect(mineToggle()).toHaveAttribute('aria-pressed', 'true');
    expect(addressBar().get('mine')).toBe('true');
    expect(addressBar().get('projects')).toBe('Storefront');
    expect(addressBar().get('q')).toBe('lease');
    expect(requested(view).mine).toBe(true);
  });

  test('the Assignee handle is kept across a navigation', async () => {
    await renderTasksPage(projectsOpen(view));
    chooseIdentityValue(workerPicker(), 'alice');
    await flushRequests();

    await navigateAwayAndBack(view);
    expect(workerPicker()).toHaveTextContent('alice');
    expect(addressBar().get('assignee')).toBe('alice');
    expect(requested(view).owner).toBe('alice');
    expect(stored().owner).toBe('alice');
  });

  test('"Unassigned" is kept across a navigation', async () => {
    await renderTasksPage(projectsOpen(view));
    chooseIdentityValue(workerPicker(), '__unassigned__');
    await flushRequests();

    await navigateAwayAndBack(view);
    expect(workerPicker()).toHaveTextContent('Unassigned');
    expect(requested(view).unassigned).toBe(true);
  });

  test('"Without a usable Verifier" is kept across a navigation', async () => {
    await renderTasksPage(projectsOpen(view));
    fireEvent.click(verifierToggle());
    await flushRequests();

    await navigateAwayAndBack(view);
    expect(verifierToggle()).toHaveAttribute('aria-pressed', 'true');
    expect(addressBar().get('verifierUnusable')).toBe('true');
    expect(stored().verifierUnusable).toBe(true);
    // The Map's request carries no Verifier filter on this base (it is not in
    // the Map query at all): what is pinned here is that the choice is kept.
    if (view === 'board') expect(requested(view).verifierUnusable).toBe(true);
  });

  test('Clear All clears the kept Assignee and Verifier choices too', async () => {
    await renderTasksPage(projectsOpen(view));
    fireEvent.click(mineToggle());
    fireEvent.click(verifierToggle());
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all filters' }));
    await flushRequests();
    expect(stored()).toMatchObject({ mine: false, owner: null, unassigned: false, verifierUnusable: false, projects: [] });

    await navigateAwayAndBack(view);
    expect(addressBar().get('mine')).toBeNull();
    expect(addressBar().get('verifierUnusable')).toBeNull();
    expect(requested(view)).toEqual({ mine: null, owner: null, unassigned: null, verifierUnusable: null });
  });

  test('a stored Assignee who has left the directory falls back to "Any assignee"', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      searchQuery: '', priorities: [], tags: [], projects: ['Storefront'], phases: [], statuses: [], owner: 'departed',
    }));
    await renderTasksPage(`/tasks?view=${view}`);
    expect(workerPicker()).toHaveTextContent('Any worker');
    expect(addressBar().get('assignee')).toBeNull();
    expect(requested(view).owner).toBeNull();
    expect(stored().owner).toBeNull();
    expect(stored().projects).toEqual(['Storefront']);
  });

  test('a stored "Mine" with nobody signed in falls back to off', async () => {
    identity.me = null;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      searchQuery: '', priorities: [], tags: [], projects: ['Storefront'], phases: [], statuses: [], mine: true,
    }));
    await renderTasksPage(`/tasks?view=${view}`);
    expect(addressBar().get('mine')).toBeNull();
    expect(requested(view).mine).toBeNull();
    expect(stored().mine).toBe(false);
  });

  test('stored values in the wrong shape are ignored', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      searchQuery: '', priorities: [], tags: [], projects: ['Storefront'], phases: [], statuses: [],
      mine: 'yes', owner: 42, unassigned: 1, verifierUnusable: 'true',
    }));
    await renderTasksPage(`/tasks?view=${view}`);
    expect(requested(view)).toEqual({ mine: null, owner: null, unassigned: null, verifierUnusable: null });
  });
});
