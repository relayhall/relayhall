// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { TaskDetailPage } from './TaskDetailPage';
import { authenticatedFetch } from '../utils/auth';
import { clearConnectorOptionCaches } from '../hooks/useConnectorOptions';
import type { Task } from '../types/task';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const taskId = '8ede2a98-de8f-4cfb-9e74-5891d545d6d9';
const LOCK_REASON =
  'This Task is being worked on. Its text cannot be changed until the run ends or the Task is released.';

const subscribe = vi.fn((_type: string, _handler: (data: any) => void) => vi.fn());

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: () => ({ subscribe }) }));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: vi.fn(), warning: vi.fn() }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { displayName: 'RelayHall' } }),
}));

function makeTask(locked: boolean): Task {
  return {
    id: taskId,
    title: 'Claimed Task',
    description: 'Initial overview',
    definitionOfDone: ['Verify output'],
    constraints: ['Stay read-only for outsiders'],
    notes: 'Original notes',
    status: 'in-progress',
    priority: 'normal',
    subtasks: [{ id: 'st-1', text: 'Run checks', status: 'empty', completed: false }],
    links: [{ type: 'doc', title: 'Spec', url: 'https://example.com/spec' }],
    autoStart: false,
    lifecycleAccess: {
      arm: { allowed: true, reason: null },
      park: { allowed: true, reason: null },
      claim: { allowed: false, reason: 'ALREADY_CLAIMED' },
    },
    // Card b3d8b1d5: the server's role-edit hint for this viewer.
    roleEditAccess: { shepherd: { allowed: true, reason: null }, verifier: { allowed: true, reason: null } },
    blockedBy: [],
    dependsOn: [],
    project: 'RelayHall',
    phaseId: null,
    tags: ['cc4'],
    creatorPrincipalId: 'creator-1',
    ownerPrincipalId: 'agent-1',
    shepherdPrincipalId: 'shepherd-1',
    verifierPrincipalId: 'verifier-1',
    executionProfile: {
      serviceId: 'svc-1',
      descriptorVersion: 1,
      options: { model: 'sonnet', effort: 'high' },
    },
    personalityId: 'pers-1',
    personality: { id: 'pers-1', slug: 'architect', name: 'Architect', color: 'blue', category: 'eng' } as any,
    textLock: locked ? { locked: true, reason: LOCK_REASON } : { locked: false },
    created: '2026-12-01T10:00:00.000Z',
    updated: '2026-12-01T11:00:00.000Z',
  };
}

let currentTask: Task = makeTask(true);

