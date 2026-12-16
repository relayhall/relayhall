// @vitest-environment jsdom
/**
 * Approvals Review Redesign (E1497 / E1498, 5.5) + W95 batch invariants:
 *  - hub only: the Access manager mount offers no selection tick;
 *  - hub checkboxes appear on ALL pending decidable decisions (L, B, and H),
 *    never an 11th, and never on read-only verification items (which explain why);
 *  - "Select all I can decide", sticky bar ("Approve selected", "Deny selected", "Clear");
 *  - unified batch review uses UnifiedApprovalReviewCard (What changes table,
 *    red Verifier lines, Copy as JSON, Access Map links) and partitions execution:
 *      1) unedited L/B batch-eligible approves -> ONE approval.decide_batch sign-in;
 *      2) H-class / edited approves / Denies -> sequential interactive approval.decide;
 *      3) Skip -> untouched.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { useCallback } from 'react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const fetchCalls: Array<{ url: string; options?: RequestInit }> = [];
let hubItems: unknown[] = [];
const decideReplies = new Map<string, { status: number; body: unknown }>();
let holdSkipNotification: ((publish: () => void) => void) | undefined;
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, options?: RequestInit) => {
    fetchCalls.push({ url, options });
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    const decide = url.match(/\/approvals\/([^/]+)\/(approve|deny)$/);
    if (decide) {
      const answer = decideReplies.get(decide[1]) ?? { status: 200, body: { success: true } };
      return reply(answer.status, answer.body);
    }
    if (url.endsWith('/auth/step-up/methods')) return reply(200, { success: true, methods: ['password'], preferred: 'password' });
    if (url.endsWith('/auth/step-up')) {
      const body = JSON.parse(String(options?.body));
      if (Array.isArray(body.manifest)) {
        return reply(200, {
          success: true,
          provenance: 'batch',
          manifestHash: body.targetId,
          batch: body.manifest.map((item: { approvalId: string }, i: number) => ({
            approvalId: item.approvalId,
            stepUpToken: `rhsu_batch_${i}`,
          })),
        });
      }
      return reply(200, {
        success: true,
        stepUpToken: `rhsu_single_${body.targetId}`,
      });
    }
    if (/\/approvals(\?|$)/.test(url)) return reply(200, { success: true, approvals: hubItems, viewer: { isRoot: true, isAdministrator: true } });
    return reply(200, { success: true });
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));
vi.mock('./approvals', async (original) => {
  const actual = await original<typeof import('./approvals')>();
  return { ...actual, pendingApprovals: { refresh: vi.fn() } };
});
vi.mock('./UnifiedApprovalReviewCard', async (original) => {
  const actual = await original<typeof import('./UnifiedApprovalReviewCard')>();
  return {
    ...actual,
    UnifiedApprovalReviewCard: ({ onBatchStateChange, ...props }: UnifiedApprovalReviewCardProps) => {
      const notify = useCallback<NonNullable<typeof onBatchStateChange>>((approvalId, state) => {
        const publish = () => onBatchStateChange?.(approvalId, state);
        if (holdSkipNotification && state.action === 'skip') holdSkipNotification(publish);
        else publish();
      }, [onBatchStateChange]);
      return <actual.UnifiedApprovalReviewCard {...props} onBatchStateChange={holdSkipNotification ? notify : onBatchStateChange} />;
    },
  };
});

import { ApprovalsQueue } from './ApprovalsQueue';
import type { UnifiedApprovalReviewCardProps } from './UnifiedApprovalReviewCard';
import { ApprovalsBatchReviewPage } from '../../pages/ApprovalsBatchReviewPage';
import { manifestHash } from '../../utils/approvalBatch';

const id = (n: number) => `${String(n).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const DIGEST = (n: number) => String(n % 10).repeat(64);

function changeItem(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: id(n), kind: 'change', status: 'pending', decidable: true,
    requesterPrincipalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', requesterHandle: `filer-${n}`,
    targetTaskId: null, targetTaskTitle: null, requestedScopes: [], requestedRules: [], approvedScopes: null,
    lapseReason: null, denialReason: null, requestedAt: '2026-11-22T10:00:00.000Z', pendingExpiresAt: '2026-11-29T10:00:00.000Z',
    collectExpiresAt: null, view: 'decider',
    change: {
      targetType: 'phase.goal', targetId: `phase-${n}`, targetObjects: null, granteeType: null, granteePrincipalId: null,
      granteeHandle: null, reason: 'needs it', spec: { type: 'phase.goal', before: { goal: 'old' }, requested: { goal: `new ${n}` }, approved: null, diff: null },
      requestedLifetime: null, revertAt: null, revertedAt: null, appliedAt: null, applied: null,
    },
    fieldDiff: [{ field: 'goal', before: 'old', after: `new ${n}` }],
    stepUpOffer: { class: 'L', decisionDigest: DIGEST(n), grace: true, batch: true, verifierFlags: [] },
    ...extra,
  };
}

function renderQueue(mount: 'hub' | 'access-manager') {
  return render(
    <MemoryRouter>
      <ApprovalsQueue mount={mount} principalById={new Map()} deepLinkApprovalId={null}
        requestStepUp={vi.fn()} surface={vi.fn()} statusFilter="pending" />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  fetchCalls.length = 0;
  decideReplies.clear();
  hubItems = Array.from({ length: 11 }, (_, i) => changeItem(i + 1));
});
afterEach(() => { cleanup(); holdSkipNotification = undefined; vi.clearAllMocks(); });

describe('the hub selection bar (5.5)', () => {
  test('selects all decidable items (L, B, and H up to 10), excludes verification, and routes Approve/Deny selected', async () => {
    hubItems = [
      ...hubItems,
      changeItem(12, { stepUpOffer: { class: 'H', decisionDigest: DIGEST(12), grace: false, batch: false, verifierFlags: [] } }),
      {
        ...changeItem(13),
        kind: 'native-review',
        decidable: false,
        requesterHandle: 'conn-verify',
        change: undefined,
        fieldDiff: undefined,
        verification: {
          state: 'pending',
          serviceId: 'svc-1',
          serviceName: 'Native verifier',
          descriptorVersion: 1,
          verifierPrincipalId: 'v-1',
          verifierHandle: 'verifier-bot',
          requestExpiresAt: '2026-11-29T10:00:00.000Z',
          leaseExpiresAt: null,
        },
      },
    ];
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign } });
    renderQueue('hub');
    await screen.findByText('filer-1');
    const boxes = screen.getAllByRole('checkbox', { name: /Select for batch decision/ });
    // All 12 decidable items (including H-class #12) get checkboxes; read-only verification does not.
    expect(boxes).toHaveLength(12);
    expect(screen.queryByRole('checkbox', { name: /conn-verify/ })).not.toBeInTheDocument();
    expect(screen.getByText('Only a verifier on the Task decides this')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Select all I can decide' }));
    expect(boxes[10]).toBeDisabled();
    expect(boxes[11]).toBeDisabled();
    expect(screen.getByText(/10 selected \(max 10\)/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Deny selected' }));
    expect(assign).toHaveBeenCalledWith(
      `/dashboard/approvals-batch-review/?ids=${hubItems.slice(0, 10).map((item: any) => item.id).join(',')}&intent=deny`,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    expect(assign).toHaveBeenCalledWith(
      `/dashboard/approvals-batch-review/?ids=${hubItems.slice(0, 10).map((item: any) => item.id).join(',')}`,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByRole('button', { name: 'Approve selected' })).not.toBeInTheDocument();
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  });

  test('the Access manager mount offers no tick', async () => {
    renderQueue('access-manager');
    await screen.findByText('filer-1');
    expect(screen.queryAllByRole('checkbox', { name: /Select for batch decision/ })).toHaveLength(0);
  });
});

describe('the unified batch review page', () => {
  function openReview(ids: string[], extraSearch = '') {
    window.history.replaceState({}, '', `/dashboard/approvals-batch-review/?ids=${ids.join(',')}${extraSearch}`);
    render(<ApprovalsBatchReviewPage />);
  }

  function waitForFourDecisions() {
    return waitFor(() => {
      const confirm = screen.getByRole('button', { name: /^Confirm 4 decisions$/ });
      expect(confirm).toBeEnabled();
      return confirm;
    });
  }

  test('waits for the exact decision count after the selected Skip reaches the parent', async () => {
    let publishSkip: (() => void) | undefined;
    holdSkipNotification = (publish) => { publishSkip = publish; };
    hubItems = Array.from({ length: 5 }, (_, i) => changeItem(i + 1));
    openReview(hubItems.map((_, index) => id(index + 1)));
    const fourth = await screen.findByRole('group', { name: 'Decision for filer-4' });
    await userEvent.click(within(fourth).getByRole('button', { name: 'Deny' }));
    expect(await screen.findByRole('button', { name: 'Confirm 5 decisions' })).toBeEnabled();
    const fifth = await screen.findByRole('group', { name: 'Decision for filer-5' });
    const skip = within(fifth).getByRole('button', { name: 'Skip' });
    await userEvent.click(skip);
    await waitFor(() => expect(publishSkip).toBeTypeOf('function'));
    expect(skip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Confirm 5 decisions' })).toBeEnabled();
    await expect(waitForFourDecisions()).rejects.toThrow(/Confirm 4 decisions/);

    const settled = waitForFourDecisions();
    await act(async () => { publishSkip?.(); });
    expect(await settled).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Confirm 5 decisions' })).not.toBeInTheDocument();
    expect(fetchCalls.some(({ options }) => options?.method === 'POST')).toBe(false);
  });

  test('shows unified cards with red lines, partitions batch Approve vs H-class vs Deny vs Skip cleanly', async () => {
    hubItems = [
      changeItem(1),
      changeItem(2, {
        change: { ...changeItem(2).change, targetType: 'task.roles', spec: { type: 'task.roles', before: {}, requested: { verifierPrincipalId: 'bbbbbbbb' }, approved: null, diff: null } },
        fieldDiff: [{ field: 'verifierPrincipalId', before: null, after: 'bbbbbbbb' }],
        stepUpOffer: { class: 'B', decisionDigest: DIGEST(2), grace: false, batch: true, verifierFlags: ['requester_as_verifier'] },
      }),
      changeItem(3, {
        stepUpOffer: { class: 'H', decisionDigest: DIGEST(3), grace: false, batch: false, verifierFlags: [] },
      }),
      changeItem(4),
      changeItem(5),
    ];
    decideReplies.set(id(2), { status: 409, body: { code: 'APPROVAL_CHANGED_SINCE_SHOWN' } });
    openReview([id(1), id(2), id(3), id(4), id(5)]);

    const cards = (await screen.findAllByRole('region', { name: 'What changes' })).map((el) => el.closest('.unified-review-card') as HTMLElement);
    expect(cards).toHaveLength(5);
    expect(within(cards[0]).getByRole('table', { name: 'What changes' })).toHaveTextContent('new 1');
    expect(within(within(cards[1]).getByRole('region', { name: 'Who' })).getByRole('note')).toHaveTextContent('This names the requester as the Verifier.');

    // Toggle card 4 to Deny with a reason, and card 5 to Skip
    await userEvent.click(within(cards[3]).getByRole('button', { name: 'Deny' }));
    await userEvent.type(within(cards[3]).getByLabelText(/Denial reason/), 'out of scope');
    await userEvent.click(within(cards[4]).getByRole('button', { name: 'Skip' }));

    // The card publishes Skip to the page after its local state changes.
    await userEvent.click(await waitForFourDecisions());

    // 1. Batch sign-in covers ONLY items 1 and 2
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    // 2. Interactive confirmation for H-class item 3
    expect(await screen.findByRole('dialog')).toHaveTextContent(/Confirming item 1 of 2/);
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    // 3. Interactive confirmation for Deny item 4
    expect(await screen.findByRole('dialog')).toHaveTextContent(/Confirming item 2 of 2/);
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('heading', { name: /Completed: 2 approved, 1 denied, 1 skipped/ })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Not decided' })).toHaveTextContent('changed after you reviewed it; it is still waiting.');

    const stepUps = fetchCalls.filter((c) => c.url.endsWith('/auth/step-up')).map((c) => JSON.parse(String(c.options?.body)));
    const batchManifest = [id(1), id(2)].map((approvalId, i) => ({ approvalId, decisionDigest: DIGEST(i + 1) }));
    expect(stepUps).toEqual([
      { password: 'hunter2', action: 'approval.decide_batch', targetId: await manifestHash(batchManifest), manifest: batchManifest },
      { password: 'hunter2', action: 'approval.decide', targetId: id(3) },
      { password: 'hunter2', action: 'approval.decide', targetId: id(4) },
    ]);

    const posts = fetchCalls
      .filter((c) => /\/approvals\/[^/]+\/(approve|deny)$/.test(c.url))
      .map((c) => [c.url.split('/').slice(-2).join('/'), JSON.parse(String(c.options?.body))]);
    expect(posts).toEqual([
      [`${id(1)}/approve`, { stepUpToken: 'rhsu_batch_0' }],
      [`${id(2)}/approve`, { stepUpToken: 'rhsu_batch_1' }],
      [`${id(3)}/approve`, { stepUpToken: `rhsu_single_${id(3)}` }],
      [`${id(4)}/deny`, { reason: 'out of scope', stepUpToken: `rhsu_single_${id(4)}` }],
    ]);
  });

  test('intent=deny pre-selects Deny on loaded cards', async () => {
    hubItems = [changeItem(1)];
    openReview([id(1)], '&intent=deny');
    await screen.findByRole('region', { name: 'What changes' });
    expect(screen.getByRole('button', { name: 'Deny' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('round-1 B1: the page renders nothing at any spelling but the DENY one, and reads nothing', async () => {
    for (const path of ['/dashboard/approvals-batch-review', '/dashboard/approvals-batch-review//', '/dashboard//approvals-batch-review/']) {
      fetchCalls.length = 0;
      window.history.replaceState({}, '', `${path}?ids=${id(1)}`);
      render(<ApprovalsBatchReviewPage />);
      expect(await screen.findByText('Open the review from Approvals: this address cannot show it.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Sign in once|Confirm/ })).not.toBeInTheDocument();
      expect(fetchCalls).toEqual([]);
      cleanup();
    }
  });

  test('a missing request keeps submission disabled, and eleven are refused outright', async () => {
    hubItems = [changeItem(1)];
    openReview([id(1), id(2)]);
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer waiting');
    expect(screen.getByRole('button', { name: /Sign in once and approve/ })).toBeDisabled();
    cleanup();
    openReview(Array.from({ length: 11 }, (_, i) => id(i + 1)));
    expect(await screen.findByText('At most 10 requests can be reviewed together.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Sign in once|Confirm/ })).not.toBeInTheDocument());
  });
});
