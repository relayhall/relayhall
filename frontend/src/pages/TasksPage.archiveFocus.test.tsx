// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const toastSuccess = vi.fn();
const toastWarning = vi.fn();

vi.mock('../utils/auth', () => ({
  authenticatedFetch: vi.fn(),
  auth: { getToken: () => 'tok', clearToken: () => {} },
}));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: vi.fn(() => vi.fn()), connected: true }),
}));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: toastSuccess, warning: toastWarning }),
}));
vi.mock('../hooks/usePrincipals', () => ({
  usePrincipals: () => ({ byId: new Map(), principals: [] }),
  useMyPrincipal: () => ({ me: { id: '11111111-1111-4111-8111-111111111111', handle: 'alice' }, loading: false }),
}));
vi.mock('../hooks/useTaskAgentWrites', () => ({
  useTaskAgentWrites: () => new Map(),
}));
vi.mock('../hooks/useTaskSessionActivity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useTaskSessionActivity')>();
  return { ...actual, useTaskSessionActivity: () => new Map() };
});
vi.mock('../components/Toast', () => ({ TOAST_UNTIL_CLOSED: Number.POSITIVE_INFINITY, ToastContainer: () => null }));

import { authenticatedFetch } from '../utils/auth';
import { TasksPage } from './TasksPage';

const BATCH_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TASK_1 = '10000000-0000-4000-8000-000000000001';
const TASK_2 = '10000000-0000-4000-8000-000000000002';
const PROJ_1 = '90000000-0000-4000-8000-000000000009';

const ActionCenterProbe = () => {
  const loc = useLocation();
  return <p data-testid="action-center-url">{`${loc.pathname}${loc.search}`}</p>;
};

const flushRequests = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  localStorage.clear();
  toastSuccess.mockReset();
  toastWarning.mockReset();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });

  const archivedItems = [
    {
      id: TASK_1,
      title: 'Archive drawer card one',
      description: 'First archived card',
      status: 'archived',
      priority: 'normal',
      tags: [],
      subtasks: [],
      projectId: PROJ_1,
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T14:00:00.000Z',
    },
    {
      id: TASK_2,
      title: 'Archive drawer card two',
      description: 'Second archived card',
      status: 'archived',
      priority: 'normal',
      tags: [],
      subtasks: [],
      projectId: PROJ_1,
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T14:00:00.000Z',
    },
  ];
  const emptyCol = { items: [], total: 0, offset: 0, limit: 50, hasMore: false };

  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/tasks/filter-options')) {
      return new Response(JSON.stringify({ success: true, tags: [], projects: [PROJ_1] }));
    }
    if (url.includes('/tasks/board?')) {
      return new Response(JSON.stringify({
        success: true,
        columns: {
          ideas: emptyCol,
          todo: emptyCol,
          'in-progress': emptyCol,
          review: emptyCol,
          stuck: emptyCol,
          completed: {
            items: [{ id: TASK_1, title: 'Archive drawer card one', status: 'completed', priority: 'normal', tags: [], subtasks: [] }],
            total: 1,
            offset: 0,
            limit: 50,
            hasMore: false,
          },
          archived: { items: archivedItems, total: 2, offset: 0, limit: 50, hasMore: false },
        },
      }));
    }
    if (url.endsWith('/phases')) {
      return new Response(JSON.stringify({ success: true, phases: [], projects: [{ id: PROJ_1, name: 'RelayHall' }] }));
    }
    if (url.includes('/tasks/ids?')) {
      return new Response(JSON.stringify({ success: true, ids: [TASK_1], total: 1 }));
    }
    if (url.endsWith('/tasks/bulk-archive')) {
      return new Response(JSON.stringify({
        success: true,
        batchId: BATCH_ID,
        results: [{ id: TASK_1, archived: true, code: 'ARCHIVED' }],
        archivedCount: 1,
        failedCount: 0,
      }));
    }
    if (url.endsWith('/tasks/bulk-unarchive')) {
      return new Response(JSON.stringify({
        success: true,
        batchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        results: [
          { id: TASK_1, restored: true, restoredTo: 'completed', code: 'UNARCHIVED' },
          { id: TASK_2, restored: true, restoredTo: 'completed', code: 'UNARCHIVED' },
        ],
        restoredCount: 2,
        failedCount: 0,
      }));
    }
    if (url.includes('/notifications/timeline')) {
      return new Response(JSON.stringify({
        success: true,
        items: [
          {
            key: `batch:${BATCH_ID}:task.archived`,
            at: '2026-12-07T14:00:00.000000Z',
            kind: 'task',
            label: 'Task created, archived, or unarchived',
            object: { type: 'task', id: TASK_1, title: 'Archive drawer card one' },
            project: { id: PROJ_1, name: 'RelayHall' },
            actor: { handle: 'alice' },
            detail: { name: 'task.archived', batchId: BATCH_ID, count: 2, cursor: '401' },
            batch: {
              batchId: BATCH_ID,
              eventName: 'task.archived',
              count: 2,
              items: [
                { id: TASK_1, title: 'Archive drawer card one', status: 'archived', archiveDisposition: 'completed', projectId: PROJ_1, at: '2026-12-07T14:00:00.000000Z' },
                { id: TASK_2, title: 'Archive drawer card two', status: 'archived', archiveDisposition: 'completed', projectId: PROJ_1, at: '2026-12-07T13:59:59.000000Z' },
              ],
            },
          },
        ],
        nextCursor: null,
        hasMore: false,
        headCursor: { feed: '401', approvals: null, skills: null },
        lastSeen: '401',
      }));
    }
    return new Response(JSON.stringify({ success: true }));
  });
});

