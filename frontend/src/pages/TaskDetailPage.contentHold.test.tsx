// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { TaskDetailPage } from './TaskDetailPage';
import { authenticatedFetch } from '../utils/auth';
import type { Task, TaskContentConsentResponse } from '../types/task';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const taskId = '9c2f53a1-1234-4c8d-9e74-5891d545d6d9';

const subscribe = vi.fn((_type: string, _handler: (data: any) => void) => vi.fn());

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: () => ({ subscribe }) }));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], success: vi.fn(), warning: vi.fn() }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { displayName: 'RelayHall' } }),
}));

function makeBaseTask(): Task {
  return {
    id: taskId,
    title: 'Updated Task Title',
    description: 'Updated description',
    definitionOfDone: ['Verify output'],
    constraints: ['Stay safe'],
    notes: 'Updated notes after confirmation',
    status: 'todo',
    priority: 'normal',
    subtasks: [{ id: 'st-1', text: 'Run checks', status: 'empty', completed: false }],
    links: [],
    autoStart: false,
    lifecycleAccess: {
      arm: { allowed: true, reason: null },
      park: { allowed: true, reason: null },
      claim: { allowed: true, reason: null },
    },
    blockedBy: [],
    dependsOn: [],
    project: 'RelayHall',
    phaseId: null,
    tags: ['cc5'],
    creatorPrincipalId: 'creator-1',
    ownerPrincipalId: 'agent-1',
    shepherdPrincipalId: 'shepherd-1',
    verifierPrincipalId: 'verifier-1',
    personalityId: 'pers-1',
    personality: { id: 'pers-1', slug: 'architect', name: 'Architect', color: 'blue', category: 'eng' } as any,
    created: '2026-12-01T10:00:00.000Z',
    updated: '2026-12-01T11:00:00.000Z',
  };
}

function makeOwnerConsentPayload(): TaskContentConsentResponse {
  return {
    success: true,
    taskId,
    enforced: true,
    currentDigest: 'd'.repeat(64),
    records: [
      {
        role: 'implementer',
        serviceId: 'svc-runner-1',
        serviceName: 'Dev Runner',
        selectability: 'on_approval',
        basis: 'connector_owner',
        namedByPrincipalId: 'owner-1',
        namedAt: '2026-12-01T09:00:00.000Z',
        consentedByPrincipalId: 'owner-1',
        consentedAt: '2026-12-01T09:30:00.000Z',
        since: '2026-12-01T10:45:00.000Z',
        differingFields: ['title', 'notes'],
        changes: [
          {
            field: 'title',
            since: '2026-12-01T10:45:00.000Z',
            changedByPrincipalId: 'editor-1',
            changedByHandle: 'alice',
          },
          {
            field: 'notes',
            since: '2026-12-01T10:50:00.000Z',
            changedByPrincipalId: 'editor-2',
            changedByHandle: 'bob',
          },
        ],
        fields: {
          title: {
            consentedValue: 'Original Title',
            consentedSha256: '1'.repeat(64),
            consentedByPrincipalId: 'owner-1',
            consentedAt: '2026-12-01T09:30:00.000Z',
            keptTextCleared: false,
            keptTextClearedAt: null,
            keptTextClearedReason: null,
            currentValue: 'Updated Task Title',
            currentSha256: '2'.repeat(64),
            differs: true,
            since: '2026-12-01T10:45:00.000Z',
            changedByPrincipalId: 'editor-1',
            changedByHandle: 'alice',
          },
          notes: {
            consentedValue: 'Original kept notes',
            consentedSha256: '3'.repeat(64),
            consentedByPrincipalId: 'owner-1',
            consentedAt: '2026-12-01T09:30:00.000Z',
            keptTextCleared: false,
            keptTextClearedAt: null,
            keptTextClearedReason: null,
            currentValue: 'Updated notes after confirmation',
            currentSha256: '4'.repeat(64),
            differs: true,
            since: '2026-12-01T10:50:00.000Z',
            changedByPrincipalId: 'editor-2',
            changedByHandle: 'bob',
          },
        },
      },
    ],
  };
}

