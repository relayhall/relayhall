// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fetchMock = vi.fn();

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({
    me: { id: 'owner-1', handle: 'ada', role: 'member', kind: 'human' },
    scopes: ['tasks:write'],
  }),
  usePrincipals: () => ({ principals: [] }),
}));

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { ApprovalsQueue } from './ApprovalsQueue';

function execItem(id: string, requesterHandle: string, selfCases?: string[]) {
  return {
    id,
    kind: 'change',
    status: 'pending',
    requesterPrincipalId: 'agent-1',
    requesterHandle,
    targetTaskId: 'task-1',
    targetTaskTitle: 'Nightly Task',
    requestedScopes: [],
    requestedRules: [],
    approvedScopes: null,
    lapseReason: null,
    denialReason: null,
    requestedAt: '2026-12-04T12:00:00.000Z',
    pendingExpiresAt: '2099-01-01T00:00:00.000Z',
    collectExpiresAt: null,
    view: 'decider',
    decidable: true,
    decisionRefusal: null,
    ...(selfCases ? { selfCases } : {}),
    change: {
      targetType: 'task.execution_settings',
      targetId: 'task-1',
      targetObjects: null,
      granteeType: null,
      granteePrincipalId: null,
      granteeHandle: null,
      reason: 'Need higher effort for nightly suite',
      spec: {
        type: 'task.execution_settings',
        before: { role: 'shepherd', effort: 'low' },
        requested: { role: 'shepherd', effort: 'high' },
        approved: null,
        diff: null,
      },
      appliedAt: null,
      appliedEffect: null,
      deciderStanding: 'owner',
      relatedTaskId: 'task-1',
      relatedPhaseId: null,
    },
    fieldDiff: [{ field: 'effort', before: 'low', after: 'high' }],
    relationships: null,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
});
afterEach(cleanup);

describe('ApprovalsQueue X5 task.execution_settings', () => {
  test('EDIT_STALE refreshes the queue with lapsed notice; selfApproved reports self-approval', async () => {
    const staleId = '11111111-1111-4111-8111-111111111111';
    const selfId = '22222222-2222-4222-8222-222222222222';
    let listCalls = 0;
    const surfaced: Array<{ kind: string; message: string }> = [];

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes(`/approvals/${staleId}/approve`) && init?.method === 'POST') {
        return new Response(JSON.stringify({
          success: false,
          code: 'EDIT_STALE',
          message: 'the role execution settings changed since filing',
        }), { status: 409 });
      }
      if (target.includes(`/approvals/${selfId}/approve`) && init?.method === 'POST') {
        return new Response(JSON.stringify({
          success: true,
          selfApproved: true,
        }), { status: 200 });
      }
      if (target.includes('/approvals')) {
        listCalls += 1;
        return new Response(JSON.stringify({
          success: true,
          view: 'hub',
          approvals: [
            execItem(staleId, 'agent-stale'),
            execItem(selfId, 'agent-self', ['a']),
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    render(
      <MemoryRouter>
        <ApprovalsQueue
          mount="hub"
          principalById={new Map()}
          deepLinkApprovalId={null}
          requestStepUp={(req) => { void req.onToken('su_x5_tok'); }}
          surface={(kind, message) => surfaced.push({ kind, message })}
        />
      </MemoryRouter>,
    );

    const staleRow = (await screen.findByText('agent-stale')).closest('li')!;
    await userEvent.click(within(staleRow).getByRole('button', { name: 'Review' }));
    await userEvent.click(within(staleRow).getByRole('button', { name: 'Approve as requested' }));
    await waitFor(() =>
      expect(surfaced).toContainEqual(expect.objectContaining({
        kind: 'error',
        message: expect.stringMatching(/EDIT_STALE:.*This request has lapsed/i),
      })),
    );
    expect(listCalls).toBeGreaterThanOrEqual(2);

    const selfRow = (await screen.findByText('agent-self')).closest('li')!;
    await userEvent.click(within(selfRow).getByRole('button', { name: 'Review' }));
    await userEvent.click(within(selfRow).getByRole('button', { name: 'Approve as requested' }));
    await waitFor(() =>
      expect(surfaced).toContainEqual(expect.objectContaining({
        kind: 'notice',
        message: expect.stringMatching(/Approved \(recorded as self-approval\)/i),
      })),
    );
  });
});