afterEach(() => {
  cleanup();
});

describe('5.4 TasksPage bulk-archive toast batch link and focused Archive & Activity drawer', () => {
  test('bulk-archive View in Timeline action includes ?batch=<batchId>', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/action-center" element={<ActionCenterProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    await flushRequests();

    fireEvent.click(screen.getByRole('button', { name: 'Archive completed' }));
    await flushRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Archive 1' }));
    await flushRequests();
    await flushRequests();

    const actions = toastSuccess.mock.calls[0]?.[2] as Array<{ label: string; onClick: () => void }>;
    const viewInTimeline = actions.find(a => a.label === 'View in Timeline');
    expect(viewInTimeline).toBeDefined();
    await act(async () => { viewInTimeline!.onClick(); });
    expect(screen.getByTestId('action-center-url')).toHaveTextContent(
      `/action-center?tab=timeline&type=task&batch=${BATCH_ID}`,
    );
  });

  test('Show archived focuses Archived column with Show all columns toggle, docks Archive & Activity, highlights batch cards, and passes axe', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/action-center" element={<ActionCenterProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    await flushRequests();

    fireEvent.click(screen.getByRole('button', { name: 'Show archived' }));
    await flushRequests();
    await flushRequests();

    // Focused Archived mode hides non-archived columns until Show all columns is clicked
    expect(document.querySelector('[data-status="archived"]')).not.toBeNull();
    expect(document.querySelector('[data-status="todo"]')).toHaveClass('task-column-collapsed');
    expect(screen.getByRole('region', { name: 'Archived focus bar' })).toBeInTheDocument();

    const drawer = screen.getByRole('complementary', { name: 'Archive and activity' });
    expect(drawer).toBeInTheDocument();
    expect(await screen.findByText('alice archived 2 tasks')).toBeInTheDocument();

    // Highlight batch members on Archived column
    fireEvent.click(screen.getByRole('button', { name: 'Highlight' }));
    await waitFor(() => {
      const highlighted = document.querySelectorAll('.task-card-wrapper--highlighted');
      expect(highlighted).toHaveLength(2);
    });

    const audit = await axe.run(container);
    expect(audit.violations).toEqual([]);

    // Unfold all columns cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Show all columns' }));
    expect(document.querySelector('[data-status="todo"]')).toHaveClass('task-column-expanded');
    expect(document.querySelector('[data-status="archived"]')).not.toBeNull();

    // Restore all invokes bulk-unarchive
    fireEvent.click(screen.getByRole('button', { name: 'Restore all' }));
    await waitFor(() => {
      expect(vi.mocked(authenticatedFetch)).toHaveBeenCalledWith(
        expect.stringContaining('/tasks/bulk-unarchive'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });
});
