// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { authenticatedFetch } from '../utils/auth';
import { TasksPage } from './TasksPage';

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: vi.fn(() => vi.fn()) }),
}));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: vi.fn(), warning: vi.fn() }),
}));
vi.mock('../hooks/usePrincipals', () => ({
  usePrincipals: () => ({ byId: new Map(), principals: [] }),
  useMyPrincipal: () => ({ me: null }),
}));
vi.mock('../components/tasks/TaskColumn', () => ({
  TaskColumn: ({ status }: { status: string }) => <section data-status={status} />,
}));
vi.mock('../components/Toast', () => ({ TOAST_UNTIL_CLOSED: Number.POSITIVE_INFINITY, ToastContainer: () => null }));

const ALL_STATUSES = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed', 'archived'];
const emptyBoardColumns = () => Object.fromEntries(
  ALL_STATUSES.map(status => [status, { items: [], total: 0, offset: 0, limit: 6, hasMore: false }]),
);

const flushRequests = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('TasksPage filter-options includeArchived parity', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/tasks/filter-options')) {
        const includeArchived = new URL(url, 'http://localhost').searchParams.get('includeArchived') === 'true';
        return new Response(JSON.stringify({
          success: true,
          tags: includeArchived ? ['active-tag', 'archived-proj-tag'] : ['active-tag'],
          projects: includeArchived ? ['Active Project', 'Archived Project'] : ['Active Project'],
        }));
      }
      if (url.includes('/tasks/board?')) {
        return new Response(JSON.stringify({ success: true, columns: emptyBoardColumns() }));
      }
      if (url.endsWith('/phases')) {
        return new Response(JSON.stringify({ success: true, phases: [] }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  test('requests /tasks/filter-options?includeArchived=false by default and refetches includeArchived=true when Show archived toggles ON', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/tasks']}>
          <Routes>
            <Route path="/tasks" element={<TasksPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await flushRequests();

    const filterOptionCalls = () => vi.mocked(authenticatedFetch).mock.calls
      .map(args => String(args[0]))
      .filter(url => url.includes('/tasks/filter-options'));

    expect(filterOptionCalls().length).toBeGreaterThanOrEqual(1);
    expect(filterOptionCalls()[0]).toContain('/tasks/filter-options?includeArchived=false');

    const showArchivedButton = screen.getByRole('button', { name: 'Show archived' });
    expect(showArchivedButton).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(showArchivedButton);
    await flushRequests();

    expect(showArchivedButton).toHaveAttribute('aria-pressed', 'true');
    const callsAfterToggleOn = filterOptionCalls();
    expect(callsAfterToggleOn[callsAfterToggleOn.length - 1]).toContain('/tasks/filter-options?includeArchived=true');

    fireEvent.click(showArchivedButton);
    await flushRequests();

    expect(showArchivedButton).toHaveAttribute('aria-pressed', 'false');
    const callsAfterToggleOff = filterOptionCalls();
    expect(callsAfterToggleOff[callsAfterToggleOff.length - 1]).toContain('/tasks/filter-options?includeArchived=false');
  });
});
