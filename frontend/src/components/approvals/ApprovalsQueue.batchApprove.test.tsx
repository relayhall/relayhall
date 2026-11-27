// @vitest-environment jsdom
/**
 * "Approve selected" (W95, card 0ea090b2; design v1.4 section 4; owner ruling
 * E988, Q4 A). What these pin:
 *  - hub only: the Access manager mount offers no tick;
 *  - only items the board offers for a batch can be ticked, and never an 11th;
 *  - "Review N selected" leads to the review page, which shows every request
 *    in full, with the red Verifier lines, before "Sign in once and approve
 *    these N" is enabled;
 *  - one sign-in bound to the manifest, then each request approved on its own,
 *    and the summary names each one that was not approved and why.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const fetchCalls: Array<{ url: string; options?: RequestInit }> = [];
let hubItems: unknown[] = [];
const approveReplies = new Map<string, { status: number; body: unknown }>();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, options?: RequestInit) => {
    fetchCalls.push({ url, options });
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    const approve = url.match(/\/approvals\/([^/]+)\/approve$/);
    if (approve) {
      const answer = approveReplies.get(approve[1]) ?? { status: 200, body: { success: true } };
      return reply(answer.status, answer.body);
    }
    if (url.endsWith('/auth/step-up/methods')) return reply(200, { success: true, methods: ['password'], preferred: 'password' });
    if (url.endsWith('/auth/step-up')) {
      const body = JSON.parse(String(options?.body));
      return reply(200, {
        success: true, provenance: 'batch', manifestHash: body.targetId,
        batch: body.manifest.map((item: { approvalId: string }, i: number) => ({ approvalId: item.approvalId, stepUpToken: `rhsu_${i}` })),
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

import { ApprovalsQueue } from './ApprovalsQueue';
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
  approveReplies.clear();
  hubItems = Array.from({ length: 11 }, (_, i) => changeItem(i + 1));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the hub offers "Approve selected"', () => {
  test('ticks only what the board offers for a batch, never an 11th, and leads to the review page', async () => {
    hubItems = [...hubItems, changeItem(12, { stepUpOffer: { class: 'H', decisionDigest: DIGEST(12), grace: false, batch: false, verifierFlags: [] } })];
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign } });
    renderQueue('hub');
    await screen.findByText('filer-1');
    const boxes = screen.getAllByRole('checkbox', { name: /Select for Approve selected/ });
    expect(boxes).toHaveLength(11);
    expect(screen.queryByRole('checkbox', { name: /filer-12/ })).not.toBeInTheDocument();
    for (const box of boxes.slice(0, 10)) await userEvent.click(box);
    expect(boxes[10]).toBeDisabled();
    expect(screen.getByText(/10 of at most 10 selected/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Review 10 selected' }));
    expect(assign).toHaveBeenCalledWith(`/dashboard/approvals-batch-review/?ids=${hubItems.slice(0, 10).map((item: any) => item.id).join(',')}`);
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  });

  test('the Access manager mount offers no tick', async () => {
    renderQueue('access-manager');
    await screen.findByText('filer-1');
    expect(screen.queryAllByRole('checkbox', { name: /Select for Approve selected/ })).toHaveLength(0);
  });
});

describe('the review page', () => {
  function openReview(ids: string[]) {
    window.history.replaceState({}, '', `/dashboard/approvals-batch-review/?ids=${ids.join(',')}`);
    render(<ApprovalsBatchReviewPage />);
  }

  test('shows every request in full with its red lines before the one sign-in is enabled, then approves each and names the refusals', async () => {
    hubItems = [
      changeItem(1),
      changeItem(2, {
        change: { ...changeItem(2).change, targetType: 'task.roles', spec: { type: 'task.roles', before: {}, requested: { verifierPrincipalId: 'bbbbbbbb' }, approved: null, diff: null } },
        fieldDiff: [{ field: 'verifierPrincipalId', before: null, after: 'bbbbbbbb' }],
        stepUpOffer: { class: 'B', decisionDigest: DIGEST(2), grace: false, batch: true, verifierFlags: ['requester_as_verifier'] },
      }),
      changeItem(3),
    ];
    approveReplies.set(id(3), { status: 409, body: { code: 'APPROVAL_CHANGED_SINCE_SHOWN' } });
    openReview([id(1), id(2), id(3)]);
    const items = await screen.findAllByRole('article');
    expect(items).toHaveLength(3);
    expect(within(items[0]).getByRole('table', { name: 'Before and after' })).toHaveTextContent('new 1');
    expect(within(items[1]).getByRole('note')).toHaveTextContent('This names the requester as the Verifier.');
    const signIn = screen.getByRole('button', { name: 'Sign in once and approve these 3' });
    expect(signIn).toBeEnabled();
    await userEvent.click(signIn);
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('heading', { name: /Approved 2 of 3/ })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Not approved' })).toHaveTextContent('changed after you reviewed it; it is still waiting.');
    const signed = fetchCalls.filter((c) => c.url.endsWith('/auth/step-up')).map((c) => JSON.parse(String(c.options?.body)));
    const manifest = [id(1), id(2), id(3)].map((approvalId, i) => ({ approvalId, decisionDigest: DIGEST(i + 1) }));
    expect(signed).toEqual([{ password: 'hunter2', action: 'approval.decide_batch', targetId: await manifestHash(manifest), manifest }]);
    const approvals = fetchCalls.filter((c) => /\/approve$/.test(c.url)).map((c) => [c.url.split('/').slice(-2)[0], JSON.parse(String(c.options?.body))]);
    expect(approvals).toEqual([[id(1), { stepUpToken: 'rhsu_0' }], [id(2), { stepUpToken: 'rhsu_1' }], [id(3), { stepUpToken: 'rhsu_2' }]]);
  });

  test('round-1 B1: the page renders nothing at any spelling but the DENY one, and reads nothing', async () => {
    for (const path of ['/dashboard/approvals-batch-review', '/dashboard/approvals-batch-review//', '/dashboard//approvals-batch-review/']) {
      fetchCalls.length = 0;
      window.history.replaceState({}, '', `${path}?ids=${id(1)}`);
      render(<ApprovalsBatchReviewPage />);
      expect(await screen.findByText('Open the review from Approvals: this address cannot show it.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Sign in once/ })).not.toBeInTheDocument();
      expect(fetchCalls).toEqual([]);
      cleanup();
    }
  });

  test('a request no longer offered keeps the sign-in disabled, and eleven are refused outright', async () => {
    hubItems = [changeItem(1)];
    openReview([id(1), id(2)]);
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer waiting');
    expect(screen.getByRole('button', { name: /Sign in once and approve/ })).toBeDisabled();
    cleanup();
    openReview(Array.from({ length: 11 }, (_, i) => id(i + 1)));
    expect(await screen.findByText('At most 10 requests can be approved with one sign-in.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Sign in once/ })).not.toBeInTheDocument());
  });
});
