// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const calls: Array<{ url: string; method: string; body: unknown }> = [];
let fetchMockImpl: (url: string, init?: { method?: string; body?: string }) => Promise<Response>;

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : null });
    return fetchMockImpl(url, init);
  }),
}));

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p-admin', role: 'admin', handle: 'admin' }, loading: false }),
  usePrincipals: () => ({
    principals: [
      { id: '11111111-1111-4111-8111-111111111111', kind: 'human', handle: 'alice', status: 'active' },
      { id: '22222222-2222-4222-8222-222222222222', kind: 'service', handle: 'verifier-bot', status: 'active' },
    ],
  }),
}));

import { ChangeRequestDetail } from './ChangeRequestDetail';
import { ApprovalsQueue } from './ApprovalsQueue';
import { RequestBulkChangeDrawer } from './RequestBulkChangeDrawer';
import type { ApprovalItem } from './approvals';
import { chooseIdentityValue } from '../principals/identityPickerTestUtils';

const PROJ_ID = '33333333-3333-4333-8333-333333333333';
const DIGEST = 'a'.repeat(64);
const SNAP_HASH = 'b'.repeat(64);

function makeBulkApproval(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    kind: 'change',
    status: 'pending',
    requesterPrincipalId: '11111111-1111-4111-8111-111111111111',
    requesterHandle: 'alice',
    targetTaskId: null,
    targetTaskTitle: null,
    requestedScopes: [],
    requestedRules: [],
    approvedScopes: null,
    lapseReason: null,
    denialReason: null,
    requestedAt: new Date().toISOString(),
    pendingExpiresAt: new Date(Date.now() + 86400000).toISOString(),
    collectExpiresAt: null,
    decidable: true,
    view: 'decider',
    stepUpOffer: {
      class: 'H',
      grace: false,
      batch: false,
      decisionDigest: DIGEST,
      verifierFlags: [],
    },
    change: {
      targetType: 'task.roles',
      targetId: null,
      targetObjects: null,
      granteeType: null,
      granteePrincipalId: null,
      granteeHandle: null,
      reason: 'Assign dedicated verifier across active sprint tasks.',
      spec: {
        type: 'task.roles',
        before: { histogram: { '{"verifierPrincipalId":null}': 12 } },
        requested: { verifierPrincipalId: '22222222-2222-4222-8222-222222222222' },
        approved: null,
        diff: null,
      },
      appliedAt: null,
      appliedEffect: null,
      deciderStanding: null,
      relatedTaskId: null,
      relatedPhaseId: null,
      bulkMode: 'predicate',
      bulkSelector: { scopeType: 'task', projectId: PROJ_ID, omittedUnreadableSelectorCount: 1 },
      bulkSummary: {
        actionableCount: 10,
        skippedCounts: { alreadyAtTarget: 1, ineligible: 1 },
        crossProject: true,
        projectIds: [PROJ_ID],
        omittedUnreadableProjectCount: 1,
        omittedUnreadableCount: 3,
        beforeHistogram: { '{"verifierPrincipalId":null}': 10 },
        verifierFlags: { VERIFIER_IN_GUARD_CHAIN: 1 },
        sampleItems: [
          {
            ordinal: 0,
            objectType: 'task',
            objectId: '55555555-5555-4555-8555-555555555555',
            title: 'Task Alpha',
            beforeState: { verifierPrincipalId: null },
            filingEligibility: 'actionable',
          },
        ],
      },
      bulkTargetCount: 12,
      bulkSnapshotHash: SNAP_HASH,
      bulkDecisionDigest: DIGEST,
      bulkRun: {
        id: '66666666-6666-4666-8666-666666666666',
        status: 'running',
        totalItems: 120,
        appliedCount: 60,
        skippedCount: 0,
        failedCount: 0,
        attemptCount: 1,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        lastError: null,
      },
      driftSummary: { leftSnapshotCount: 2, newlyMatchingCount: 1 },
    },
    ...overrides,
  };
}

beforeEach(() => {
  calls.length = 0;
  fetchMockImpl = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
});

afterEach(() => cleanup());

