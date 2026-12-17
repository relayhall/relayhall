// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import axe from 'axe-core';
import { TaskReviewControlsPanel, type ReviewControls } from './TaskReviewControlsPanel';
import { formatDateTime } from '../../utils/dateFormat';
import { actionReason } from '../notifications/notifications';

vi.setConfig({ testTimeout: 30_000 });
import { authenticatedFetch } from '../../utils/auth';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });

const taskId = '11111111-1111-4111-8111-111111111111';
const human = { principalId: '22222222-2222-4222-8222-222222222222', handle: 'owner' };
const worker = { principalId: '33333333-3333-4333-8333-333333333333', handle: 'implementer' };

function controls(overrides: Partial<ReviewControls> = {}): ReviewControls {
  return {
    taskId, status: 'in-progress',
    review: { used: 1, limit: 3, remaining: 2, exhausted: false, noPriorReview: false, lastDecision: null, decisions: [] },
    runRetries: { used: 2, limit: 4 },
    criteria: { count: 2, missing: false, howToAdd: 'Edit success criteria in Verifier settings.', whoCanAdd: 'The Task owner or account owner.', viewerCanAdd: false },
    stuck: null, idle: null, escalations: [], extensions: [],
    viewer: { canRaiseStuck: false, canRespond: false, canExtend: false, canResume: false, refusals: {} },
    bounds: { maxLimit: 10, maxPerExtension: 3 },
    ...overrides,
  };
}

const escalation = {
  id: 'esc-1', origin: 'assignee_blocker' as const, statusBefore: 'in-progress',
  reason: 'Staging database credentials are missing', question: 'Who can grant staging access?',
  evidence: 'Connection refused at 10:02', safeNextStep: 'Pause migrations until access is granted',
  raisedBy: worker, raisedAt: '2026-12-12T10:05:00Z',
  response: null, respondedBy: null, respondedAt: null, resolvedAt: null, resolvedBy: null,
};

type Call = { url: string; method: string; body: Record<string, unknown> | null };
function mockApi(initial: ReviewControls, onPost?: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  let current = initial;
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ url, method, body });
    if (method === 'GET' && url.endsWith(`/tasks/${taskId}/review-controls`)) {
      return new Response(JSON.stringify({ success: true, controls: current }), { status: 200 });
    }
    const custom = onPost?.({ url, method, body });
    if (custom) return custom;
    return new Response(JSON.stringify({ success: true, replayed: false, controls: current }), { status: 200 });
  });
  return { calls, set: (next: ReviewControls) => { current = next; } };
}

function renderPanel(onChanged = vi.fn(), showCounts = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><TaskReviewControlsPanel taskId={taskId} onChanged={onChanged} showCounts={showCounts} /></QueryClientProvider>);
  return { ...view, onChanged };
}

