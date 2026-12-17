// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { VerifyDispatchPanel, type VerifyDispatchInspection } from './VerifyDispatchPanel';
import { ActionList } from '../notifications/ActionList';
import { authenticatedFetch } from '../../utils/auth';
import { actionItems, workBucketOf, type ActionItem } from '../notifications/notifications';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });

const TASK_ID = '11111111-1111-4111-8111-111111111111';

function makeInspection(overrides: Partial<VerifyDispatchInspection> = {}): VerifyDispatchInspection {
  return {
    scope: {
      scopeKind: 'task',
      scopeKey: 'task',
      subtaskId: null,
      subtaskIndex: null,
      subtaskTitle: null,
      evidenceRevision: 'task:1111@2026-12-13T09:00:00.000Z#deadbeef1234',
      evidenceDigest: 'deadbeef'.repeat(8),
      permittedActions: ['inspect', 'approve', 'reject', 'escalate'],
      neverCompleteParent: true,
      neverCompleteSiblings: true,
      parentState: {
        status: 'review',
        attemptCount: 0,
        maxRetries: 3,
        subtaskCount: 2,
        serviceVerifierId: '33333333-3333-4333-8333-333333333333',
        nativeReviewActiveState: null,
      },
      interactionSummary: {
        serviceVerifierAuthority: 'Bound to assigned Verifier 33333333-3333-4333-8333-333333333333 (independent from implementer=true)',
        nativeReviewCoexistence: 'No conflicting active native review; configured Verifier dispatch is clear to coordinate.',
        actionCenterBucket: 'agent_pending',
      },
      usingDefaultCriteria: true,
      effectiveSuccessCriteria: [
        'Deliverable matches the Task Description and accepted requirements.',
        'Completed Subtasks align with the parent Task scope and expected outputs.',
      ],
    },
    eligibility: {
      hasAssignedVerifier: true,
      verifierHandle: 'antigravity-verifier',
      independentFromImplementation: true,
      hasUsableCredential: true,
      profileValid: true,
      isCodexCliProfile: false,
      targetHarness: 'antigravity',
      executionConfig: {
        connectorId: '55555555-5555-4555-8555-555555555555',
        connectorName: 'Antigravity Verifier',
        harness: 'antigravity',
        model: 'gemini-3-pro',
        effort: 'high',
        personalityId: null,
        personalityName: null,
        deliveryMode: 'webhook',
      },
      deviceAvailable: true,
      hasMissingWorker: false,
      ownerOrSecurityOnly: false,
      nativeReviewConflict: false,
      reasons: [],
    },
    recommendedChannel: 'connector',
    dispatches: [],
    ...overrides,
  };
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const subtasks = [
    { id: 11, index: 0, title: 'Build VerifyDispatch endpoint', status: 'review' },
    { id: 102, index: 1, title: 'Write UI triage controls', status: 'in-progress' },
  ];
  return render(
    <QueryClientProvider client={client}>
      <VerifyDispatchPanel taskId={TASK_ID} subtasks={subtasks} />
    </QueryClientProvider>,
  );
}

