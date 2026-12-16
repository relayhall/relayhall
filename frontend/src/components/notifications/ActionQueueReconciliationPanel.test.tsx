// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { ActionList } from './ActionList';
import { ActionQueueReconciliationPanel } from './ActionQueueReconciliationPanel';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';

const RECONCILIATION_FIXTURE = {
  asOf: '2026-12-13T10:00:00Z',
  readOnly: true,
  mutatedRows: 0,
  preservedSeenCount: 52,
  baseline: {
    capturedAt: '2026-12-12T22:57:00Z',
    total: 102,
    unseen: 50,
    projects: 9,
    verifyNoVerifier: 43,
    verifyService: 19,
    verifyHuman: 1,
    inProgressInactivity: 37,
    withDependencies: 12,
    explicitStuckZeroCriteria: 2,
    stuckAlertsZeroShepherdsZeroRetries: 39,
  },
  deltaVsBaseline: { totalDelta: 3, unseenDelta: 5 },
  totals: {
    total: 105,
    unseen: 55,
    seen: 50,
    humanRequired: 48,
    agentEligible: 57,
    byKind: { decision: 2, verify: 63, stuck: 40, skill: 0, adjust: 0 },
    byBucket: {
      needs_routing: 43,
      active_review: 19,
      open_human_question: 4,
      expired_authority: 3,
      dependency_wait: 12,
      real_retries: 2,
      unclassified_idle: 22,
    },
    distinctProjects: 9,
  },
  byProject: [
    {
      projectId: PROJECT_ID,
      projectName: 'RelayHall',
      total: 47,
      unseen: 38,
      humanRequired: 20,
      agentEligible: 27,
      byBucket: {
        needs_routing: 15,
        active_review: 10,
        open_human_question: 2,
        expired_authority: 1,
        dependency_wait: 8,
        real_retries: 1,
        unclassified_idle: 10,
      },
    },
  ],
  items: [],
};

const PREVIEW_FIXTURE = {
  projectId: PROJECT_ID,
  projectName: 'RelayHall',
  generatedAt: '2026-12-13T10:00:00Z',
  dryRun: true,
  mutatedRows: 0,
  currentPolicy: {
    projectId: PROJECT_ID,
    projectName: 'RelayHall',
    rolloutMode: 'disabled',
    approvedTestDeviceId: null,
    approvedTestDeviceName: null,
    allowVerifierRole: false,
    allowShepherdRole: false,
    allowWorkerRole: false,
    preserveExplicitHumanRequests: true,
    updatedByPrincipalId: null,
    updatedByHandle: null,
    updateReason: '',
    updatedAt: null,
  },
  summary: {
    totalEvaluatedTasks: 2,
    agentEligibleTasks: 1,
    humanPreservedTasks: 1,
    roleIndependenceViolations: 0,
    missingOwnerGrantCount: 1,
  },
  owners: [
    {
      ownerPrincipalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      ownerHandle: 'operator-1',
      totalTasks: 2,
      agentEligibleCount: 1,
      humanPreservedCount: 1,
      tasks: [
        {
          taskId: '10000000-0000-4000-8000-000000000001',
          title: 'Automated Verifier Ready Card',
          status: 'review',
          actionKey: 'verify:10000000-0000-4000-8000-000000000001',
          bucket: 'active_review',
          ownershipClass: 'agent_eligible',
          proposedAgentRole: 'verifier',
          eligibleForRollout: true,
          preservedForHuman: false,
          preservationReason: null,
          roleIndependenceOk: true,
          verifierUsable: true,
          criteriaCount: 2,
          incompleteDependencyCount: 0,
          openQuestionCount: 0,
        },
        {
          taskId: '10000000-0000-4000-8000-000000000002',
          title: 'Direct Human Question Card',
          status: 'stuck',
          actionKey: 'stuck:10000000-0000-4000-8000-000000000002',
          bucket: 'open_human_question',
          ownershipClass: 'human_required',
          proposedAgentRole: 'none',
          eligibleForRollout: false,
          preservedForHuman: true,
          preservationReason: 'Open direct Stuck escalation asks an explicit question for human resolution',
          roleIndependenceOk: true,
          verifierUsable: true,
          criteriaCount: 1,
          incompleteDependencyCount: 0,
          openQuestionCount: 1,
        },
      ],
    },
  ],
  missingOwnerGrants: [
    {
      principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      handle: 'secondary-owner',
      kind: 'human',
      reason: 'Task owner secondary-owner lacks explicit project write/manager grant for staged rollout',
      requiredGrant: 'project:write or project manager grant',
    },
  ],
};