describe('TaskReviewControlsPanel', () => {
  test('review attempts and run retries are two separate lines, with no prior review said plainly', async () => {
    mockApi(controls({ review: { used: 0, limit: 3, remaining: 3, exhausted: false, noPriorReview: true, lastDecision: null, decisions: [] } }));
    renderPanel();
    expect(await screen.findByText('0 / 3 (3 remaining)')).toBeInTheDocument();
    const terms = Array.from(document.querySelectorAll('.task-review-controls-facts dt')).map(term => term.textContent);
    expect(terms).toEqual(['Review attempts', 'Run retries']);
    expect(screen.getByText('2 / 4')).toBeInTheDocument();
    expect(screen.getByTestId('review-no-prior')).toHaveTextContent('No prior review');
    expect(screen.queryByRole('region', { name: 'Why this Task is Stuck' })).toBeNull();
  });

  test('missing criteria explain what is missing, how to add and who can add', async () => {
    mockApi(controls({ criteria: { count: 0, missing: true, howToAdd: 'Open Verifier settings and add criteria.', whoCanAdd: 'The Task owner.', viewerCanAdd: false } }));
    renderPanel();
    const card = await screen.findByRole('region', { name: 'Success criteria missing' });
    expect(card).toHaveTextContent('No success criteria are stored');
    expect(card).toHaveTextContent('Open Verifier settings and add criteria.');
    expect(card).toHaveTextContent('The Task owner.');
  });

  test('built-in default criteria render neutrally without yellow warning card when custom criteria are absent', async () => {
    mockApi(controls({
      criteria: {
        count: 2,
        customCount: 0,
        missing: false,
        usingDefaultCriteria: true,
        items: [
          'Compare deliverables against the Task Description and confirm all stated requirements are met.',
          'Confirm linked Report / evidence clearly documents changes and checks run.',
        ],
        howToAdd: 'Open Verifier settings → Success criteria to customize one criterion per line.',
        whoCanAdd: 'The Verifier or Account owner.',
        viewerCanAdd: true,
      },
    }));
    renderPanel();
    const card = await screen.findByTestId('default-success-criteria-card');
    expect(card).not.toHaveClass('task-review-controls-card--warning');
    expect(card).toHaveTextContent('Built-in default success criteria');
    expect(card).toHaveTextContent('Compare deliverables against the Task Description');
    expect(screen.queryByRole('region', { name: 'Success criteria missing' })).toBeNull();
  });

  test.each([
    ['assignee_blocker', 'Direct Stuck by the worker', false],
    ['verifier_escalation', 'Verifier escalation', true],
    ['review_attempts_exhausted', 'Review attempts exhausted', true],
    ['run_retries_exhausted', 'Run retries exhausted', false],
    ['subtask_escalation', 'Subtask escalation', false],
    ['unrecorded', 'Origin not recorded (legacy Stuck)', false],
  ] as const)('Stuck origin %s is named and says whether a review attempt was used', async (origin, label, consumed) => {
    mockApi(controls({ status: 'stuck', stuck: { origin, originLabel: '', since: '2026-12-12T10:05:00Z', latestBlocker: 'Blocked on access', owner: human, decisionNeeded: 'Grant access or re-scope', howToResume: 'Answer and resume to To Do', reviewConsumed: consumed } }));
    renderPanel();
    const card = await screen.findByRole('region', { name: 'Why this Task is Stuck' });
    expect(within(card).getByText(label)).toBeInTheDocument();
    expect(card).toHaveTextContent('Blocked on access');
    expect(card).toHaveTextContent('@owner');
    expect(card).toHaveTextContent('Grant access or re-scope');
    expect(card).toHaveTextContent('Answer and resume to To Do');
    expect(card).toHaveTextContent(consumed ? 'Yes, this Stuck used one review attempt' : 'No review attempt was used');
  });

  test('idle is an In Progress inactivity alert, never a Stuck card', async () => {
    mockApi(controls({ idle: { since: '2026-12-12T09:00:00Z', reason: 'lease_expired', label: 'The worker lease expired.' } }));
    renderPanel();
    const alert = await screen.findByRole('region', { name: 'In Progress inactivity alert' });
    expect(alert).toHaveTextContent('In Progress: no recent activity');
    expect(alert).toHaveTextContent('The Task is not Stuck');
    expect(screen.queryByRole('region', { name: 'Why this Task is Stuck' })).toBeNull();
  });

  test('escalations and extension history show every recorded fact', async () => {
    mockApi(controls({
      status: 'stuck',
      escalations: [{ ...escalation, id: 'esc-2' }, { ...escalation, response: 'Access granted', respondedBy: human, respondedAt: '2026-12-12T11:00:00Z', resolvedAt: '2026-12-12T11:05:00Z', resolvedBy: human }],
      extensions: [{ id: 'ext-1', channel: 'main_connector', actor: human, instructedBy: { principalId: null, handle: 'fixture-owner' }, instruction: 'Give it two more tries', reason: 'Close to passing', guidance: 'Fix the 409 path', priorLimit: 3, newLimit: 5, attemptsUsed: 3, remainingBefore: 0, remainingAfter: 2, createdAt: '2026-12-12T12:00:00Z' }],
    }));
    renderPanel();
    const list = await screen.findByRole('region', { name: 'Stuck escalations' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Awaiting owner response');
    expect(items[0]).toHaveTextContent('Who can grant staging access?');
    expect(items[0]).toHaveTextContent('Connection refused at 10:02');
    expect(items[0]).toHaveTextContent('Pause migrations until access is granted');
    expect(items[0]).toHaveTextContent('@implementer');
    expect(items[1]).toHaveTextContent('Access granted (@owner');
    const history = screen.getByRole('region', { name: 'Review limit extensions' });
    expect(history).toHaveTextContent('Limit 3 → 5 · 3 used · remaining 0 → 2');
    expect(history).toHaveTextContent('@owner via Main connector, instructed by @fixture-owner');
    expect(history).toHaveTextContent('Close to passing');
    expect(history).toHaveTextContent('Fix the 409 path');
    expect(history).toHaveTextContent('Give it two more tries');
  });

  test('actions appear only when the viewer may act; refusals are explained', async () => {
    mockApi(controls({ status: 'stuck', escalations: [escalation], viewer: { canRaiseStuck: false, canRespond: false, canExtend: false, canResume: false, refusals: { extend: 'Only an authorized human can add review attempts; the assignee cannot.', resume: 'Only an authorized human can resume a Stuck Task.', respond: 'Only the decision owner can answer.' } } }));
    renderPanel();
    await screen.findByRole('region', { name: 'Stuck escalations' });
    expect(screen.queryByRole('button', { name: /Add review attempts/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Resume to To Do/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
    const refusals = screen.getByRole('list', { name: 'Unavailable review actions' });
    expect(refusals).toHaveTextContent('Add review attempts: Only an authorized human can add review attempts; the assignee cannot.');
    expect(refusals).toHaveTextContent('Resume to To Do: Only an authorized human can resume a Stuck Task.');
    expect(refusals).toHaveTextContent('Answer escalation: Only the decision owner can answer.');
  });

  test('Mark Stuck requires all four fields and sends them with a request key', async () => {
    const api = mockApi(controls({ viewer: { canRaiseStuck: true, canRespond: false, canExtend: false, canResume: false, refusals: {} } }));
    const { onChanged } = renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark Stuck…' }));
    const form = screen.getByRole('form', { name: 'Mark Stuck' });
    const submit = within(form).getByRole('button', { name: 'Submit Stuck escalation' });
    fireEvent.change(within(form).getByLabelText('Reason (what blocks you)'), { target: { value: 'No staging access' } });
    fireEvent.change(within(form).getByLabelText('Question or requested action'), { target: { value: 'Grant staging access' } });
    fireEvent.change(within(form).getByLabelText('Current evidence'), { target: { value: 'Connection refused' } });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Safe next step'), { target: { value: 'Wait for access' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const post = api.calls.find(call => call.method === 'POST')!;
    expect(post.url).toMatch(new RegExp(`/tasks/${taskId}/stuck-escalations$`));
    expect(post.body).toMatchObject({ reason: 'No staging access', question: 'Grant staging access', evidence: 'Connection refused', safeNextStep: 'Wait for access' });
    expect(String(post.body?.requestKey).length).toBeGreaterThanOrEqual(8);
  });

  test('Add review attempts offers 1..maxPerExtension within the max limit and sends panel channel with expectedLimit', async () => {
    const exhausted = controls({ status: 'stuck', review: { used: 3, limit: 3, remaining: 0, exhausted: true, noPriorReview: false, lastDecision: null, decisions: [] }, viewer: { canRaiseStuck: false, canRespond: false, canExtend: true, canResume: true, refusals: {} } });
    const api = mockApi(exhausted);
    const { onChanged } = renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Add review attempts…' }));
    const form = screen.getByRole('form', { name: 'Add review attempts' });
    const select = within(form).getByLabelText('Attempts to add') as HTMLSelectElement;
    expect(Array.from(select.options).map(option => option.value)).toEqual(['1', '2', '3']);
    fireEvent.change(select, { target: { value: '2' } });
    expect(form).toHaveTextContent('Limit 3 → 5; 2 remaining after.');
    const submit = within(form).getByRole('button', { name: 'Add 2 review attempts' });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'Last review was close' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const post = api.calls.find(call => call.method === 'POST')!;
    expect(post.url).toMatch(/\/review-limit\/extensions$/);
    expect(post.body).toMatchObject({ additionalAttempts: 2, reason: 'Last review was close', channel: 'panel', expectedLimit: 3 });
    expect(post.body).not.toHaveProperty('guidance');
    expect(typeof post.body?.requestKey).toBe('string');
  });

  test('Add review attempts is bounded by the maximum limit', async () => {
    mockApi(controls({ review: { used: 9, limit: 9, remaining: 0, exhausted: true, noPriorReview: false, lastDecision: null, decisions: [] }, viewer: { canRaiseStuck: false, canRespond: false, canExtend: true, canResume: false, refusals: {} } }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Add review attempts…' }));
    const select = screen.getByLabelText('Attempts to add') as HTMLSelectElement;
    expect(Array.from(select.options).map(option => option.value)).toEqual(['1']);
  });

  test('server refusal text is shown inline as an alert', async () => {
    mockApi(controls({ viewer: { canRaiseStuck: false, canRespond: false, canExtend: true, canResume: false, refusals: {} } }), call => call.method === 'POST'
      ? new Response(JSON.stringify({ success: false, code: 'REVIEW_LIMIT_CHANGED', error: 'The review limit changed to 5. Read the current limit and try again.' }), { status: 409 })
      : undefined);
    const { onChanged } = renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Add review attempts…' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'More tries' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 review attempt' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The review limit changed to 5. Read the current limit and try again.');
    expect(onChanged).not.toHaveBeenCalled();
  });

  test('Resume requires guidance and an answer while an escalation is open; blocked while attempts are exhausted', async () => {
    const stuck = controls({ status: 'stuck', escalations: [escalation], viewer: { canRaiseStuck: false, canRespond: true, canExtend: true, canResume: true, refusals: {} } });
    const api = mockApi(stuck);
    const { onChanged } = renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume to To Do…' }));
    const form = screen.getByRole('form', { name: 'Resume to To Do' });
    const submit = within(form).getByRole('button', { name: 'Resume to To Do' });
    fireEvent.change(within(form).getByLabelText('Guidance for the worker'), { target: { value: 'Use the new staging account' } });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Answer to the open escalation'), { target: { value: 'Access granted to staging' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const post = api.calls.find(call => call.method === 'POST')!;
    expect(post.url).toMatch(/\/resume$/);
    expect(post.body).toMatchObject({ guidance: 'Use the new staging account', response: 'Access granted to staging' });
    cleanup();

    mockApi(controls({ status: 'stuck', review: { used: 3, limit: 3, remaining: 0, exhausted: true, noPriorReview: false, lastDecision: null, decisions: [] }, viewer: { canRaiseStuck: false, canRespond: false, canExtend: true, canResume: true, refusals: {} } }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume to To Do…' }));
    const blocked = screen.getByRole('form', { name: 'Resume to To Do' });
    fireEvent.change(within(blocked).getByLabelText('Guidance for the worker'), { target: { value: 'Try again' } });
    expect(within(blocked).getByRole('button', { name: 'Resume to To Do' })).toBeDisabled();
    expect(blocked).toHaveTextContent('Add review attempts before resuming.');
  });

  test('Answer form records a response on the open escalation', async () => {
    const api = mockApi(controls({ status: 'stuck', escalations: [escalation], viewer: { canRaiseStuck: false, canRespond: true, canExtend: false, canResume: false, refusals: {} } }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Answer' }));
    fireEvent.change(screen.getByLabelText('Answer for the worker'), { target: { value: 'Ask ops for access' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save answer' }));
    await waitFor(() => expect(api.calls.some(call => call.method === 'POST' && call.url.endsWith('/stuck-escalations/esc-1/response') && call.body?.response === 'Ask ops for access')).toBe(true));
  });

  test('showCounts=false leaves the counts and Shepherd counter badge to the page', async () => {
    mockApi(controls({
      status: 'in-progress',
      shepherdRecovery: {
        maxAttempts: 3, attemptsUsed: 0, attemptsRemaining: 3,
        condition: 'active_session', conditionLabel: 'Active session or lease running',
        eligibleForAttempt: false, inCooldown: false, cooldownUntil: null,
        remainingBlocker: null, nextEligibleAction: null, lastAckAt: null,
        preflight: {
          condition: 'active_session', conditionLabel: 'Active session or lease running',
          livenessState: 'active', activeLease: null, activeSession: null,
          openDependencies: [], pendingHumanQuestions: 0, openRefusal: null,
          assignedShepherd: { principalId: null, handle: null, status: null, harness: null, isClaudeCode: false, claudeCodeEvidence: [] },
          currentAuthority: { narrowestScopes: ['tasks:read'], callerIsAssignedShepherd: false, callerRoleConflict: null, canInspect: true, canAcknowledge: true, canAttemptRecovery: false, unclaimedTodoRearmEligible: false, reasonsBlocked: [] },
        },
        attempts: [],
      },
    }));
    renderPanel(vi.fn(), false);
    await waitFor(() => expect(document.querySelector('.task-review-controls')).not.toBeNull());
    expect(screen.queryByText('1 / 3 (2 remaining)')).toBeNull();
    expect(screen.queryByTestId('shepherd-attempts-counter')).toBeNull();
    const shepherdSec = screen.getByTestId('shepherd-recovery-section');
    expect(shepherdSec.className).not.toContain('task-review-controls-shepherd--recovery');
    expect(shepherdSec.className).not.toContain('task-review-controls-shepherd--danger');
  });

  test('a busy Stuck panel has no axe violations', async () => {
    mockApi(controls({
      status: 'stuck',
      review: { used: 3, limit: 3, remaining: 0, exhausted: true, noPriorReview: false, lastDecision: { id: 'd1', decision: 'reject', summary: 'Tests fail', at: '2026-12-12T09:00:00Z', statusBefore: 'review', statusAfter: 'stuck', triggeredBy: 'verifier', charged: true }, decisions: [] },
      criteria: { count: 0, missing: true, howToAdd: 'Add criteria', whoCanAdd: 'Owner', viewerCanAdd: false },
      stuck: { origin: 'review_attempts_exhausted', originLabel: 'Review attempts exhausted', since: '2026-12-12T09:00:00Z', latestBlocker: 'Tests fail', owner: human, decisionNeeded: 'Add attempts or re-scope', howToResume: 'Add attempts, then resume', reviewConsumed: true },
      escalations: [escalation],
      viewer: { canRaiseStuck: false, canRespond: true, canExtend: true, canResume: true, refusals: {} },
    }));
    const { container } = renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Add review attempts…' }));
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('renders Shepherd recovery counter (out of 3), work condition, attempt history, and safety gates', async () => {
    mockApi(controls({
      status: 'stuck',
      stuck: {
        origin: 'shepherd_recovery_exhausted',
        originLabel: 'Shepherd recovery exhausted (3/3 failed)',
        since: '2026-12-13T08:15:00Z',
        latestBlocker: 'Host unresponsive after 3 checks',
        owner: human,
        decisionNeeded: "Answer the Shepherd's question [decision_needed]: Restart host?",
        howToResume: 'Answer and use Resume',
        reviewConsumed: false,
      },
      shepherdRecovery: {
        maxAttempts: 3,
        attemptsUsed: 3,
        attemptsRemaining: 0,
        condition: 'true_stuck',
        conditionLabel: 'True Stuck status requiring resolution',
        eligibleForAttempt: false,
        inCooldown: false,
        cooldownUntil: null,
        remainingBlocker: 'Host unresponsive after 3 checks',
        nextEligibleAction: 'Human response and resume required',
        lastAckAt: '2026-12-13T08:12:00Z',
        preflight: {
          condition: 'true_stuck',
          conditionLabel: 'True Stuck status requiring resolution',
          livenessState: 'stale',
          activeLease: null,
          activeSession: null,
          openDependencies: [],
          pendingHumanQuestions: 1,
          openRefusal: null,
          assignedShepherd: {
            principalId: '55555555-5555-4555-8555-555555555555',
            handle: 'claude-shepherd',
            status: 'active',
            harness: 'claude-code',
            isClaudeCode: true,
            claudeCodeEvidence: ['principal.metadata=claude-code'],
          },
          currentAuthority: {
            narrowestScopes: ['tasks:read', 'tasks:shepherd'],
            callerIsAssignedShepherd: false,
            callerRoleConflict: null,
            canInspect: true,
            canAcknowledge: true,
            canAttemptRecovery: false,
            unclaimedTodoRearmEligible: false,
            reasonsBlocked: ['All 3 Shepherd recovery attempts have been used.'],
          },
        },
        attempts: [
          {
            id: 'att-1',
            episodeId: 'ep-1',
            attemptNo: 1,
            actionKind: 'diagnostic_nudge',
            outcome: 'no_progress',
            summary: 'Checked worker log; build hung at step 2',
            question: null,
            remainingBlocker: 'Build hung',
            nextEligibleAction: 'Verify linked report evidence',
            evidenceRefs: [],
            actorPrincipalId: '55555555-5555-4555-8555-555555555555',
            actorHandle: 'claude-shepherd',
            actorHarness: 'claude-code',
            createdAt: '2026-12-13T08:05:00Z',
          },
          {
            id: 'att-3',
            episodeId: 'ep-1',
            attemptNo: 3,
            actionKind: 'early_escalation',
            outcome: 'escalated',
            summary: 'Escalated to human queue after 3/3 failed checks',
            question: 'Restart host?',
            remainingBlocker: 'Host unresponsive',
            nextEligibleAction: 'Human response and resume required',
            evidenceRefs: [],
            actorPrincipalId: '55555555-5555-4555-8555-555555555555',
            actorHarness: 'claude-code',
            actorHandle: 'claude-shepherd',
            createdAt: '2026-12-13T08:15:00Z',
          },
        ],
      },
    }));
    const { container } = renderPanel();
    const section = await screen.findByTestId('shepherd-recovery-section');
    expect(await screen.findByTestId('shepherd-attempts-counter')).toHaveTextContent('3 / 3 (0 remaining)');
    expect(section.className).toContain('task-review-controls-shepherd--danger');
    expect(section).toHaveTextContent('True Stuck status requiring resolution');
    expect(section).toHaveTextContent('@claude-shepherd (claude-code)');
    expect(section).toHaveTextContent('Remaining blocker');
    expect(section).toHaveTextContent('Host unresponsive after 3 checks');
    expect(section).toHaveTextContent('Next eligible action');
    expect(section).toHaveTextContent('Human response and resume required');
    expect(section).toHaveTextContent('All 3 Shepherd recovery attempts have been used.');

    const history = within(section).getByRole('list', { name: 'Shepherd recovery attempt history' });
    const attemptItems = within(history).getAllByRole('listitem');
    expect(attemptItems).toHaveLength(2);
    expect(attemptItems[0]).toHaveTextContent('Attempt 1/3 · Diagnostic Shepherd nudge · no_progress');
    expect(attemptItems[0]).toHaveTextContent(formatDateTime('2026-12-13T08:05:00Z', 'time not recorded'));
    expect(attemptItems[0]).toHaveTextContent('Checked worker log; build hung at step 2');
    expect(attemptItems[0]).toHaveTextContent('Build hung');
    expect(attemptItems[0]).toHaveTextContent('Verify linked report evidence');

    expect(attemptItems[1]).toHaveTextContent('Attempt 3/3 · Early escalation to human queue · escalated');
    expect(attemptItems[1]).toHaveTextContent(formatDateTime('2026-12-13T08:15:00Z', 'time not recorded'));
    expect(attemptItems[1]).toHaveTextContent('Escalated to human queue after 3/3 failed checks');
    expect(attemptItems[1]).toHaveTextContent('Restart host?');
    expect(attemptItems[1]).toHaveTextContent('Host unresponsive');
    expect(attemptItems[1]).toHaveTextContent('Human response and resume required');

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('renders progressed and recovered Shepherd outcomes alongside attempt time, next eligible action, and remaining blocker together', async () => {
    mockApi(controls({
      status: 'in-progress',
      shepherdRecovery: {
        maxAttempts: 3,
        attemptsUsed: 2,
        attemptsRemaining: 1,
        condition: 'inactivity_in_progress',
        conditionLabel: 'In Progress inactivity / stale run',
        eligibleForAttempt: true,
        inCooldown: false,
        cooldownUntil: null,
        remainingBlocker: 'Awaiting integration test log link',
        nextEligibleAction: 'factual_answer | precision_question | diagnostic_nudge',
        lastAckAt: '2026-12-13T09:04:00Z',
        preflight: {
          condition: 'inactivity_in_progress',
          conditionLabel: 'In Progress inactivity / stale run',
          livenessState: 'stale',
          activeLease: null,
          activeSession: null,
          openDependencies: [],
          pendingHumanQuestions: 0,
          openRefusal: null,
          assignedShepherd: {
            principalId: '55555555-5555-4555-8555-555555555555',
            handle: 'claude-shepherd',
            status: 'active',
            harness: 'claude-code',
            isClaudeCode: true,
            claudeCodeEvidence: ['principal.metadata=claude-code'],
          },
          currentAuthority: {
            narrowestScopes: ['tasks:read', 'tasks:shepherd'],
            callerIsAssignedShepherd: true,
            callerRoleConflict: null,
            canInspect: true,
            canAcknowledge: true,
            canAttemptRecovery: true,
            unclaimedTodoRearmEligible: false,
            reasonsBlocked: [],
          },
        },
        attempts: [
          {
            id: 'att-p1',
            episodeId: 'ep-2',
            attemptNo: 1,
            actionKind: 'factual_answer',
            outcome: 'progressed',
            summary: 'Linked staging credentials doc; worker resumed compile step',
            question: null,
            remainingBlocker: 'Integration suite still running',
            nextEligibleAction: 'Confirm test report saved before closing episode',
            evidenceRefs: [{ type: 'report', id: '44444444-4444-4444-8444-444444444444', label: 'Creds report' }],
            actorPrincipalId: '55555555-5555-4555-8555-555555555555',
            actorHandle: 'claude-shepherd',
            actorHarness: 'claude-code',
            createdAt: '2026-12-13T09:02:00Z',
          },
          {
            id: 'att-p2',
            episodeId: 'ep-2',
            attemptNo: 2,
            actionKind: 'diagnostic_nudge',
            outcome: 'recovered',
            summary: 'Worker resumed active execution with verified test report',
            question: null,
            remainingBlocker: 'None',
            nextEligibleAction: 'Monitor active session to Review handoff',
            evidenceRefs: [],
            actorPrincipalId: '55555555-5555-4555-8555-555555555555',
            actorHandle: 'claude-shepherd',
            actorHarness: 'claude-code',
            createdAt: '2026-12-13T09:08:00Z',
          },
        ],
      },
    }));
    const { container } = renderPanel();
    const section = await screen.findByTestId('shepherd-recovery-section');
    expect(await screen.findByTestId('shepherd-attempts-counter')).toHaveTextContent('2 / 3 (1 remaining)');
    expect(section).toHaveTextContent('Remaining blocker');
    expect(section).toHaveTextContent('Awaiting integration test log link');
    expect(section).toHaveTextContent('Next eligible action');
    expect(section).toHaveTextContent('factual_answer | precision_question | diagnostic_nudge');

    const history = within(section).getByRole('list', { name: 'Shepherd recovery attempt history' });
    const items = within(history).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Attempt 1/3 · Factual answer from evidence · progressed');
    expect(items[0]).toHaveTextContent(formatDateTime('2026-12-13T09:02:00Z', 'time not recorded'));
    expect(items[0]).toHaveTextContent('Integration suite still running');
    expect(items[0]).toHaveTextContent('Confirm test report saved before closing episode');
    expect(items[1]).toHaveTextContent('Attempt 2/3 · Diagnostic Shepherd nudge · recovered');
    expect(items[1]).toHaveTextContent(formatDateTime('2026-12-13T09:08:00Z', 'time not recorded'));
    expect(items[1]).toHaveTextContent('Monitor active session to Review handoff');

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  test('MarkStuckForm captures blockerCategory and ResumeForm gates device_offline until confirmed', async () => {
    const api = mockApi(controls({
      status: 'in-progress',
      viewer: { canRaiseStuck: true, canRespond: false, canExtend: false, canResume: false, refusals: {} },
    }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark Stuck…' }));
    fireEvent.change(screen.getByLabelText('Blocker category'), { target: { value: 'device_offline' } });
    fireEvent.change(screen.getByLabelText('Reason (what blocks you)'), { target: { value: 'Win11 runner offline' } });
    fireEvent.change(screen.getByLabelText('Question or requested action'), { target: { value: 'Bring runner back online?' } });
    fireEvent.change(screen.getByLabelText('Current evidence'), { target: { value: 'Heartbeat missing 20m' } });
    fireEvent.change(screen.getByLabelText('Safe next step'), { target: { value: 'Wait for heartbeat' } });
    fireEvent.change(screen.getByLabelText('Required authority / device hint (optional)'), { target: { value: 'Runner Win11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit Stuck escalation' }));
    await waitFor(() => expect(api.calls.some(call =>
      call.method === 'POST'
      && call.url.endsWith('/stuck-escalations')
      && call.body?.blockerCategory === 'device_offline'
      && call.body?.requiredAuthorityHint === 'Runner Win11'
    )).toBe(true));

    cleanup();
    const deviceEsc = { ...escalation, blockerCategory: 'device_offline' as const, response: 'Runner restarted', respondedBy: human, respondedAt: '2026-12-13T08:20:00Z' };
    const api2 = mockApi(controls({
      status: 'stuck',
      escalations: [deviceEsc],
      viewer: { canRaiseStuck: false, canRespond: false, canExtend: false, canResume: true, refusals: {} },
    }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume to To Do…' }));
    fireEvent.change(screen.getByLabelText('Guidance for the worker'), { target: { value: 'Proceed after confirming device' } });
    const resumeBtn = screen.getByRole('button', { name: 'Resume to To Do' });
    expect(resumeBtn).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(resumeBtn).toBeEnabled();
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(api2.calls.some(call =>
      call.method === 'POST' && call.url.endsWith('/resume') && call.body?.confirmAvailability === true
    )).toBe(true));
  });

  test('notifications actionReason renders Shepherd recovery and blocker escalation explanations', () => {
    expect(actionReason({
      key: 'stuck:t1', kind: 'stuck', seen: false, reasons: ['status'], since: '2026-12-13T08:00:00Z',
      object: { type: 'task', id: 't1', title: 'T1' }, project: null, href: '/tasks/t1',
      detail: { origin: 'shepherd_recovery_exhausted', shepherdAttemptsUsed: 3, question: 'Restart host?' },
    })).toBe('Shepherd escalated (3/3): Restart host?');
    expect(actionReason({
      key: 'stuck:t2', kind: 'stuck', seen: false, reasons: ['status'], since: '2026-12-13T08:00:00Z',
      object: { type: 'task', id: 't2', title: 'T2' }, project: null, href: '/tasks/t2',
      detail: { origin: 'assignee_blocker', blockerCategory: 'device_offline', question: 'Turn runner on?' },
    })).toBe('Direct Stuck [device_offline]: Turn runner on?');
  });

  test('fab56dff: Stuck, Shepherd recovery, and Stuck escalations separate compact meta-strip scalars from full-width prose-stack blocks', async () => {
    mockApi(controls({
      status: 'stuck',
      stuck: {
        origin: 'assignee_blocker',
        originLabel: 'Direct Stuck by the worker',
        since: '2026-12-16T18:30:00Z',
        latestBlocker: 'Long multi-sentence blocker explanation with commit ddeb2f0a187fc8a1d802583477744577837e2be3.',
        owner: human,
        decisionNeeded: 'Confirm whether to provision staging access or run ephemeral PG16 fixtures.',
        howToResume: 'Answer the escalation and click Resume to To Do.',
        reviewConsumed: false,
      },
      shepherdRecovery: {
        maxAttempts: 3, attemptsUsed: 1, attemptsRemaining: 2,
        condition: 'true_stuck', conditionLabel: 'True Stuck status requiring resolution',
        eligibleForAttempt: false, inCooldown: false, cooldownUntil: null,
        remainingBlocker: 'Staging runner win11-builder-02 offline pending restart.',
        nextEligibleAction: 'Human decision required', lastAckAt: null,
        preflight: {
          condition: 'true_stuck', conditionLabel: 'True Stuck status requiring resolution',
          livenessState: 'stale', activeLease: null, activeSession: null,
          openDependencies: [], pendingHumanQuestions: 1, openRefusal: null,
          assignedShepherd: { principalId: '55555555-5555-4555-8555-555555555555', handle: 'claude-shepherd', status: 'active', harness: 'claude-code', isClaudeCode: true, claudeCodeEvidence: [] },
          currentAuthority: { narrowestScopes: ['tasks:read'], callerIsAssignedShepherd: false, callerRoleConflict: null, canInspect: true, canAcknowledge: true, canAttemptRecovery: false, unclaimedTodoRearmEligible: false, reasonsBlocked: [] },
        },
        attempts: [
          {
            id: 'att-ux', episodeId: 'ep-ux', attemptNo: 1, actionKind: 'diagnostic_nudge', outcome: 'no_progress',
            summary: 'Checked worker telemetry and confirmed missing staging credentials.',
            question: 'Can we switch this smoke suite to local fixtures?',
            remainingBlocker: 'TLS certificate mismatch on staging-db.internal',
            nextEligibleAction: 'Escalate to owner',
            evidenceRefs: [], actorPrincipalId: '55555555-5555-4555-8555-555555555555', actorHandle: 'claude-shepherd', actorHarness: 'claude-code', createdAt: '2026-12-16T18:20:00Z',
          },
        ],
      },
      escalations: [{ ...escalation, blockerCategory: 'access_missing', requiredAuthorityHint: 'staging-db-read warrant' }],
    }));

    renderPanel();
    const dtTerms = (el: Element | null) => Array.from(el?.querySelectorAll('dt') ?? []).map(node => node.textContent);

    const stuckCard = await screen.findByRole('region', { name: 'Why this Task is Stuck' });
    expect(dtTerms(stuckCard.querySelector('[data-layout="meta-strip"]'))).toEqual(['Stuck since', 'Decision owner', 'Review attempt used']);
    expect(dtTerms(stuckCard.querySelector('[data-layout="prose-stack"]'))).toEqual(['Decision needed', 'Latest blocker', 'How to resume']);
    expect(stuckCard.querySelector('.task-review-controls-prose-block--emphasis')).toBeInTheDocument();
    expect(stuckCard.querySelector('.task-review-controls-prose-block--calm')).toBeInTheDocument();

    const shepherdCard = screen.getByTestId('shepherd-recovery-section');
    expect(dtTerms(shepherdCard.querySelector(':scope > [data-layout="meta-strip"]'))).toEqual(['Work condition', 'Liveness', 'Assigned Shepherd']);
    expect(dtTerms(shepherdCard.querySelector(':scope > [data-layout="prose-stack"]'))).toEqual(['Remaining blocker', 'Next eligible action']);

    const escRegion = screen.getByRole('region', { name: 'Stuck escalations' });
    expect(dtTerms(escRegion.querySelector('[data-layout="meta-strip"]'))).toEqual(['Blocker category', 'Raised']);
    expect(dtTerms(escRegion.querySelector('[data-layout="prose-stack"]'))).toEqual(['Question', 'Reason', 'Evidence', 'Safe next step', 'Required authority / device', 'Owner response']);
  });
});