let currentTask: Task = makeBaseTask();
let consentResponse: TaskContentConsentResponse = makeOwnerConsentPayload();
let nextConfirmShould409 = false;
let recordedCalls: Array<{ method: string; url: string; body: any }> = [];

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
  vi.resetAllMocks();
  recordedCalls = [];
  nextConfirmShould409 = false;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  subscribe.mockReturnValue(vi.fn());
  currentTask = makeBaseTask();
  consentResponse = makeOwnerConsentPayload();

  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (method !== 'GET') recordedCalls.push({ method, url, body });

    if (method === 'GET' && url.endsWith(`/tasks/${taskId}`)) {
      return new Response(JSON.stringify({ success: true, task: currentTask }), { status: 200 });
    }
    if (method === 'GET' && url.endsWith(`/tasks/${taskId}/content-consent`)) {
      return new Response(JSON.stringify(consentResponse), { status: 200 });
    }
    if (method === 'POST' && url.endsWith(`/tasks/${taskId}/content-confirm`)) {
      if (nextConfirmShould409) {
        nextConfirmShould409 = false;
        consentResponse.records[0].fields.notes.currentValue = 'Changed while reviewing';
        consentResponse.records[0].fields.notes.currentSha256 = '5'.repeat(64);
        return new Response(
          JSON.stringify({
            success: false,
            code: 'CONTENT_CHANGED_SINCE_VIEW',
            message: 'Task content changed since view (notes)',
          }),
          { status: 409 },
        );
      }
      const fields = Array.isArray(body?.fields) ? body.fields : consentResponse.records[0].differingFields;
      for (const f of fields) {
        if (consentResponse.records[0].fields[f]) {
          consentResponse.records[0].fields[f].differs = false;
          consentResponse.records[0].fields[f].consentedValue = consentResponse.records[0].fields[f].currentValue;
          consentResponse.records[0].fields[f].consentedSha256 = consentResponse.records[0].fields[f].currentSha256;
        }
      }
      consentResponse.records[0].differingFields = consentResponse.records[0].differingFields.filter(
        f => !fields.includes(f),
      );
      if (consentResponse.records[0].differingFields.length === 0) {
        currentTask = { ...currentTask, contentHold: { held: false } };
      } else if (currentTask.contentHold?.roles?.[0]) {
        currentTask = {
          ...currentTask,
          contentHold: {
            ...currentTask.contentHold,
            roles: [
              {
                ...currentTask.contentHold.roles[0],
                differingFields: consentResponse.records[0].differingFields,
              },
            ],
          },
        };
      }
      return new Response(JSON.stringify({ success: true, enforced: true }), { status: 200 });
    }
    if (method === 'POST' && url.endsWith(`/tasks/${taskId}/content-consent/discard`)) {
      const f = body?.field || 'notes';
      consentResponse.records[0].fields[f].keptTextCleared = true;
      consentResponse.records[0].fields[f].keptTextClearedReason = 'discard';
      consentResponse.records[0].fields[f].consentedValue = null;
      return new Response(JSON.stringify({ success: true, cleared: true }), { status: 200 });
    }
    if (method === 'PATCH' && url.endsWith(`/tasks/${taskId}`)) {
      currentTask = { ...currentTask, ...body };
      return new Response(
        JSON.stringify({
          success: true,
          task: currentTask,
          warnings: [
            {
              code: 'TASK_CONTENT_MAY_HOLD',
              message: 'Your change may hold this Task until it is confirmed.',
            },
          ],
        }),
        { status: 200 },
      );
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
    if (url.includes('/services')) {
      return new Response(JSON.stringify({ success: true, services: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, result: { executions: [] } }), { status: 200 });
  });
});

