// @vitest-environment jsdom
/**
 * A connector hold in force on the Action Center's hub (owner ruling E492,
 * Budgets design section 3.2; slice H1).
 *
 * Pinned here, against the server's hub fields (never authority the page works
 * out for itself):
 *   - the item reads as a connector hold: the held connector, the holder's
 *     reason as untrusted text, what is held, and no History or Approve/Deny;
 *   - where the server says this session may release it (`decidable`), the
 *     release form asks for ONE step-up bound to (connector.hold.release, the
 *     hold id) and posts the route the server named, with the window and the
 *     extra share; where it may not, no release control is drawn;
 *   - the kind filter offers connector holds.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const useMyPrincipal = vi.fn();
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => useMyPrincipal(),
  usePrincipals: () => ({ principals: [] }),
}));

const HOLD_ID = '3b9d2c1e-5f4a-4b6c-8d7e-9f0a1b2c3d4e';
const fetchCalls: Array<{ url: string; options?: RequestInit }> = [];
let hubItems: any[] = [];
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, options?: RequestInit) => {
    fetchCalls.push({ url, options });
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    if (url.endsWith(`/connector-holds/${HOLD_ID}/release`)) return reply(200, { success: true, hold: { id: HOLD_ID, inForce: false } });
    if (url.endsWith('/auth/step-up/methods')) return reply(200, { success: true, methods: ['password'], preferred: 'password' });
    if (url.endsWith('/auth/step-up')) return reply(200, { success: true, stepUpToken: 'rhsu_hold_1' });
    if (url.includes('/notifications/actions')) {
      return reply(200, { success: true, items: [], counts: { decision: 0, verify: 0, stuck: 0, skill: 0, total: 0 },
        capped: { decision: false, verify: false, stuck: false, skill: false } });
    }
    if (url.includes('view=hub')) return reply(200, { success: true, view: 'hub', approvals: hubItems });
    return reply(200, { success: true, approvals: [] });
  }),
  auth: { getToken: () => 't', clearToken: () => {} },
}));

import { ApprovalsPage } from '../../pages/ApprovalsPage';

function hold(over: Record<string, unknown> = {}) {
  return {
    id: HOLD_ID, kind: 'hold', status: 'pending', requesterPrincipalId: 'conn-1', requesterHandle: 'laptop-connector',
    requestedAt: '2026-10-28T10:00:00.000Z', pendingExpiresAt: null, collectExpiresAt: null,
    targetTaskId: null, targetTaskTitle: null, requestedScopes: [], requestedRules: [], approvedScopes: null,
    lapseReason: null, denialReason: null,
    connectorHold: { connectorId: 'conn-1', accountId: 'acct-1', holderKind: 'plugin', reasonCode: 'weekly-budget',
      reasonText: 'Weekly budget: 31 points ahead of plan', agentsOnly: false, expiresAt: null },
    refs: { task: null, phase: null, project: null },
    ownership: { class: 'board', groups: [], ownerHandle: null, ownerIsViewer: false },
    deciders: { rule: 'A person signed in to the dashboard, with step-up.', stepUp: true },
    decidable: true,
    decideVia: { release: `/connector-holds/${HOLD_ID}/release`, stepUpAction: 'connector.hold.release' },
    ...over,
  };
}

async function openHold() {
  render(<MemoryRouter initialEntries={['/approvals']}><ApprovalsPage /></MemoryRouter>);
  const row = (await screen.findByText('laptop-connector')).closest('li') as HTMLElement;
  await userEvent.click(within(row).getByRole('button', { name: 'Review' }));
  return row;
}

beforeEach(() => {
  useMyPrincipal.mockReturnValue({ me: { id: 'acct-1', role: 'editor', handle: 'owner' }, scopes: ['tasks:read'], loading: false });
  fetchCalls.length = 0;
  hubItems = [hold()];
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('a connector hold on the hub', () => {
  test('reads as a hold: the connector, the untrusted reason, what is held; no History and no Approve or Deny', async () => {
    const row = await openHold();
    expect(within(row).getByText('Connector hold')).toBeInTheDocument();
    expect(within(row).getByText(/is on hold \(weekly-budget\)/)).toBeInTheDocument();
    expect(within(row).getByRole('note', { name: /untrusted text/ })).toHaveTextContent('weekly-budget: Weekly budget: 31 points ahead of plan');
    expect(within(row).getByText(/The connector and every agent under it/)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /History/ })).toBeNull();
    expect(within(row).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(row).queryByRole('button', { name: 'Deny' })).toBeNull();
  });

  test('a release takes one step-up bound to the hold and posts the route the server named', async () => {
    const row = await openHold();
    await userEvent.clear(within(row).getByLabelText(/Release window/));
    await userEvent.type(within(row).getByLabelText(/Release window/), '12');
    await userEvent.type(within(row).getByLabelText(/Extra share/), '5');
    await userEvent.click(within(row).getByRole('button', { name: 'Release the hold' }));
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(fetchCalls.some((call) => call.url.endsWith(`/connector-holds/${HOLD_ID}/release`))).toBe(true));
    const minted = fetchCalls.filter((call) => call.url.endsWith('/auth/step-up')).map((call) => JSON.parse(String(call.options?.body)));
    expect(minted).toEqual([{ password: 'hunter2', action: 'connector.hold.release', targetId: HOLD_ID }]);
    const released = fetchCalls.filter((call) => call.url.endsWith(`/connector-holds/${HOLD_ID}/release`));
    expect(released).toHaveLength(1);
    expect(released[0].options?.method).toBe('POST');
    expect(JSON.parse(String(released[0].options?.body))).toEqual({ durationHours: 12, extraShare: 5, stepUpToken: 'rhsu_hold_1' });
    expect(await screen.findByText(/^Released\./)).toBeInTheDocument();
  });

  test('a hold this session may not release draws no release control', async () => {
    hubItems = [hold({ decidable: false, connectorHold: { ...hold().connectorHold, holderKind: 'administrator' } })];
    const row = await openHold();
    expect(within(row).queryByRole('button', { name: 'Release the hold' })).toBeNull();
    expect(within(row).getByText('Only an administrator releases a hold an administrator opened.')).toBeInTheDocument();
    expect(within(row).getByText(/Waiting on someone else/)).toBeInTheDocument();
  });

  test('the kind filter offers connector holds', async () => {
    render(<MemoryRouter initialEntries={['/approvals']}><ApprovalsPage /></MemoryRouter>);
    await screen.findByText('laptop-connector');
    expect(screen.getByRole('option', { name: 'Connector hold' })).toBeInTheDocument();
  });
});
