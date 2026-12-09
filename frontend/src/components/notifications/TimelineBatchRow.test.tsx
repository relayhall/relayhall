// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
  auth: { getToken: () => 'tok', clearToken: () => {} },
}));

vi.mock('../../hooks/usePrincipals', () => ({
  usePrincipals: () => ({ principals: [] }),
  useMyPrincipal: () => ({ me: { id: '11111111-1111-4111-8111-111111111111', handle: 'alice' }, loading: false }),
}));

vi.mock('../../contexts/ConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { displayName: 'RelayHall' } }),
}));

import { TimelineBatchRow } from './TimelineBatchRow';
import { TimelinePanel } from './TimelinePanel';
import type { TimelineItem } from './timeline';

const BATCH_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TASK_1 = '10000000-0000-4000-8000-000000000001';
const TASK_2 = '10000000-0000-4000-8000-000000000002';

function makeBatchItem(): TimelineItem {
  return {
    key: `batch:${BATCH_ID}:task.archived`,
    at: '2026-12-07T14:00:00.000000Z',
    kind: 'task',
    label: 'Task created, archived, or unarchived',
    object: { type: 'task', id: TASK_1, title: 'Ship 5.4 archive drawer' },
    project: { id: '90000000-0000-4000-8000-000000000009', name: 'RelayHall' },
    actor: { handle: 'alice' },
    detail: { name: 'task.archived', batchId: BATCH_ID, count: 2, cursor: '305' },
    batch: {
      batchId: BATCH_ID,
      eventName: 'task.archived',
      count: 2,
      items: [
        { id: TASK_1, title: 'Ship 5.4 archive drawer', status: 'archived', archiveDisposition: 'completed', projectId: '90000000-0000-4000-8000-000000000009', at: '2026-12-07T14:00:00.000000Z' },
        { id: TASK_2, title: 'Group bulk timeline rows', status: 'archived', archiveDisposition: 'completed', projectId: '90000000-0000-4000-8000-000000000009', at: '2026-12-07T13:59:59.000000Z' },
      ],
    },
  };
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('TimelineBatchRow and TimelinePanel batch grouping (5.4 Step 1)', () => {
  test('renders grouped batch card, expands task links, restores single or all tasks, and passes axe', async () => {
    const onRestored = vi.fn();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/tasks/bulk-unarchive')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            batchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            results: [
              { id: TASK_1, restored: true, restoredTo: 'completed', code: 'UNARCHIVED' },
              { id: TASK_2, restored: true, restoredTo: 'completed', code: 'UNARCHIVED' },
            ],
            restoredCount: 2,
            failedCount: 0,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });

    const { container } = render(
      <MemoryRouter>
        <main>
          <ol>
            <TimelineBatchRow item={makeBatchItem()} boardName="RelayHall" onRestored={onRestored} />
          </ol>
        </main>
      </MemoryRouter>,
    );

    expect(screen.getByText('alice archived 2 tasks')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Ship 5.4 archive drawer' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Show 2 tasks' }));
    expect(screen.getByRole('link', { name: 'Ship 5.4 archive drawer' })).toHaveAttribute('href', `/tasks/${TASK_1}`);
    expect(screen.getByRole('link', { name: 'Group bulk timeline rows' })).toHaveAttribute('href', `/tasks/${TASK_2}`);

    const audit = await axe.run(container);
    expect(audit.violations).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Restore all' }));
    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledWith([TASK_1, TASK_2], BATCH_ID);
    });
    expect(screen.getByRole('status')).toHaveTextContent('Restored 2 tasks');
    expect(screen.queryByRole('button', { name: 'Restore all' })).toBeNull();
  });

  test('supports per-row Restore inside an expanded batch', async () => {
    const onRestored = vi.fn();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, restoredTo: 'completed' }),
    });

    render(
      <MemoryRouter>
        <ol>
          <TimelineBatchRow item={makeBatchItem()} boardName="RelayHall" defaultExpanded onRestored={onRestored} />
        </ol>
      </MemoryRouter>,
    );

    const restoreBtns = screen.getAllByRole('button', { name: 'Restore' });
    expect(restoreBtns).toHaveLength(2);
    fireEvent.click(restoreBtns[0]);
    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledWith([TASK_1], BATCH_ID);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/tasks/${TASK_1}/unarchive`),
      expect.objectContaining({ method: 'POST' }),
    );
  });

  test('TimelinePanel reads ?batch= from URL, renders batch chip, auto-expands batch item, and queries server with batch=', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/projects')) return { ok: true, status: 200, json: async () => ({ projects: [] }) };
      if (url.includes('/notifications/timeline')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            items: [makeBatchItem()],
            nextCursor: null,
            hasMore: false,
            headCursor: { feed: '305', approvals: null, skills: null },
            lastSeen: '305',
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });

    render(
      <MemoryRouter initialEntries={[`/action-center?tab=timeline&type=task&batch=${BATCH_ID}`]}>
        <Routes>
          <Route path="/action-center" element={<TimelinePanel headPollMs={0} />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('alice archived 2 tasks')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Remove filter: Batch ${BATCH_ID.slice(0, 8)}` })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ship 5.4 archive drawer' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`batch=${BATCH_ID}`),
      expect.any(Object),
    );
  });

  test('retries transient 500 or retryable failure with the same Idempotency-Key and surfaces readBack drift with zero axe violations', async () => {
    const onRestored = vi.fn();
    let attempt = 0;
    const keys: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/tasks/bulk-unarchive')) {
        attempt += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        keys.push(headers['Idempotency-Key']);
        if (attempt === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              batchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              results: [
                { id: TASK_1, restored: true, restoredTo: 'completed', code: 'UNARCHIVED' },
                { id: TASK_2, restored: false, code: 'ASSIGNMENT_REFERENCE_BUSY' },
              ],
              restoredCount: 1,
              failedCount: 1,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            batchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            results: [
              { id: TASK_1, restored: true, restoredTo: 'completed', code: 'UNARCHIVED', carried: true },
              { id: TASK_2, restored: true, restoredTo: 'review', code: 'UNARCHIVED' },
            ],
            restoredCount: 2,
            failedCount: 0,
            readBack: {
              checked: 2,
              clean: false,
              drift: [{ id: TASK_2, field: 'status', expected: 'review', actual: 'archived' }],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });

    const { container } = render(
      <MemoryRouter>
        <main>
          <ol>
            <TimelineBatchRow item={makeBatchItem()} boardName="RelayHall" onRestored={onRestored} />
          </ol>
        </main>
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Restore all' }));
    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledWith([TASK_1, TASK_2], BATCH_ID);
    });
    expect(attempt).toBe(2);
    expect(keys[0]).toMatch(/^ui-bulk-unarchive-/);
    expect(keys[1]).toBe(keys[0]);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Read-back found 1 difference between the answer and the board:');
    expect(alert).toHaveTextContent(`${TASK_2} status: expected review, found archived`);

    const audit = await axe.run(container);
    expect(audit.violations).toEqual([]);
  });
});
