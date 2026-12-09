// @vitest-environment jsdom
/**
 * Connector pages progressive-disclosure restructure (design 5.2, E1501/E1502):
 *  - MyConnectionsPage Tier 1 keeps primary everyday actions compact (<= 4 controls)
 *    and separates governance/technical controls into 3 collapsible Tier 2 subsections
 *    with HelpTip annotations and InvokerDisclosurePanel reachability.
 *  - ServicesPage keeps active knowledge sources & registration first, grouping
 *    platform enforcement switches and gateway border management into collapsible panels.
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';
import { ServicesPage } from './ServicesPage';
import { CONNECTION_TEMPLATES, type Connection } from '../types/connections';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
  auth: { getToken: () => 't', clearToken: () => {}, isAuthenticated: () => true, logout: () => {} },
}));

const CONNECTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SERVICE_ID = '11111111-1111-4111-8111-111111111111';

const HARNESS_CONNECTION: Connection = {
  principalId: CONNECTOR_ID,
  handle: 'connector-laptop',
  displayName: 'Laptop',
  status: 'active',
  connectorOrigin: 'registry',
  ownerControl: false,
  lastSeenAt: new Date(Date.now() - 120_000).toISOString(),
  purpose: 'Harness laptop connector',
  objectCap: { mode: 'parent', projectIds: [], rules: [] },
  service: {
    id: SERVICE_ID,
    slug: 'laptop',
    name: 'Laptop',
    description: CONNECTION_TEMPLATES[0].registrationText,
    status: 'published',
    runtimeMode: 'direct',
    selectability: 'on_approval',
    automationMarked: false,
    automationMarkDerived: false,
    decisionWakeEnabled: true,
    createdAt: null,
  },
  credentials: [
    {
      id: 'cred-1',
      keyId: 'rh_live_1',
      label: 'Primary MCP key',
      scopes: ['tasks:read', 'tasks:write'],
      transport: 'mcp',
      createdAt: '2026-12-01T00:00:00.000Z',
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: new Date(Date.now() - 60_000).toISOString(),
      graceUntil: null,
      revealCount: 0,
      revealable: false,
      state: 'live',
      cliHandoffRequesterAt: null,
    },
  ],
  agents: [],
};

function installMockRoutes() {
  fetchMock.mockImplementation(async (url: RequestInfo | URL) => {
    const target = String(url);
    if (target.endsWith('/principals/me')) {
      return new Response(
        JSON.stringify({
          success: true,
          principal: { id: 'me-1', handle: 'ada', role: 'admin', kind: 'human' },
          scopes: ['root', 'tasks:read', 'tasks:write'],
          delegableScopes: ['tasks:read', 'tasks:write'],
        }),
        { status: 200 },
      );
    }
    if (target.endsWith('/principals/me/connectors')) {
      return new Response(
        JSON.stringify({
          success: true,
          connectors: [HARNESS_CONNECTION],
          instructions: {
            boardEndpoint: 'https://relayhall.example/mcp',
            mcpConfig: '{"mcpServers":{}}',
            cliEnv: 'RELAYHALL_TOKEN=...',
            bootstrapLine: 'relayhall connect',
            bootstrapPrompt: 'Connect to board',
          },
          mayLoosenCredentialTransport: true,
        }),
        { status: 200 },
      );
    }
    if (target.endsWith('/warrants')) {
      return new Response(JSON.stringify({ success: true, warrants: [] }), { status: 200 });
    }
    if (target.endsWith('/projects')) {
      return new Response(JSON.stringify({ success: true, projects: [] }), { status: 200 });
    }
    if (target.includes('/invoker-disclosure')) {
      return new Response(
        JSON.stringify({
          success: true,
          invokerDisclosure: {
            serviceId: SERVICE_ID,
            standing: 'administrator',
            groupIds: [],
            subjectMode: 'pairwise',
            handleDisclosed: false,
            pushEnabled: true,
          },
        }),
        { status: 200 },
      );
    }
    if (target.endsWith('/groups')) {
      return new Response(JSON.stringify({ success: true, groups: [] }), { status: 200 });
    }
    if (target.endsWith('/knowledge-source-registrations')) {
      return new Response(JSON.stringify({ success: true, registrations: [] }), { status: 200 });
    }
    if (target.endsWith('/services/selectability/settings')) {
      return new Response(JSON.stringify({ success: true, connectorSelectabilityEnforced: false }), { status: 200 });
    }
    if (target.endsWith('/services/selectability/settings/preflight')) {
      return new Response(
        JSON.stringify({
          success: true,
          connectorSelectabilityEnforced: false,
          counts: {
            postClearingDefaultCount: 0,
            passingDefaultCount: 0,
            failingDefaultCount: 0,
            postClearingTaskNamingCount: 0,
            passingTaskNamingCount: 0,
            failingTaskNamingCount: 0,
            legacyOpenTaskNamingCount: 0,
            tasksWithoutEffectiveOwnerCount: 0,
            tasksWithEmptyVerifierCount: 0,
          },
          postClearingDefaults: [],
          postClearingTaskNamings: [],
          tasksWithoutEffectiveOwner: [],
          tasksWithEmptyVerifier: [],
        }),
        { status: 200 },
      );
    }
    if (target.endsWith('/services/execution-choices/settings')) {
      return new Response(
        JSON.stringify({ success: true, executionChoicesEnforced: false, updatedAt: null, updatedByPrincipalId: null }),
        { status: 200 },
      );
    }
    if (
      target.endsWith('/gateway/installations') ||
      target.endsWith('/gateway/venues') ||
      target.endsWith('/identity-links/platform') ||
      target.endsWith('/gateway/audiences') ||
      target.endsWith('/gateway/venues/watchdog') ||
      target.endsWith('/gateway/dead-letters') ||
      target.endsWith('/services')
    ) {
      return new Response(JSON.stringify({ success: true, installations: [], venues: [], links: [], audiences: [], deadLetters: [], services: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  installMockRoutes();
});

afterEach(cleanup);

describe('5.2 Connector Pages Restructure', () => {
  it('keeps MyConnectionsPage Tier 1 clean (<= 4 controls) and structures Tier 2 into 3 subsections with HelpTips and InvokerDisclosure', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <MyConnectionsPage />
      </MemoryRouter>,
    );

    const card = (await screen.findByRole('heading', { name: 'Laptop' })).closest('li') as HTMLElement;
    const tier1Tools = card.querySelector('.conn-item-tools') as HTMLElement;
    expect(within(tier1Tools).getAllByRole('button')).toHaveLength(4);
    expect(within(tier1Tools).getByRole('button', { name: 'Pair a computer' })).toBeInTheDocument();
    expect(within(tier1Tools).getByRole('button', { name: 'Hold' })).toBeInTheDocument();
    expect(within(tier1Tools).getByRole('button', { name: 'Setup' })).toBeInTheDocument();
    expect(within(tier1Tools).getByRole('button', { name: 'Advanced' })).toBeInTheDocument();

    // Governance controls stay absent until Advanced is opened
    expect(within(card).queryByRole('button', { name: 'Appoint as Main' })).toBeNull();
    expect(within(card).queryByRole('combobox', { name: /Selectability/i })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Edit object access' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Affected assignments' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Invoker disclosure' })).toBeNull();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);

    // Open Tier 2
    await user.click(within(tier1Tools).getByRole('button', { name: 'Advanced' }));
    const sections = Array.from(card.querySelectorAll('details.conn-tier2-section')) as HTMLDetailsElement[];
    expect(sections).toHaveLength(3);
    for (const section of sections) {
      expect(section.open).toBe(false);
      expect(section.querySelector('.conn-tier2-chevron')).not.toBeNull();
    }
    expect(within(card).getByText('Access & Authority')).toBeInTheDocument();
    expect(within(card).getByText('Credentials & Technical Setup')).toBeInTheDocument();
    expect(within(card).getByText('Sub-Agents, Budgets & Lifecycle')).toBeInTheDocument();
    // Expand each collapsed Tier 2 subsection cleanly
    for (const section of sections) {
      await user.click(section.querySelector('summary') as HTMLElement);
      expect(section.open).toBe(true);
    }

    // Verify all 6 HelpTip triggers exist and open accessible role="dialog" popovers
    const helpButtons = [
      'Help: Selectability for Laptop',
      'Help: Automation Connector for Laptop',
      'Help: Object access for Laptop',
      'Help: Transport pin',
      'Help: CLI hand-off requester',
      'Help: What this Connector is told for Laptop',
    ];
    for (const label of helpButtons) {
      expect(within(card).getByRole('button', { name: label })).toBeInTheDocument();
    }

    await user.click(within(card).getByRole('button', { name: 'Help: Selectability for Laptop' }));
    const dialog = await screen.findByRole('dialog', { name: 'Selectability' });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /relayhall\.com/i })).toHaveAttribute(
      'href',
      expect.stringContaining('/docs/connectors#selectability'),
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Selectability' })).toBeNull());

    // Open Invoker disclosure ("What this Connector is told") inside Tier 2
    await user.click(within(card).getByRole('button', { name: 'Invoker disclosure' }));
    expect(await within(card).findByRole('heading', { name: /What this Connector is told/i })).toBeInTheDocument();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);
  });

  it('organizes ServicesPage with primary registrations first and collapsible platform switches + gateway borders below', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <ServicesPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Knowledge sources' })).toBeInTheDocument();
    const switchesDetails = screen.getByTestId('services-advanced-switches') as HTMLDetailsElement;
    const gatewayDetails = screen.getByTestId('services-advanced-gateway') as HTMLDetailsElement;
    expect(switchesDetails.open).toBe(false);
    expect(gatewayDetails.open).toBe(false);

    // HelpTip at top level opens dialog
    await user.click(screen.getByRole('button', { name: 'Help: Knowledge source registration' }));
    expect(await screen.findByRole('dialog', { name: 'Knowledge source registration' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Knowledge source registration' })).toBeNull());

    // Expand platform enforcement switches and gateway borders
    await user.click(switchesDetails.querySelector('summary') as HTMLElement);
    expect(switchesDetails.open).toBe(true);
    expect(await screen.findByRole('heading', { name: 'Connector Selectability Enforcement' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Execution Choices Enforcement' })).toBeInTheDocument();

    await user.click(gatewayDetails.querySelector('summary') as HTMLElement);
    expect(gatewayDetails.open).toBe(true);
    expect(
      await screen.findByRole('heading', { name: /Messaging Gateway Installations & Room Clearances/i }),
    ).toBeInTheDocument();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);
  });

  it('RELAYHAL-33 & RELAYHAL-43: persists Automation Connector mark across refresh, shows floating dismissible/auto-dismissing toast, and defaults subsections collapsed', async () => {
    let automationMarked = false;
    fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return new Response(
          JSON.stringify({
            success: true,
            principal: { id: 'me-1', handle: 'ada', role: 'admin', kind: 'human' },
            scopes: ['root', 'tasks:read', 'tasks:write'],
            delegableScopes: ['tasks:read', 'tasks:write'],
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/principals/me/connectors')) {
        return new Response(
          JSON.stringify({
            success: true,
            connectors: [
              {
                ...HARNESS_CONNECTION,
                service: {
                  ...HARNESS_CONNECTION.service,
                  automationMarked,
                  automationMarkStored: automationMarked,
                  automationMarkDerived: false,
                  automationMarkedByPrincipalId: automationMarked ? 'me-1' : null,
                  automationMarkedAt: automationMarked ? '2026-12-08T12:00:00.000Z' : null,
                },
              },
            ],
            instructions: {
              boardEndpoint: 'https://relayhall.example/mcp',
              mcpConfig: '{"mcpServers":{}}',
              cliEnv: 'RELAYHALL_TOKEN=...',
              bootstrapLine: 'relayhall connect',
              bootstrapPrompt: 'Connect to board',
            },
            mayLoosenCredentialTransport: true,
          }),
          { status: 200 },
        );
      }
      if (target.endsWith(`/services/${SERVICE_ID}/automation-mark`) && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body || '{}'));
        automationMarked = Boolean(body.automationMarked);
        return new Response(
          JSON.stringify({
            success: true,
            service: {
              ...HARNESS_CONNECTION.service,
              automationMarked,
              automationMarkStored: automationMarked,
            },
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/warrants')) return new Response(JSON.stringify({ success: true, warrants: [] }), { status: 200 });
      if (target.endsWith('/projects')) return new Response(JSON.stringify({ success: true, projects: [] }), { status: 200 });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const user = userEvent.setup();
    const { container, unmount } = render(
      <MemoryRouter>
        <MyConnectionsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Laptop')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Advanced' }));

    const sections = Array.from(container.querySelectorAll('details.conn-tier2-section')) as HTMLDetailsElement[];
    expect(sections).toHaveLength(3);
    expect(sections.every((s) => !s.open)).toBe(true);

    // Open only Access & Authority
    await user.click(sections[0].querySelector('summary') as HTMLElement);
    expect(sections[0].open).toBe(true);
    expect(sections[1].open).toBe(false);
    expect(sections[2].open).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Mark as Automation Connector' }));

    await screen.findByText('Laptop is now marked as an Automation Connector.');
    const toast = container.querySelector('.conn-toast') as HTMLElement | null;
    expect(toast).not.toBeNull();
    expect(toast).toHaveAttribute('role', 'status');
    expect(toast).toHaveClass('conn-toast', 'conn-notice');
    expect(await screen.findByRole('button', { name: 'Remove automation mark' })).toBeInTheDocument();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);

    // Dismiss button removes toast cleanly
    await user.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(container.querySelector('.conn-toast')).toBeNull();

    // Simulate full page reload: persisted automationMarked stays flipped to Remove automation mark
    unmount();
    render(
      <MemoryRouter>
        <MyConnectionsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Laptop')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    const reloadedSection = document.querySelector('details.conn-tier2-section') as HTMLDetailsElement;
    expect(reloadedSection.open).toBe(false);
    await user.click(reloadedSection.querySelector('summary') as HTMLElement);
    expect(await screen.findByRole('button', { name: 'Remove automation mark' })).toBeInTheDocument();

    // Auto-dismiss after 3.5s on next notice
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove automation mark' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.querySelector('.conn-toast')).toHaveTextContent('Removed the Automation Connector mark from Laptop.');
      await act(async () => {
        vi.advanceTimersByTime(3500);
      });
      expect(document.querySelector('.conn-toast')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