function renderTaskDetail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/tasks/${taskId}`]}>
        <Routes>
          <Route path="/tasks/:taskId" element={<TaskDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

beforeEach(() => {
  sessionStorage.clear();
  clearConnectorOptionCaches();
  vi.resetAllMocks();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  subscribe.mockReturnValue(vi.fn());
  currentTask = makeTask(true);
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith(`/tasks/${taskId}`)) {
      return new Response(JSON.stringify({ success: true, task: currentTask }), { status: 200 });
    }
    if (url.endsWith(`/tasks/${taskId}/dependencies`)) {
      return new Response(JSON.stringify({ success: true, dependsOn: [], blockedBy: [] }), { status: 200 });
    }
    if (url.includes('/projects?')) {
      return new Response(JSON.stringify({ success: true, projects: [{ id: 'project-1', name: 'RelayHall' }] }), { status: 200 });
    }
    if (url.endsWith('/projects/project-1/phases')) {
      return new Response(JSON.stringify({ success: true, phases: [] }), { status: 200 });
    }
    if (url.endsWith('/personalities')) {
      return new Response(JSON.stringify({ success: true, personalities: [{ id: 'pers-1', name: 'Architect', slug: 'architect' }] }), { status: 200 });
    }
    if (url.endsWith(`/tasks/activity?ids=${taskId}`)) {
      return new Response(JSON.stringify({ success: true, observedAt: new Date().toISOString(), staleAfterMs: 540000, activity: [] }), { status: 200 });
    }
    if (url.includes('/tasks/') && url.includes('/reports')) {
      return new Response(JSON.stringify({ success: true, reports: [], pagination: { limit: 50, offset: 0, total: 0, returned: 0, hasMore: false, nextCursor: null } }), { status: 200 });
    }
    if (url.includes('/reports?taskId=')) {
      return new Response(JSON.stringify({ success: true, reports: [] }), { status: 200 });
    }
    if (url.includes('/timeline')) {
      return new Response(JSON.stringify({ success: true, events: [] }), { status: 200 });
    }
    if (url.endsWith('/principals/me')) {
      return new Response(JSON.stringify({ success: true, principal: { id: 'viewer-human-1', role: 'user' } }), { status: 200 });
    }
    if (url.endsWith('/principals')) {
      return new Response(JSON.stringify({ success: true, principals: [] }), { status: 200 });
    }
    if (url.includes('/native-reviews')) {
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }
    if (url.includes('/services/svc-1/descriptor')) {
      return new Response(
        JSON.stringify({
          success: true,
          descriptorVersion: {
            version: 1,
            retiredAt: null,
            descriptor: {
              options: [
                { key: 'model', type: 'string', label: 'Worker model' },
                {
                  key: 'effort',
                  type: 'enum',
                  label: 'Worker effort',
                  values: [
                    { value: 'low', label: 'Low' },
                    { value: 'high', label: 'High' },
                  ],
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes('/services')) {
      return new Response(
        JSON.stringify({
          success: true,
          services: [
            {
              id: 'svc-1',
              slug: 'worker-runner',
              name: 'Worker Runner',
              principalId: 'agent-1',
              currentDescriptorVersion: 1,
              selectability: 'shared',
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ success: true, result: { executions: [] } }), { status: 200 });
  });
});

describe('TaskDetailPage CC-4 text lock read-only mode', () => {
  it('disables sealed text editors and shows lock reason while keeping status, subtask ticks, and roles enabled', async () => {
    currentTask = makeTask(true);
    renderTaskDetail();

    const banner = await screen.findByTestId('task-text-lock-banner');
    expect(banner).toHaveTextContent(LOCK_REASON);

    for (const label of [
      'Edit title',
      'Edit Project',
      'Edit Phase',
      'Edit Tags',
      'Edit Links',
      'Edit Description',
      'Edit Definition of done',
      'Edit Constraints',
      'Edit Notes',
    ]) {
      const btn = screen.getByRole('button', { name: label });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute('title', LOCK_REASON);
    }

    // Subtask text edit & add are disabled, while subtask status transition stays enabled.
    expect(screen.queryByRole('button', { name: 'Edit subtask' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Subtask text locked while claimed')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add subtask' })).toBeDisabled();
    expect(screen.getByLabelText(/Lifecycle action for Run checks/i)).toBeEnabled();

    // Non-sealed Task controls stay enabled.
    expect(screen.getByLabelText('Status')).toBeEnabled();
    expect(screen.getByLabelText('Priority')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Arm' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Edit Due' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Edit Shepherd' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Edit Verifier' })).toBeEnabled();

    // Unified Execution & Roles panel disables Assignee personality while keeping model/effort enabled.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Worker execution' }));
    await waitFor(() => expect(screen.getByLabelText('Worker personality')).toBeDisabled());
    expect(screen.getByLabelText('Worker model')).toBeEnabled();
    expect(screen.getByLabelText('Worker effort')).toBeEnabled();
  });

  it('keeps all editors enabled when viewer is unlocked (owner chain or claim ended)', async () => {
    currentTask = makeTask(false);
    renderTaskDetail();

    await screen.findByRole('heading', { name: 'Claimed Task' });
    expect(screen.queryByTestId('task-text-lock-banner')).not.toBeInTheDocument();

    for (const label of [
      'Edit title',
      'Edit Project',
      'Edit Tags',
      'Edit Links',
      'Edit Description',
      'Edit Definition of done',
      'Edit Constraints',
      'Edit Notes',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeEnabled();
    }
    expect(screen.getByRole('button', { name: 'Edit subtask' })).toBeEnabled();
    expect(screen.getByPlaceholderText('Add a subtask')).toBeEnabled();
  });
});