describe('TaskDetailPage CC-5 content hold, diff/confirm/discard, warnings & verifier return', () => {
  it('renders generic non-disclosing banner for non-readers without owner/connector/field details', async () => {
    currentTask = {
      ...makeBaseTask(),
      contentHold: { held: true, message: 'This Task is waiting for a confirmation.' },
    };
    renderTaskDetail();

    const banner = await screen.findByTestId('task-content-hold-banner');
    expect(banner).toHaveTextContent('This Task is waiting for a confirmation.');
    expect(screen.queryByTestId('task-content-review-btn')).toBeNull();
    expect(banner.textContent).not.toMatch(/Dev Runner|Implementer|alice|title|notes/i);
  });

  it('hides banner completely for non-readers when held is false', async () => {
    currentTask = { ...makeBaseTask(), contentHold: { held: false } };
    renderTaskDetail();

    await screen.findByRole('heading', { name: 'Updated Task Title' });
    expect(screen.queryByTestId('task-content-hold-banner')).toBeNull();
  });

  it('shows owner hold details, opens side-by-side diff, supports discard/409-reload/confirm', async () => {
    currentTask = {
      ...makeBaseTask(),
      contentHold: {
        held: true,
        enforced: true,
        roles: [
          {
            role: 'implementer',
            serviceId: 'svc-runner-1',
            serviceName: 'Dev Runner',
            differingFields: ['title', 'notes'],
            since: '2026-12-01T10:45:00.000Z',
            changes: [
              { field: 'title', since: '2026-12-01T10:45:00.000Z', changedByPrincipalId: 'editor-1', changedByHandle: 'alice' },
              { field: 'notes', since: '2026-12-01T10:50:00.000Z', changedByPrincipalId: 'editor-2', changedByHandle: 'bob' },
            ],
          },
        ],
      },
    };
    renderTaskDetail();

    const banner = await screen.findByTestId('task-content-hold-banner');
    expect(banner).toHaveTextContent('Implementer (Dev Runner)');
    expect(banner).toHaveTextContent('Title, Notes');
    expect(banner).toHaveTextContent('by alice, bob');

    fireEvent.click(screen.getByTestId('task-content-review-btn'));
    const diffPanel = await screen.findByTestId('task-content-diff-panel');
    expect(await within(diffPanel).findByText('Original Title')).toBeInTheDocument();
    expect(within(diffPanel).getByText('Original kept notes')).toBeInTheDocument();
    expect(within(diffPanel).getByText('Changed by alice', { exact: false })).toBeInTheDocument();

    // Discard kept text for notes without confirming
    fireEvent.click(screen.getByTestId('task-content-discard-implementer-notes'));
    await waitFor(() => {
      expect(within(diffPanel).getByText(/Old kept text discarded \(discard\)/)).toBeInTheDocument();
    });

    // Confirm fails with 409 CONTENT_CHANGED_SINCE_VIEW, shows error & refetches latest SHA
    nextConfirmShould409 = true;
    fireEvent.click(screen.getByTestId('task-content-confirm-implementer-notes'));
    await waitFor(() => {
      expect(within(diffPanel).getByRole('alert')).toHaveTextContent('Task content changed since view (notes)');
      expect(within(diffPanel).getByText('Changed while reviewing')).toBeInTheDocument();
    });

    // Confirm all with refreshed digests clears the hold
    fireEvent.click(screen.getByTestId('task-content-confirm-all-implementer'));
    await waitFor(() => {
      const confirmCall = [...recordedCalls].reverse().find(c => c.url.endsWith(`/tasks/${taskId}/content-confirm`));
      expect(confirmCall?.body).toEqual({
        role: 'implementer',
        consentDigests: {
          title: '2'.repeat(64),
          notes: '5'.repeat(64),
        },
      });
      expect(screen.getByText('Confirmed all changed fields for Implementer.')).toBeInTheDocument();
    });
  });

  it('displays non-disclosing may-hold warning after PATCH and submits atomic verifier return feedback', async () => {
    currentTask = { ...makeBaseTask(), status: 'review' };
    renderTaskDetail();

    const returnBtn = await screen.findByTestId('task-verifier-return-btn');
    fireEvent.click(returnBtn);
    const form = await screen.findByTestId('task-verifier-return-form');

    fireEvent.change(within(form).getByPlaceholderText(/Explain what needs fixing/), {
      target: { value: 'Add regression test for 409' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Return Task' }));

    await waitFor(() => {
      const patchCall = recordedCalls.find(c => c.method === 'PATCH' && c.url.endsWith(`/tasks/${taskId}`));
      expect(patchCall?.body).toEqual({
        status: 'todo',
        feedback: 'Add regression test for 409',
      });
      expect(screen.getByText('Your change may hold this Task until it is confirmed.')).toBeInTheDocument();
    });
  });

  it('renders content hold banner and diff panel outside sticky header to avoid scroll lock', async () => {
    currentTask = {
      ...makeBaseTask(),
      contentHold: {
        held: true,
        enforced: true,
        roles: [
          {
            role: 'implementer',
            serviceId: 'svc-runner-1',
            serviceName: 'Dev Runner',
            differingFields: ['title', 'notes'],
            since: '2026-12-01T10:45:00.000Z',
            changes: [{ field: 'title', since: '2026-12-01T10:45:00.000Z', changedByPrincipalId: 'editor-1', changedByHandle: 'alice' }],
          },
        ],
      },
    };
    const { container } = renderTaskDetail();

    const banner = await screen.findByTestId('task-content-hold-banner');
    const stickyHeader = container.querySelector('header.task-detail-page-header');
    expect(stickyHeader).not.toBeNull();
    expect(stickyHeader?.contains(banner)).toBe(false);

    fireEvent.click(screen.getByTestId('task-content-review-btn'));
    const diffPanel = await screen.findByTestId('task-content-diff-panel');
    expect(stickyHeader?.contains(diffPanel)).toBe(false);
    expect((await within(diffPanel).findAllByText('Previously approved')).length).toBeGreaterThan(0);
    expect(within(diffPanel).getAllByText('Current task content').length).toBeGreaterThan(0);
  });

  it('suppresses content hold banner completely when enforced is false and held is false', async () => {
    currentTask = {
      ...makeBaseTask(),
      contentHold: {
        held: false,
        wouldHold: true,
        enforced: false,
        roles: [
          {
            role: 'implementer',
            serviceId: 'svc-runner-1',
            serviceName: 'Dev Runner',
            differingFields: ['title', 'description'],
            since: null,
            changes: [],
          },
        ],
      },
    };
    renderTaskDetail();

    await screen.findByRole('heading', { name: 'Updated Task Title' });
    expect(screen.queryByTestId('task-content-hold-banner')).toBeNull();
  });

  it('renders concise initial approval card without fake empty diffs when no prior baseline exists', async () => {
    currentTask = {
      ...makeBaseTask(),
      contentHold: {
        held: true,
        enforced: true,
        roles: [
          {
            role: 'implementer',
            serviceId: 'svc-runner-1',
            serviceName: 'Dev Runner',
            differingFields: ['title', 'description', 'tags'],
            since: null,
            changes: [],
          },
        ],
      },
    };
    consentResponse = {
      success: true,
      taskId,
      enforced: true,
      currentDigest: 'a'.repeat(64),
      records: [
        {
          role: 'implementer',
          serviceId: 'svc-runner-1',
          serviceName: 'Dev Runner',
          selectability: 'personal',
          basis: 'owner',
          namedByPrincipalId: 'owner-1',
          namedAt: '2026-12-01T09:00:00.000Z',
          consentedByPrincipalId: null,
          consentedAt: null,
          since: null,
          differingFields: ['title', 'description', 'tags'],
          changes: [],
          fields: {
            title: {
              consentedValue: null,
              consentedSha256: null,
              consentedByPrincipalId: null,
              consentedAt: null,
              keptTextCleared: false,
              keptTextClearedAt: null,
              keptTextClearedReason: null,
              currentValue: 'Updated Task Title',
              currentSha256: '1'.repeat(64),
              differs: true,
            },
            description: {
              consentedValue: null,
              consentedSha256: null,
              consentedByPrincipalId: null,
              consentedAt: null,
              keptTextCleared: false,
              keptTextClearedAt: null,
              keptTextClearedReason: null,
              currentValue: '',
              currentSha256: '2'.repeat(64),
              differs: true,
            },
            tags: {
              consentedValue: null,
              consentedSha256: null,
              consentedByPrincipalId: null,
              consentedAt: null,
              keptTextCleared: false,
              keptTextClearedAt: null,
              keptTextClearedReason: null,
              currentValue: [],
              currentSha256: '3'.repeat(64),
              differs: true,
            },
          },
        },
      ],
    };
    renderTaskDetail();

    fireEvent.click(await screen.findByTestId('task-content-review-btn'));
    const diffPanel = await screen.findByTestId('task-content-diff-panel');
    expect(
      await within(diffPanel).findByText(/Initial approval needed — no fields were changed; confirming approves current task content for this connector \(nothing is edited or cleared\)/),
    ).toBeInTheDocument();
    expect(within(diffPanel).queryByTestId('task-content-diff-field-title')).toBeNull();
    expect(within(diffPanel).queryByText(/Unknown editor/)).toBeNull();
    expect(within(diffPanel).queryByText('(empty)')).toBeNull();

    fireEvent.click(within(diffPanel).getByRole('button', { name: 'Approve current content for connector' }));
    await waitFor(() => {
      const confirmCall = [...recordedCalls].reverse().find(c => c.url.endsWith(`/tasks/${taskId}/content-confirm`));
      expect(confirmCall?.body).toEqual({
        role: 'implementer',
        consentDigests: {
          title: '1'.repeat(64),
          description: '2'.repeat(64),
          tags: '3'.repeat(64),
        },
      });
    });
  });

  it('hides empty-on-both-sides fields and omits Unknown editor on post-consent edits', async () => {
    currentTask = {
      ...makeBaseTask(),
      contentHold: {
        held: true,
        enforced: true,
        roles: [
          {
            role: 'implementer',
            serviceId: 'svc-runner-1',
            serviceName: 'Dev Runner',
            differingFields: ['title', 'tags'],
            since: '2026-12-01T10:45:00.000Z',
            changes: [{ field: 'title', since: '2026-12-01T10:45:00.000Z', changedByPrincipalId: null, changedByHandle: null }],
          },
        ],
      },
    };
    consentResponse = {
      ...makeOwnerConsentPayload(),
      records: [
        {
          ...makeOwnerConsentPayload().records[0],
          differingFields: ['title', 'tags'],
          fields: {
            title: {
              ...makeOwnerConsentPayload().records[0].fields.title,
              changedByPrincipalId: null,
              changedByHandle: null,
            },
            tags: {
              consentedValue: null,
              consentedSha256: null,
              consentedByPrincipalId: 'owner-1',
              consentedAt: '2026-12-01T09:30:00.000Z',
              keptTextCleared: false,
              keptTextClearedAt: null,
              keptTextClearedReason: null,
              currentValue: [],
              currentSha256: '9'.repeat(64),
              differs: true,
            },
          },
        },
      ],
    };
    renderTaskDetail();

    fireEvent.click(await screen.findByTestId('task-content-review-btn'));
    const diffPanel = await screen.findByTestId('task-content-diff-panel');
    expect(await within(diffPanel).findByTestId('task-content-diff-field-title')).toBeInTheDocument();
    expect(within(diffPanel).queryByTestId('task-content-diff-field-tags')).toBeNull();
    expect(within(diffPanel).queryByText(/Unknown editor/)).toBeNull();
    expect(within(diffPanel).getAllByText('Previously approved').length).toBeGreaterThan(0);
    expect(within(diffPanel).getAllByText('Current task content').length).toBeGreaterThan(0);
  });

  it('requires at least 12 characters of feedback when returning a Task for changes', async () => {
    currentTask = { ...makeBaseTask(), status: 'review' };
    renderTaskDetail();

    fireEvent.click(await screen.findByTestId('task-verifier-return-btn'));
    const form = await screen.findByTestId('task-verifier-return-form');
    const textarea = within(form).getByPlaceholderText(/Explain what needs fixing/);
    const submit = within(form).getByRole('button', { name: 'Return Task' });

    fireEvent.change(textarea, { target: { value: 'Too short' } });
    expect(submit).toBeDisabled();
    expect(form).toHaveTextContent('at least 12 characters (9 so far)');

    fireEvent.change(textarea, { target: { value: 'Needs unit tests for 409' } });
    expect(submit).toBeEnabled();
    expect(form).toHaveTextContent('Feedback is ready to send.');
  });
});