const VERIFICATION_FIXTURE = {
  projectId: PROJECT_ID,
  projectName: 'RelayHall',
  verifiedAt: '2026-12-13T10:00:00Z',
  readOnly: true,
  policy: PREVIEW_FIXTURE.currentPolicy,
  isolation: { targetProjectIsolated: true, otherProjectsCount: 8, otherProjectsDefaultDisabledCount: 8 },
  roles: {
    workerPrincipalId: 'w1',
    shepherdPrincipalId: 's1',
    verifierPrincipalId: 'v1',
    allThreeDistinct: true,
    roleIndependenceVerified: true,
  },
  approvedTestDevice: { deviceId: DEVICE_ID, name: 'lab-pc', status: 'published', valid: true },
  nonDrainCheck: {
    clientUnavailableSimulated: true,
    openActionCountBefore: 105,
    openActionCountAfter: 105,
    seenCountBefore: 50,
    seenCountAfter: 50,
    seenMarksUnchanged: true,
    openItemsPreserved: true,
    silentDrainBlocked: true,
  },
};

function installMockApi() {
  let currentPolicy = { ...PREVIEW_FIXTURE.currentPolicy };
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

    if (url.endsWith('/notifications/actions')) {
      return ok({
        items: [],
        counts: { decision: 0, verify: 0, stuck: 0, skill: 0, adjust: 0, total: 0, unseen: 0 },
        capped: { decision: false, verify: false, stuck: false, skill: false, adjust: false },
      });
    }
    if (url.endsWith('/notifications/actions/reconcile')) {
      return ok({ success: true, reconciliation: RECONCILIATION_FIXTURE });
    }
    if (url.endsWith('/notifications/actions/reconcile/snapshots') && method === 'GET') {
      return ok({ success: true, snapshots: [] });
    }
    if (url.endsWith('/notifications/actions/reconcile/snapshots') && method === 'POST') {
      return ok({
        success: true,
        snapshot: {
          id: 'snap-1',
          projectId: PROJECT_ID,
          capturedByHandle: 'admin-human',
          snapshotKind: 'reconciliation',
          totalItems: 105,
          humanRequiredCount: 48,
          agentEligibleCount: 57,
          createdAt: '2026-12-13T10:01:00Z',
        },
      }, 201);
    }
    if (url.includes('/preview')) {
      return ok({ success: true, preview: { ...PREVIEW_FIXTURE, currentPolicy } });
    }
    if (url.includes('/verify')) {
      return ok({ success: true, verification: { ...VERIFICATION_FIXTURE, policy: currentPolicy } });
    }
    if (url.includes('/policy') && method === 'PUT') {
      const payload = JSON.parse(String(init?.body || '{}'));
      currentPolicy = { ...currentPolicy, rolloutMode: payload.rolloutMode, approvedTestDeviceId: payload.approvedTestDeviceId };
      return ok({ success: true, policy: currentPolicy });
    }
    if (url.includes('/rollback') && method === 'POST') {
      currentPolicy = { ...currentPolicy, rolloutMode: 'disabled', approvedTestDeviceId: null };
      return ok({ success: true, policy: currentPolicy });
    }
    return ok({ success: true });
  });
}

describe('ActionQueueReconciliationPanel', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    installMockApi();
  });

  afterEach(() => {
    cleanup();
  });

  test('renders baseline comparison, dry-run owner preview, missing grants, snapshot capture, opt-in save, and rollback', async () => {
    render(
      <MemoryRouter>
        <ActionQueueReconciliationPanel />
      </MemoryRouter>,
    );

    expect(await screen.findByText('105')).toBeInTheDocument();
    expect(screen.getByText(/Baseline 102/i)).toBeInTheDocument();
    expect(await screen.findByText('Automated Verifier Ready Card')).toBeInTheDocument();
    expect(screen.getByText(/secondary-owner \(project:write or project manager grant\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Non-drain verified \(OK\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Capture snapshot/i }));
    expect(await screen.findByText(/Captured reconciliation snapshot/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Rollout mode/i), { target: { value: 'enabled' } });
    fireEvent.change(screen.getByLabelText(/Approved test device/i), { target: { value: DEVICE_ID } });
    fireEvent.change(screen.getByLabelText(/Audit reason/i), { target: { value: 'Enable isolated pilot' } });
    fireEvent.click(screen.getByRole('button', { name: /Save rollout policy/i }));
    expect(await screen.findByText(/Saved rollout policy \(enabled\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Rollback to disabled/i }));
    expect(await screen.findByText(/Rolled back RelayHall to disabled/i)).toBeInTheDocument();
  });

  test('ActionList opens reconciliation panel when toggled or via ?reconcile=1', async () => {
    render(
      <MemoryRouter initialEntries={['/action-center?reconcile=1']}>
        <ActionList />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: /Backlog Reconciliation & Staged Agent Rollout/i })).toBeInTheDocument();
  });

  test('reconciliation panel passes axe-core without violations', async () => {
    const { container } = render(
      <MemoryRouter>
        <ActionQueueReconciliationPanel />
      </MemoryRouter>,
    );
    await screen.findByText('Automated Verifier Ready Card');
    await waitFor(async () => {
      const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
      expect(results.violations).toEqual([]);
    });
  });
});