describe('Bulk v1.3 Approval Review & Filing UI', () => {
  test('ChangeRequestDetail renders bulk summary card, guard flags, drift, sample items, omitted count, and sends shownDigest on approve', async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    const approval = makeBulkApproval();

    render(
      <MemoryRouter>
        <ChangeRequestDetail approval={approval} mayDecide={true} busy={false} onDecide={onDecide} />
      </MemoryRouter>,
    );

    expect(screen.getByText('Bulk change summary')).toBeInTheDocument();
    expect(screen.getByText('Cross-project')).toBeInTheDocument();
    expect(screen.getByText(/3 items omitted \(no read access\)/)).toBeInTheDocument();
    expect(screen.getByText(/Verifier is in task guard chain G\(Task\) \(1\)/)).toBeInTheDocument();
    expect(screen.getAllByText(/verifierPrincipalId: none/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/verifierPrincipalId: 22222222-2222-4222-8222-222222222222/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Live drift detected since filing: 2 snapshot items/)).toBeInTheDocument();
    expect(screen.getByText('Task Alpha')).toBeInTheDocument();
    expect(screen.getByText('Bulk change requests are approved or denied as filed; nothing can be narrowed.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Approve as requested/i }));
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide.mock.calls[0][0].shownDigest).toBe(DIGEST);
  });

  test('BulkItemsModal paginates, filters, shows omitted banner, and downloads CSV', async () => {
    const user = userEvent.setup();
    fetchMockImpl = async (url) => {
      if (url.includes('format=csv')) {
        return new Response('ordinal,objectType,objectId,title\n0,task,t1,Task Alpha', {
          status: 200,
          headers: { 'X-RelayHall-Omitted-Unreadable-Count': '2' },
        });
      }
      return new Response(JSON.stringify({
        success: true,
        items: [
          {
            ordinal: 0,
            objectType: 'task',
            objectId: '55555555-5555-4555-8555-555555555555',
            title: 'Task Alpha',
            beforeState: { verifierPrincipalId: null },
            filingEligibility: 'actionable',
            filingCode: null,
            applyStatus: 'pending',
            errorCode: null,
            errorDetail: null,
            appliedAt: null,
          },
        ],
        nextCursor: 0,
        totalSnapshotCount: 12,
        visibleMatchingCount: 1,
        omittedUnreadableCount: 3,
      }), { status: 200 });
    };

    const approval = makeBulkApproval();
    render(
      <MemoryRouter>
        <ChangeRequestDetail approval={approval} mayDecide={false} busy={false} onDecide={vi.fn()} />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: /Inspect all items/i }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText(/3 matching items omitted \(no read access\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Load more/i })).toBeInTheDocument();

    // Stub URL.createObjectURL in jsdom
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
    await user.click(screen.getByRole('button', { name: /Download CSV/i }));
    await waitFor(() => expect(screen.getByText(/Exported CSV \(2 unreadable items omitted\)/)).toBeInTheDocument());
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  test('ApprovalsQueue excludes bulk from batch checkbox, sends shownDigest, and surfaces queued bulk notice on 202', async () => {
    const user = userEvent.setup();
    const approval = makeBulkApproval();
    const surface = vi.fn();
    fetchMockImpl = async (url, init) => {
      if (url.includes('/approvals?view=hub')) {
        return new Response(JSON.stringify({ success: true, approvals: [approval] }), { status: 200 });
      }
      if (url.includes('/approve') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          success: true,
          approval,
          bulkRun: { id: 'run-1', status: 'queued', totalItems: 120 },
        }), { status: 202 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    render(
      <MemoryRouter>
        <ApprovalsQueue
          mount="hub"
          principalById={new Map()}
          deepLinkApprovalId={null}
          requestStepUp={(req) => req.onToken('step-up-token-123')}
          surface={surface}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/requests a change: bulk/)).toBeInTheDocument());
    expect(screen.queryByRole('checkbox', { name: /Approve selected/i })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Review' }));
    await user.click(screen.getByRole('button', { name: /Approve as requested/i }));

    await waitFor(() => {
      const approveCall = calls.find((c) => c.url.includes('/approve'));
      expect(approveCall).toBeDefined();
      expect((approveCall!.body as Record<string, unknown>).shownDigest).toBe(DIGEST);
    });
    expect(surface).toHaveBeenCalledWith('notice', expect.stringContaining('Queued bulk run (120 items)'));
  });

  test('RequestBulkChangeDrawer previews and submits a bulk task.roles request with expectedPreviewHash', async () => {
    const user = userEvent.setup();
    fetchMockImpl = async (url) => {
      if (url.includes('/preview-bulk')) {
        return new Response(JSON.stringify({
          success: true,
          eligible: true,
          targetType: 'task.roles',
          bulkMode: 'predicate',
          matchedCount: 4,
          actionableCount: 3,
          skippedCounts: { alreadyAtTarget: 0, ineligible: 1 },
          exceedsLimit: false,
          limit: 5000,
          crossProject: false,
          projectIds: [PROJ_ID],
          deciders: { rule: 'Owner' },
          beforeHistogram: {},
          verifierFlags: {},
          sampleItems: [{ ordinal: 0, objectType: 'task', objectId: 't1', title: 'Sample T1', beforeState: {}, filingEligibility: 'actionable' }],
          bulkSelector: null,
          previewHash: 'c'.repeat(64),
        }), { status: 200 });
      }
      if (url.includes('/requests/bulk')) {
        return new Response(JSON.stringify({
          success: true,
          approval: { id: '77777777-7777-4777-8777-777777777777', change: { bulkTargetCount: 4 } },
        }), { status: 202 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    render(
      <MemoryRouter>
        <RequestBulkChangeDrawer projectId={PROJ_ID} projectName="Demo Project" onClose={vi.fn()} />
      </MemoryRouter>,
    );

    chooseIdentityValue(screen.getByLabelText('Verifier'), '22222222-2222-4222-8222-222222222222');
    await user.click(screen.getByRole('button', { name: 'Preview bulk change' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Bulk change preview' })).toBeInTheDocument());
    expect(screen.getByText(/Sample T1/)).toBeInTheDocument();

    await user.type(screen.getByLabelText(/Reason/), 'Assign dedicated verifier across all active sprint tasks.');
    await user.click(screen.getByRole('button', { name: 'Submit bulk change request' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Filed bulk request 77777777/));
    const fileCall = calls.find((c) => c.url.includes('/requests/bulk'));
    expect((fileCall!.body as Record<string, unknown>).expectedPreviewHash).toBe('c'.repeat(64));
  });

  test('BulkChangeRequestCard formats all 5 backend red-flag counts and BulkItemsModal shows per-task Before/After diffs', async () => {
    const user = userEvent.setup();
    const approval = makeBulkApproval({
      change: {
        ...makeBulkApproval().change!,
        bulkSummary: {
          ...makeBulkApproval().change!.bulkSummary!,
          verifierFlags: {
            removesReviewCount: 2,
            removesVerifierCount: 1,
            requesterAsVerifierCount: 3,
            assigneeAsVerifierCount: 1,
            guardChainConflictCount: 4,
          },
        },
      },
    });
    fetchMockImpl = async (url) => {
      if (url.includes('/bulk-items')) {
        return new Response(JSON.stringify({
          items: [
            {
              ordinal: 0,
              objectType: 'task',
              objectId: '55555555-5555-4555-8555-555555555555',
              title: 'Task Alpha',
              beforeState: { verifierPrincipalId: null },
              filingEligibility: 'actionable',
              filingCode: null,
              applyStatus: 'pending',
              errorCode: null,
              errorDetail: null,
              appliedAt: null,
            },
            {
              ordinal: 1,
              objectType: 'task',
              objectId: '88888888-8888-4888-8888-888888888888',
              title: 'Task Skipped',
              beforeState: { verifierPrincipalId: '11111111-1111-4111-8111-111111111111' },
              filingEligibility: 'skipped_ineligible',
              filingCode: 'VERIFIER_IN_GUARD_CHAIN',
              applyStatus: 'skipped',
              errorCode: null,
              errorDetail: null,
              appliedAt: null,
            },
          ],
          nextCursor: null,
          totalSnapshotCount: 2,
          visibleMatchingCount: 2,
          omittedUnreadableCount: 0,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    render(
      <MemoryRouter>
        <ChangeRequestDetail
          approval={approval} mayDecide busy={false} onDecide={vi.fn()}
          labelOf={(id) => (id.startsWith('2222') ? 'verifier-bot' : id.startsWith('1111') ? 'alice' : id)}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/Removes verification requirement \(verificationNone\) \(2\)/)).toBeInTheDocument();
    expect(screen.getByText(/Removes existing Verifier assignment \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/Names requester as Verifier \(3\)/)).toBeInTheDocument();
    expect(screen.getByText(/Verifier equals task claimant \/ assignee \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/Verifier is in task guard chain G\(Task\) \(4\)/)).toBeInTheDocument();
    expect(screen.getAllByText(/verifierPrincipalId: verifier-bot/).length).toBeGreaterThanOrEqual(2);

    await user.click(screen.getByRole('button', { name: /Inspect all items/i }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText('Task Skipped')).toBeInTheDocument();
    expect(screen.getByText(/Unchanged \(skipped\)/)).toBeInTheDocument();
    expect(screen.getByText(/verifierPrincipalId: alice/)).toBeInTheDocument();
  });
});