describe('VerifyDispatchPanel & Action Center owner triage buckets', () => {
  test('renders Codex CLI eligibility, switches to isolated Subtask scope, dispatches, and passes axe accessibility', async () => {
    const calls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'GET' && url.includes('scopeKind=subtask')) {
        return new Response(
          JSON.stringify({
            success: true,
            ...makeInspection({
              scope: {
                ...makeInspection().scope,
                scopeKind: 'subtask',
                scopeKey: 'subtask:11',
                subtaskId: 11,
                subtaskIndex: 0,
                subtaskTitle: 'Build VerifyDispatch endpoint',
                evidenceRevision: 'subtask:11@2026-12-13T09:00:00.000Z#cafebabe1234',
                permittedActions: ['inspect', 'approve_subtask', 'reject_subtask', 'escalate_subtask'],
              },
              dispatches: [
                {
                  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                  taskId: TASK_ID,
                  subtaskId: 11,
                  scopeKind: 'subtask',
                  scopeKey: 'subtask:11',
                  occurrenceKey: 'occ-sub-11',
                  evidenceRevision: 'subtask:11@2026-12-13T09:00:00.000Z#cafebabe1234',
                  evidenceDigest: 'cafebabe'.repeat(8),
                  permittedActions: ['inspect', 'approve_subtask', 'reject_subtask', 'escalate_subtask'],
                  parentState: makeInspection().scope.parentState,
                  verifierPrincipalId: '33333333-3333-4333-8333-333333333333',
                  serviceId: '55555555-5555-4555-8555-555555555555',
                  dispatchChannel: 'connector',
                  runId: 'verify-dddddddd',
                  codexRunId: 'verify-dddddddd',
                  targetHarness: 'antigravity',
                  state: 'running',
                  queueBucket: 'agent_working',
                  humanRequiredReason: null,
                  ackCount: 1,
                  ackedAt: '2026-12-13T09:01:00.000Z',
                  startedAt: '2026-12-13T09:01:02.000Z',
                  finishedAt: null,
                  verdict: null,
                  reworkFeedback: null,
                  reconciliationReason: null,
                  createdAt: '2026-12-13T09:00:30.000Z',
                },
              ],
            }),
          }),
          { status: 200 },
        );
      }
      if (method === 'POST') {
        return new Response(JSON.stringify({ success: true, replayed: false }), { status: 201 });
      }
      return new Response(JSON.stringify({ success: true, ...makeInspection() }), { status: 200 });
    });

    const { container } = renderPanel();
    expect(await screen.findByText('Eligible · Antigravity Verifier')).toBeInTheDocument();
    expect(screen.getByText(/gemini-3-pro · effort:high/)).toBeInTheDocument();
    expect(screen.getByText(/Webhook doorbell/)).toBeInTheDocument();
    expect(screen.getByText(/Built-in default baseline/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Review scope'), { target: { value: 'subtask' } });
    expect(await screen.findByText(/approve_subtask/)).toBeInTheDocument();
    expect(screen.getByText(/Subtask #11 · running/)).toBeInTheDocument();
    expect(screen.getByText(/verify-dddddddd/)).toBeInTheDocument();

    const btn = screen.getByRole('button', { name: 'Dispatch verification' });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(calls.some((c) => c.startsWith('POST ') && c.includes('/verify-dispatch'))).toBe(true);
    });

    const results = await axe.run(container);
    expect(results.violations).toEqual([]);
  });

  test('renders human-only boundary and disables Codex dispatch on owner/security items', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async () =>
      new Response(
        JSON.stringify({
          success: true,
          ...makeInspection({
            recommendedChannel: 'human_only',
            eligibility: {
              ...makeInspection().eligibility,
              ownerOrSecurityOnly: true,
              reasons: ['Owner-only, security, or deployment approval stays with the human decision maker.'],
            },
            scope: {
              ...makeInspection().scope,
              interactionSummary: {
                ...makeInspection().scope.interactionSummary,
                actionCenterBucket: 'human_required',
              },
            },
          }),
        }),
        { status: 200 },
      ),
    );

    renderPanel();
    expect(await screen.findByText('Human owner / security only')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dispatch verification' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Queue in Human required' })).toBeEnabled();
  });

  test('ActionList separates Agent pending, Agent working, and Human required without hiding seen unhandled items', async () => {
    const items: ActionItem[] = [
      {
        key: 'verify:11111111-1111-4111-8111-111111111111',
        kind: 'verify',
        reasons: ['native-review'],
        since: '2026-12-13T09:00:00Z',
        object: { type: 'task', id: '11111111-1111-4111-8111-111111111111', title: 'Task awaiting Codex ack' },
        project: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'RelayHall Core' },
        href: '/tasks/11111111-1111-4111-8111-111111111111',
        detail: { agentStatus: 'agent_pending' },
        seen: true,
      },
      {
        key: 'verify:22222222-2222-4222-8222-222222222222',
        kind: 'verify',
        reasons: ['native-review'],
        since: '2026-12-13T09:01:00Z',
        object: { type: 'task', id: '22222222-2222-4222-8222-222222222222', title: 'Subtask under Codex verification' },
        project: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'RelayHall Core' },
        href: '/tasks/22222222-2222-4222-8222-222222222222',
        detail: { agentStatus: 'agent_working' },
        seen: false,
      },
      {
        key: 'verify:33333333-3333-4333-8333-333333333333',
        kind: 'verify',
        reasons: ['no-verifier'],
        since: '2026-12-13T09:02:00Z',
        object: { type: 'task', id: '33333333-3333-4333-8333-333333333333', title: 'Production security approval' },
        project: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'RelayHall Core' },
        href: '/tasks/33333333-3333-4333-8333-333333333333',
        detail: {},
        seen: false,
      },
    ];

    vi.mocked(authenticatedFetch).mockImplementation(async () =>
      new Response(
        JSON.stringify({
          success: true,
          generatedAt: '2026-12-13T09:05:00Z',
          counts: { decision: 0, verify: 3, stuck: 0, skill: 0, adjust: 0, total: 3, unseen: 2 },
          capped: { decision: false, verify: false, stuck: false, skill: false, adjust: false },
          items,
        }),
        { status: 200 },
      ),
    );

    expect(workBucketOf(items[0])).toBe('agent_pending');
    expect(workBucketOf(items[1])).toBe('agent_working');
    expect(workBucketOf(items[2])).toBe('human_required');

    render(
      <MemoryRouter>
        <ActionList />
      </MemoryRouter>,
    );
    await actionItems.refresh().catch(() => undefined);

    const bar = await screen.findByTestId('action-list-buckets');
    expect(bar).toHaveTextContent('All open (3)');
    expect(bar).toHaveTextContent('Agent pending (1)');
    expect(bar).toHaveTextContent('Agent working (1)');
    expect(bar).toHaveTextContent('Human required (1)');

    fireEvent.click(screen.getByRole('button', { name: 'Agent pending (1)' }));
    expect(screen.getByText('Task awaiting Codex ack')).toBeInTheDocument();
    expect(screen.queryByText('Subtask under Codex verification')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Human required (1)' }));
    expect(screen.getByText('Production security approval')).toBeInTheDocument();
  });

  test('auto-selects first subtask when subtasks load asynchronously after initial empty render', async () => {
    const urls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('scopeKind=subtask')) {
        return new Response(JSON.stringify({
          success: true,
          ...makeInspection({
            scope: {
              ...makeInspection().scope,
              scopeKind: 'subtask',
              scopeKey: 'subtask:42',
              subtaskId: 42,
              subtaskIndex: 0,
              subtaskTitle: 'Async loaded slice',
              permittedActions: ['inspect', 'approve_subtask', 'reject_subtask'],
            },
          }),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, ...makeInspection() }), { status: 200 });
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <VerifyDispatchPanel taskId={TASK_ID} subtasks={[]} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Eligible · Antigravity Verifier')).toBeInTheDocument();

    view.rerender(
      <QueryClientProvider client={client}>
        <VerifyDispatchPanel
          taskId={TASK_ID}
          subtasks={[{ id: 42, index: 0, title: 'Async loaded slice', status: 'review' }]}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText('Review scope'), { target: { value: 'subtask' } });
    expect(await screen.findByText(/approve_subtask/)).toBeInTheDocument();
    expect(urls.some((u) => u.includes('scopeKind=subtask&subtaskId=42'))).toBe(true);
  });

  test('fab56dff: VerifyDispatchPanel separates compact scalar meta-strip from full-width prose-stack blocks', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async () =>
      new Response(
        JSON.stringify({
          success: true,
          ...makeInspection({
            dispatches: [
              {
                id: 'disp-ux-1',
                taskId: TASK_ID,
                subtaskId: null,
                scopeKind: 'task',
                scopeKey: 'task',
                occurrenceKey: 'occ-ux-1',
                evidenceRevision: 'task:1111@2026-12-16T18:30:00.000Z#cafebabe1234',
                evidenceDigest: 'cafebabe'.repeat(8),
                permittedActions: ['inspect', 'approve', 'reject', 'escalate'],
                parentState: makeInspection().scope.parentState,
                verifierPrincipalId: '33333333-3333-4333-8333-333333333333',
                serviceId: '55555555-5555-4555-8555-555555555555',
                dispatchChannel: 'connector',
                runId: 'verify-ux-1',
                codexRunId: 'verify-ux-1',
                targetHarness: 'antigravity',
                state: 'completed',
                queueBucket: 'resolved',
                humanRequiredReason: null,
                ackCount: 1,
                ackedAt: '2026-12-16T18:31:00.000Z',
                startedAt: '2026-12-16T18:31:02.000Z',
                finishedAt: '2026-12-16T18:35:00.000Z',
                verdict: { decision: 'reject', summary: 'Long verdict explanation across full width.' },
                reworkFeedback: 'Full-width rework instructions.',
                reconciliationReason: 'Evidence revision matched.',
                createdAt: '2026-12-16T18:30:30.000Z',
              },
            ],
          }),
        }),
        { status: 200 },
      ),
    );

    renderPanel();
    await screen.findByText('Eligible · Antigravity Verifier');
    const panel = screen.getByTestId('verify-dispatch-panel');
    const dtTerms = (el: Element | null) => Array.from(el?.querySelectorAll('dt') ?? []).map(node => node.textContent);

    expect(dtTerms(panel.querySelector(':scope > [data-layout="meta-strip"]'))).toEqual([
      'Action bucket',
      'Success criteria',
      'Parent state',
    ]);
    expect(dtTerms(panel.querySelector(':scope > [data-layout="prose-stack"]'))).toEqual([
      'Verifier / target',
      'Evidence revision',
      'Permitted actions',
      'Service Verifier',
      'Native review link',
    ]);

    const historyItem = panel.querySelector('.verify-dispatch-item');
    expect(dtTerms(historyItem?.querySelector('[data-layout="meta-strip"]') ?? null)).toEqual([
      'Channel / run',
      'Acknowledgements',
    ]);
    expect(dtTerms(historyItem?.querySelector('[data-layout="prose-stack"]') ?? null)).toEqual([
      'Reconciliation',
      'Verdict',
      'Rework feedback',
    ]);
  });
});
