/*
 * Holding a connection by hand on My connections (owner ruling E492, Budgets
 * design section 3.2; slice H1).
 *
 * The page decides no authority: it sends the one batch the REST route and
 * `relayhall holds set` send (this connection only, a reason, agents-only when
 * asked) and shows what the board answered, a refusal included. Releasing is
 * not here: a person releases from the Action Center with step-up.
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';
import { CONNECTION_TEMPLATES, type Connection } from '../types/connections';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const CONNECTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONNECTION: Connection = {
  principalId: CONNECTOR_ID,
  handle: 'connector-laptop',
  displayName: 'Laptop',
  status: 'active',
  lastSeenAt: new Date(Date.now() - 3600_000).toISOString(),
  purpose: 'Connector for service laptop',
  service: {
    id: 's1', slug: 'laptop', name: 'Laptop',
    description: CONNECTION_TEMPLATES[0].registrationText,
    status: 'draft', runtimeMode: 'direct', createdAt: null,
  },
  credentials: [],
  agents: [],
};

let holdReply: { status: number; body: unknown } = { status: 200, body: { success: true, opened: ['h-1'], kept: [] } };
const arm = () => {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith('/connector-holds/batch-set')) {
      return { ok: holdReply.status < 400, status: holdReply.status, json: async () => holdReply.body };
    }
    if (target.endsWith('/principals/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'user' }, scopes: ['tasks:read'] }) };
    }
    if (target.endsWith('/principals/me/connectors')) {
      return { ok: true, status: 200, json: async () => ({ success: true, connectors: [CONNECTION], instructions: null, mayLoosenCredentialTransport: false }) };
    }
    if (target.endsWith('/warrants')) return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) };
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ success: true }) };
    throw new Error(`unexpected fetch: ${target}`);
  });
};

const holdCalls = () => fetchMock.mock.calls.filter(([url]: any[]) => String(url).endsWith('/connector-holds/batch-set'));

beforeEach(() => {
  fetchMock.mockReset();
  holdReply = { status: 200, body: { success: true, opened: ['h-1'], kept: [] } };
  arm();
});
afterEach(cleanup);

describe('holding a connection by hand', () => {
  it('sends one batch for this connection only, with the reason and agents-only when asked', async () => {
    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    const row = screen.getByText('Laptop').closest('li') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Hold' }));
    const submit = within(row).getByRole('button', { name: 'Hold this connection' });
    expect(submit).toBeDisabled();
    await userEvent.type(within(row).getByLabelText('Reason for the hold'), 'Runaway overnight loop');
    await userEvent.click(within(row).getByLabelText(/Hold only its agents/));
    await userEvent.click(submit);
    await waitFor(() => expect(holdCalls()).toHaveLength(1));
    const [, init] = holdCalls()[0];
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      connectorIds: [CONNECTOR_ID], reasonCode: 'manual-hold', reasonText: 'Runaway overnight loop', agentsOnly: true,
    });
    expect(await screen.findByText(/^Held Laptop\./)).toBeInTheDocument();
  });

  it('shows the board refusal as it came', async () => {
    holdReply = { status: 403, body: { success: false, code: 'SESSION_ONLY', message: 'Setting a connector hold is a login-session act' } };
    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    const row = screen.getByText('Laptop').closest('li') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Hold' }));
    await userEvent.type(within(row).getByLabelText('Reason for the hold'), 'Check it');
    await userEvent.click(within(row).getByRole('button', { name: 'Hold this connection' }));
    expect(await screen.findByText('Setting a connector hold is a login-session act')).toBeInTheDocument();
  });
});
