/*
 * Card e8abb985 OL-3 (Connector option lifecycle, design v0.2 section 5): the
 * "Affected assignments" of a Connector on My connections.
 *
 * Each connection row offers "Affected assignments", which reads that
 * Connector's GET /services/:id/drift. The Action Center's "Needs adjustment"
 * item links to `?affected=<Connector id>`: the row's panel opens on arrival
 * when the Connector is listed here, and a panel of its own opens when it is
 * not (a Connector the person reads but did not connect).
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';
import { CONNECTION_TEMPLATES, type Connection } from '../types/connections';

// Whole-page renders (machinery 9b761f09): bounded per file (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const CONNECTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_SERVICE = '99999999-9999-4999-8999-999999999999';
const CONNECTION: Connection = {
  principalId: CONNECTOR_ID,
  handle: 'connector-laptop',
  displayName: 'Laptop',
  status: 'active',
  lastSeenAt: new Date(Date.now() - 3600_000).toISOString(),
  purpose: 'Connector for service laptop',
  service: {
    id: SERVICE_ID, slug: 'laptop', name: 'Laptop',
    description: CONNECTION_TEMPLATES[0].registrationText,
    status: 'draft', runtimeMode: 'direct', createdAt: null,
  },
  credentials: [],
  agents: [],
};
const GROUP = {
  key: `${SERVICE_ID}|model=gpt-legacy`, concealed: false, serviceId: SERVICE_ID, connectorName: 'Laptop', address: 'model=gpt-legacy',
  legacyLabel: 'GPT Legacy', classes: ['CHOICE_WITHDRAWN'], retiredInVersion: 3, retiredAt: '2026-12-02T10:00:00.000Z',
  currentVersion: 4, blocksAutoRun: true, counts: { task: 4, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 4 },
};

const driftCalls = () => fetchMock.mock.calls.filter(([url]: any[]) => String(url).includes('/drift'));

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const target = String(url);
    if (target.endsWith('/principals/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'user' }, scopes: ['tasks:read', 'services:read'] }) };
    }
    if (target.endsWith('/principals/me/connectors')) {
      return { ok: true, status: 200, json: async () => ({ success: true, connectors: [CONNECTION], instructions: null, mayLoosenCredentialTransport: false }) };
    }
    if (target.endsWith('/warrants')) return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) };
    if (target.endsWith(`/services/${SERVICE_ID}/drift`)) {
      return { ok: true, status: 200, json: async () => ({ success: true, serviceId: SERVICE_ID, groups: [GROUP], counts: { groups: 1, holders: GROUP.counts }, capped: false }) };
    }
    if (target.endsWith(`/services/${OTHER_SERVICE}/drift`)) {
      return { ok: true, status: 200, json: async () => ({ success: true, serviceId: OTHER_SERVICE, groups: [], counts: { groups: 0, holders: { total: 0 } }, capped: false }) };
    }
    throw new Error(`unexpected fetch: ${target}`);
  });
});
afterEach(cleanup);

describe('Affected assignments on My connections', () => {
  it('reads nothing until asked, then opens the row panel for that Connector', async () => {
    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    expect(driftCalls()).toHaveLength(0);
    const row = screen.getByText('Laptop').closest('li') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Advanced' }));
    const toggle = within(row).getByRole('button', { name: 'Affected assignments' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await within(row).findByText('GPT Legacy')).toBeInTheDocument();
    expect(within(row).getByRole('heading', { name: 'Affected assignments on Laptop' })).toBeInTheDocument();
    expect(String(driftCalls()[0][0])).toMatch(new RegExp(`/services/${SERVICE_ID}/drift$`));
  });

  it('opens the listed row on arrival from the Action Center link (?affected=)', async () => {
    render(<MemoryRouter initialEntries={[`/settings/connections?affected=${SERVICE_ID}`]}><MyConnectionsPage /></MemoryRouter>);
    const row = (await screen.findByText('Laptop')).closest('li') as HTMLElement;
    expect(await within(row).findByText('GPT Legacy')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Affected assignments' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens a panel of its own for a Connector not listed here', async () => {
    render(<MemoryRouter initialEntries={[`/settings/connections?affected=${OTHER_SERVICE}`]}><MyConnectionsPage /></MemoryRouter>);
    expect(await screen.findByRole('heading', { level: 2, name: 'Affected assignments' })).toBeInTheDocument();
    expect(await screen.findByText('Nothing you can read needs adjustment on this Connector.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    const row = screen.getByText('Laptop').closest('li') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Advanced' }));
    expect(within(row).getByRole('button', { name: 'Affected assignments' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('OL-5: Refresh options now clears caches, re-reads descriptor/drift/client-state without publishing, and shows client-updated hint', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && String(url).includes('/descriptor')) {
        throw new Error('Refresh options now must never publish');
      }
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'user' }, scopes: ['tasks:read', 'services:read'] }) };
      }
      if (target.endsWith('/principals/me/connectors')) {
        return { ok: true, status: 200, json: async () => ({ success: true, connectors: [CONNECTION], instructions: null, mayLoosenCredentialTransport: false }) };
      }
      if (target.endsWith('/warrants')) return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) };
      if (target.endsWith(`/services/${SERVICE_ID}/descriptor`)) {
        return { ok: true, status: 200, json: async () => ({ success: true, descriptorVersion: { version: 4, createdAt: '2026-12-01T10:00:00.000Z', descriptor: { options: [] } } }) };
      }
      if (target.endsWith(`/services/${SERVICE_ID}/drift`)) {
        return { ok: true, status: 200, json: async () => ({ success: true, serviceId: SERVICE_ID, groups: [GROUP], counts: { groups: 1, holders: GROUP.counts }, capped: false }) };
      }
      if (target.endsWith(`/connectors/${CONNECTOR_ID}/client-state`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            advisory: true,
            connectorPrincipalId: CONNECTOR_ID,
            reportedAt: '2026-12-02T12:00:00.000Z',
            headDescriptorVersion: 4,
            headDescriptorPublishedAt: '2026-12-01T10:00:00.000Z',
            clientUpdatedAfterPublish: true,
            components: {
              mcpProxy: { component: 'mcpProxy', installedVersion: '2.1.0', reportedAt: '2026-12-02T12:00:00.000Z', status: 'on' },
            },
          }),
        };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    const row = (await screen.findByText('Laptop')).closest('li') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Advanced' }));
    const refreshBtn = within(row).getByRole('button', { name: 'Refresh options now' });
    await userEvent.click(refreshBtn);

    expect(await within(row).findByText(/Connector reported version 2\.1\.0 at/i)).toBeInTheDocument();
    expect(within(row).getByText('The Connector was updated after its options were last published. Its owner should review the options and publish.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith(`/services/${SERVICE_ID}/descriptor`))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith(`/services/${SERVICE_ID}/drift`))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith(`/connectors/${CONNECTOR_ID}/client-state`))).toBe(true);
  });
});
