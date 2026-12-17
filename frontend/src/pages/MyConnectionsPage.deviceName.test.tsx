// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';

const CONNECTOR_ID = '22222222-2222-4222-8222-222222222222';
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) => fetchMock(input, init),
}));

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('4.4 MyConnectionsPage device badge, multi-host warning & device settings', () => {
  it('shows resolved device badge, multi-host warning, and saves Device settings via PATCH', async () => {
    const user = userEvent.setup();
    let patchBody: Record<string, unknown> | null = null;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/principals/me/connectors') && (!init?.method || init.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            connectors: [
              {
                principalId: CONNECTOR_ID,
                handle: 'connector-laptop',
                displayName: 'Laptop Connector',
                status: 'active',
                lastSeenAt: null,
                purpose: null,
                connectorOrigin: 'registry',
                deviceName: 'Work Mac Studio',
                shareOsHostname: true,
                effectiveDevice: 'Work Mac Studio',
                deviceSource: 'manual',
                reportedHostnames: ['mac-a.local', 'linux-b.local'],
                multipleHostnamesDetected: true,
                service: { id: 'svc-1', slug: 'laptop', name: 'Laptop Connector', description: '', status: 'active' },
                credentials: [],
                agents: [],
              },
            ],
            instructions: {
              boardEndpoint: 'https://board.example',
              bootstrapLine: 'line',
              mcpConfig: {},
              cliEnv: {},
              previewPath: '/preview',
              credentialPlaceholder: '<paste>',
            },
          }),
        };
      }
      if (url.includes(`/principals/me/connectors/${CONNECTOR_ID}/device`) && init?.method === 'PATCH') {
        patchBody = JSON.parse(String(init.body));
        return { ok: true, status: 200, json: async () => ({ success: true, deviceName: 'Home Desk', shareOsHostname: false }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, scopes: ['tasks:read'], delegableScopes: ['tasks:read'], principals: [], items: [], warrants: [], links: [] }) };
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);

    expect(await screen.findByText('Device: Work Mac Studio (custom)')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Multiple OS hostnames reported \(mac-a\.local, linux-b\.local\)/);

    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    await user.click(screen.getByRole('button', { name: 'Device settings' }));
    const input = screen.getByLabelText(/Device name \(optional\)/i);
    await user.clear(input);
    await user.type(input, 'Home Desk');
    await user.click(screen.getByLabelText(/Allow connector to report OS hostname automatically/i));
    await user.click(screen.getByRole('button', { name: 'Save device' }));

    await waitFor(() => {
      expect(patchBody).toEqual({ deviceName: 'Home Desk', shareOsHostname: false });
    });
  });

  it('surfaces the server refusal message when Save device is refused (e.g. non-owner or revoked ownership 404)', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/principals/me/connectors') && (!init?.method || init.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            connectors: [
              {
                principalId: CONNECTOR_ID,
                handle: 'connector-laptop',
                displayName: 'Laptop Connector',
                status: 'active',
                lastSeenAt: null,
                purpose: null,
                connectorOrigin: 'registry',
                deviceName: null,
                shareOsHostname: true,
                effectiveDevice: null,
                deviceSource: null,
                reportedHostnames: [],
                multipleHostnamesDetected: false,
                service: { id: 'svc-1', slug: 'laptop', name: 'Laptop Connector', description: '', status: 'active' },
                credentials: [],
                agents: [],
              },
            ],
            instructions: {
              boardEndpoint: 'https://board.example',
              bootstrapLine: 'line',
              mcpConfig: {},
              cliEnv: {},
              previewPath: '/preview',
              credentialPlaceholder: '<paste>',
            },
          }),
        };
      }
      if (url.includes(`/principals/me/connectors/${CONNECTOR_ID}/device`) && init?.method === 'PATCH') {
        return {
          ok: false,
          status: 404,
          json: async () => ({ success: false, code: 'CONNECTOR_NOT_FOUND', error: 'Connector was not found under this Account' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, scopes: ['tasks:read'], delegableScopes: ['tasks:read'], principals: [], items: [], warrants: [], links: [] }) };
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    await user.click(screen.getByRole('button', { name: 'Device settings' }));
    await user.type(screen.getByLabelText(/Device name \(optional\)/i), 'Should Fail');
    await user.click(screen.getByRole('button', { name: 'Save device' }));

    expect(await screen.findByText('Connector was not found under this Account')).toBeInTheDocument();
  });

  it('RH-24 suppresses HOST vs HOST (windows) duplicate hostname warnings and hides acknowledged multi-host card banners across remount', async () => {
    const user = userEvent.setup();
    const serverDismissals = new Map<string, any>();
    window.localStorage.clear();

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/principals/me/connectors') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            connectors: [
              {
                principalId: CONNECTOR_ID,
                handle: 'connector-workstation-01',
                displayName: 'Workstation Connector',
                status: 'active',
                lastSeenAt: null,
                purpose: null,
                connectorOrigin: 'registry',
                deviceName: null,
                shareOsHostname: true,
                effectiveDevice: 'WORKSTATION-01 (windows)',
                deviceSource: 'reported',
                reportedHostnames: ['WORKSTATION-01', 'WORKSTATION-01 (windows)'],
                multipleHostnamesDetected: true,
                service: { id: 'svc-1', slug: 'workstation-01', name: 'Workstation Connector', description: '', status: 'published' },
                credentials: [],
                agents: [],
              },
              {
                principalId: '33333333-3333-4333-8333-333333333333',
                handle: 'connector-shared',
                displayName: 'Shared Connector',
                status: 'active',
                lastSeenAt: null,
                purpose: null,
                connectorOrigin: 'registry',
                deviceName: null,
                shareOsHostname: true,
                effectiveDevice: 'mac-a.local',
                deviceSource: 'reported',
                reportedHostnames: ['mac-a.local', 'linux-b.local'],
                multipleHostnamesDetected: true,
                service: { id: 'svc-2', slug: 'shared', name: 'Shared Connector', description: '', status: 'published' },
                credentials: [],
                agents: [],
              },
            ],
            instructions: {
              boardEndpoint: 'https://board.example',
              bootstrapLine: 'line',
              mcpConfig: {},
              cliEnv: {},
              previewPath: '/preview',
              credentialPlaceholder: '<paste>',
            },
          }),
        };
      }
      if (url.includes('/connectors/device-inventory')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            items: [
              {
                connectorPrincipalId: '33333333-3333-4333-8333-333333333333',
                slug: 'shared',
                providerName: 'Shared Connector',
                serviceStatus: 'published',
                principalStatus: 'active',
                held: false,
                ownerAccountId: 'owner-1',
                ownerHandle: 'owner',
                organizationKey: 'default',
                bindingId: null,
                deviceId: null,
                bindingState: 'confirmed',
                bindingGeneration: 1,
                displayAlias: null,
                visibleDeviceLabel: 'mac-a.local',
                deviceFingerprintShort: null,
                workingLocation: null,
                advisoryDeviceName: null,
                reportedHostnames: ['mac-a.local', 'linux-b.local'],
                platform: 'linux-x64',
                clientVersion: '1.0.0-beta.286',
                installEpoch: 1,
                enabledCapabilities: [],
                adapterQualification: 'qualified',
                availability: 'online',
                reportingFreshness: 'fresh',
                launchReadiness: 'ready',
                launchBlockers: [],
                lastContactAt: null,
                lastReportAt: null,
                confirmedAt: null,
                conflictReason: null,
                staleReason: null,
                revokedReason: null,
                isUnboundLiveRegistration: false,
                isViewerOwner: true,
              },
            ],
          }),
        };
      }
      if (url.includes('/connectors/client/status')) {
        return { ok: true, status: 200, json: async () => ({ configured: false, platforms: [] }) };
      }
      if (url.endsWith('/connectors/health-notices/dismissals') && method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ success: true, dismissals: [...serverDismissals.values()] }) };
      }
      if (url.endsWith('/connectors/health-notices/dismissals') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const row = {
          connectorPrincipalId: body.connectorPrincipalId,
          category: body.category,
          mode: body.mode,
          signature: body.signature,
          connectorName: body.connectorName ?? '',
          headline: body.headline ?? '',
          updatedAt: '2026-12-16T17:00:00.000Z',
        };
        serverDismissals.set(`${row.connectorPrincipalId}::${row.category}`, row);
        return { ok: true, status: 200, json: async () => ({ success: true, dismissal: row }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, scopes: ['tasks:read'], delegableScopes: ['tasks:read'], principals: [], items: [], warrants: [], links: [] }) };
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);

    // Platform-suffixed same host does NOT render orange warning
    expect(await screen.findByText('Shared Connector')).toBeInTheDocument();
    expect(screen.queryByText(/WORKSTATION-01, WORKSTATION-01 \(windows\)/)).toBeNull();
    // Genuinely distinct hosts render card warning initially
    expect(screen.getByText(/Multiple OS hostnames reported \(mac-a\.local, linux-b\.local\)/)).toBeInTheDocument();

    // Acknowledge in ConnectorHealthNotice hides BOTH the top notice item AND the card's orange banner immediately and on reload
    await user.click(screen.getByRole('button', { name: /Fix & agent prompts/i }));
    await user.click(screen.getByRole('button', { name: /Acknowledge & close/i }));
    await waitFor(() => {
      expect(screen.queryByText(/Multiple OS hostnames reported \(mac-a\.local, linux-b\.local\)/)).toBeNull();
    });

    cleanup();
    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    expect(await screen.findByText('Shared Connector')).toBeInTheDocument();
    expect(screen.queryByText(/Multiple OS hostnames reported/)).toBeNull();
  });
});
