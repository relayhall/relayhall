// @vitest-environment jsdom
//
// Card 20242a20, review request 21: a stored Assignee choice is judged only
// AFTER identity has loaded. Here the identity hooks are the real ones
// (usePrincipals / useMyPrincipal): they start loading, and the test decides
// when `/principals` and `/principals/me` answer. While they are unanswered a
// stored choice stays applied; once they answer, a handle still in the
// directory is kept, a departed one falls back to "Any assignee", and a stored
// "Mine" with a signed-in principal stays on, across a reload too.

import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../utils/auth';
import { TasksPage } from './TasksPage';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: vi.fn(() => vi.fn()) }),
}));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: vi.fn(), warning: vi.fn() }),
}));
vi.mock('../components/tasks/TaskColumn', () => ({
  TaskColumn: ({ status }: { status: string }) => <section data-status={status} />,
}));
vi.mock('../components/Toast', () => ({ TOAST_UNTIL_CLOSED: Number.POSITIVE_INFINITY, ToastContainer: () => null }));
vi.mock('../components/map/MapView', () => ({
  MapView: ({ query }: { query: unknown }) => <output data-testid="map-query">{JSON.stringify(query)}</output>,
}));

const ME = { id: '33333333-3333-4333-8333-333333333333', handle: 'paulina', kind: 'human' };
const ALICE = { id: '44444444-4444-4444-8444-444444444444', handle: 'alice', kind: 'human' };
const STORAGE_KEY = 'relayhall-task-filters';
const BASE = { searchQuery: '', priorities: [], tags: [], projects: ['Storefront'], phases: [], statuses: [] };
const ALL_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
const createBoardColumns = () => Object.fromEntries(
  ALL_STATUSES.map(status => [status, { items: [], total: 0, offset: 0, limit: 6, hasMore: false }]),
);

/** One held identity answer: the hook stays loading until the test releases it. */
const held = () => {
  let release!: (response: Response) => void;
  const promise = new Promise<Response>(resolve => { release = resolve; });
  return { promise, release };
};
let directory: ReturnType<typeof held>;
let whoami: ReturnType<typeof held>;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }
};

const renderTasksPage = async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/tasks?view=board']}>
        <Routes>
          <Route path="/tasks" element={<TasksPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await flush();
};

const answerDirectory = async (principals: Array<typeof ME>) => {
  directory.release(new Response(JSON.stringify({ success: true, principals })));
  await flush();
};
const answerWhoami = async (principal: typeof ME) => {
  whoami.release(new Response(JSON.stringify({ success: true, principal, scopes: [] })));
  await flush();
};

const lastBoardQuery = () => new URLSearchParams(vi.mocked(authenticatedFetch).mock.calls
  .map(([input]) => String(input))
  .filter(url => url.includes('/tasks/board?'))
  .map(url => new URL(url, 'https://relayhall.local').searchParams.toString())
  .at(-1) ?? '');
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  directory = held();
  whoami = held();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  vi.mocked(authenticatedFetch).mockImplementation(async input => {
    const url = String(input);
    if (url.endsWith('/principals')) return directory.promise;
    if (url.endsWith('/principals/me')) return whoami.promise;
    if (url.includes('/tasks/filter-options')) {
      return new Response(JSON.stringify({ success: true, tags: [], projects: ['RelayHall', 'Storefront'] }));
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

describe('a stored Assignee choice is judged only once identity has loaded', () => {
  test('a stored handle still in the directory is kept, before and after the directory answers', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...BASE, owner: 'alice' }));
    await renderTasksPage();
    // Loading: nothing is decided yet.
    expect(lastBoardQuery().get('owner')).toBe('alice');
    expect(stored().owner).toBe('alice');

    await answerWhoami(ME);
    await answerDirectory([ME, ALICE]);
    expect(screen.getByRole('button', { name: /Filter by worker/i })).toHaveTextContent('alice');
    expect(lastBoardQuery().get('owner')).toBe('alice');
    expect(stored().owner).toBe('alice');
  });

  test('a departed handle is dropped only after the directory has answered', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...BASE, owner: 'departed' }));
    await renderTasksPage();
    await answerWhoami(ME);
    // The directory is still loading: the stored handle still applies.
    expect(lastBoardQuery().get('owner')).toBe('departed');
    expect(stored().owner).toBe('departed');

    await answerDirectory([ME, ALICE]);
    expect(screen.getByRole('button', { name: /Filter by worker/i })).toHaveTextContent('Any worker');
    expect(lastBoardQuery().get('owner')).toBeNull();
    expect(stored().owner).toBeNull();
    expect(stored().projects).toEqual(['Storefront']);
  });

  test('a stored "Mine" stays on while identity loads, after it loads, and through a reload', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...BASE, mine: true }));
    await renderTasksPage();
    expect(lastBoardQuery().get('mine')).toBe('true');
    expect(stored().mine).toBe(true);

    await answerDirectory([ME, ALICE]);
    await answerWhoami(ME);
    expect(screen.getByRole('button', { name: /^Mine$/ })).toHaveAttribute('aria-pressed', 'true');
    expect(stored().mine).toBe(true);

    // Reload: a fresh page, identity loading again from the start.
    cleanup();
    vi.mocked(authenticatedFetch).mockClear();
    directory = held();
    whoami = held();
    await renderTasksPage();
    expect(lastBoardQuery().get('mine')).toBe('true');
    expect(stored().mine).toBe(true);
    await answerDirectory([ME, ALICE]);
    await answerWhoami(ME);
    expect(screen.getByRole('button', { name: /^Mine$/ })).toHaveAttribute('aria-pressed', 'true');
    expect(lastBoardQuery().get('mine')).toBe('true');
    expect(stored().mine).toBe(true);
  });
});
