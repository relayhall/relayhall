// @vitest-environment jsdom
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axe from 'axe-core';
import { authenticatedFetch } from '../../utils/auth';
import { DeviceBindingPanel } from './DeviceBindingPanel';
import { ConnectorDeviceInventoryPanel } from '../services/ConnectorDeviceInventoryPanel';
import { ConnectorTreePicker } from '../tasks/ConnectorTreePicker';
import { SessionsPage } from '../../pages/SessionsPage';
import type { VerifiedDeviceBindingSummary } from '../../types/connections';
import type { ConnectorSummary } from '../../hooks/useConnectorOptions';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const mockFetch = vi.mocked(authenticatedFetch);

const OWNER_A = '11111111-1111-4111-8111-111111111111';
const CONN_DESKTOP_ALPHA = 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_LAPTOP_OFFLINE = 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_DRAFT_BETA = 'aaaa0003-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const DESKTOP_CONFIRMED: VerifiedDeviceBindingSummary = {
  serviceId: 'bbbb0001-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  connectorPrincipalId: CONN_DESKTOP_ALPHA,
  slug: 'codex-desktop-alpha',
  providerName: 'Codex',
  serviceStatus: 'published',
  principalStatus: 'active',
  held: false,
  ownerAccountId: OWNER_A,
  ownerHandle: 'fixture-owner',
  organizationKey: 'org-alpha',
  bindingId: 'bind-1',
  deviceId: 'dev-1',
  bindingState: 'confirmed',
  bindingGeneration: 1,
  displayAlias: 'Desktop Alpha',
  visibleDeviceLabel: 'Desktop Alpha',
  deviceFingerprintShort: 'abcdef123456',
  workingLocation: 'C:\\workspace\\relayhall',
  advisoryDeviceName: null,
  reportedHostnames: [],
  platform: 'win32',
  clientVersion: '1.10.0',
  installEpoch: 1,
  enabledCapabilities: ['notify', 'implement', 'metrics'],
  adapterQualification: 'qualified',
  availability: 'online',
  reportingFreshness: 'fresh',
  launchReadiness: 'ready',
  launchBlockers: [],
  lastContactAt: '2026-12-13T08:00:00.000Z',
  lastReportAt: '2026-12-13T08:00:00.000Z',
  confirmedAt: '2026-12-13T07:50:00.000Z',
  conflictReason: null,
  staleReason: null,
  revokedReason: null,
  isUnboundLiveRegistration: false,
  isViewerOwner: true,
};

const DRAFT_FRESH_NOT_READY: VerifiedDeviceBindingSummary = {
  ...DESKTOP_CONFIRMED,
  serviceId: 'bbbb0003-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  connectorPrincipalId: CONN_DRAFT_BETA,
  slug: 'antigravity-draft',
  providerName: 'Antigravity Draft',
  serviceStatus: 'draft',
  organizationKey: 'org-beta',
  bindingId: 'bind-3',
  deviceId: 'dev-3',
  displayAlias: null,
  visibleDeviceLabel: 'Confirmed device (alias private)',
  ownerHandle: null,
  workingLocation: null,
  deviceFingerprintShort: null,
  isViewerOwner: false,
  enabledCapabilities: ['metrics'],
  reportingFreshness: 'fresh',
  launchReadiness: 'not_ready',
  launchBlockers: ['connector_draft'],
};

const UNBOUND_LIVE: VerifiedDeviceBindingSummary = {
  ...DESKTOP_CONFIRMED,
  serviceId: 'bbbb0002-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  connectorPrincipalId: CONN_LAPTOP_OFFLINE,
  slug: 'codex-laptop-beta',
  providerName: 'Codex',
  bindingId: null,
  deviceId: null,
  bindingState: 'unknown',
  displayAlias: null,
  visibleDeviceLabel: null,
  availability: 'offline',
  reportingFreshness: 'stale',
  launchReadiness: 'not_ready',
  launchBlockers: ['binding_unknown', 'device_offline'],
  isUnboundLiveRegistration: true,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('Task e40a192e — Device visibility across Setup, Registry, Assignment, and Sessions', () => {
  test('Setup (DeviceBindingPanel) shows availability/freshness separately from launch readiness and renders fail-closed test-event receipt', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: false,
        delivered: false,
        receipt: {
          id: 'rcpt-1',
          outcome: 'offline',
          reasonCode: 'DEVICE_OFFLINE_NO_FAILOVER',
          channel: 'test_channel',
          targetDeviceId: 'dev-1',
          failoverAttempted: false,
          createdAt: '2026-12-13T08:05:00.000Z',
        },
      }), { status: 409, headers: { 'content-type': 'application/json' } }),
    );
    const onNotice = vi.fn();
    const { container } = render(
      <DeviceBindingPanel
        connectorPrincipalId={CONN_DESKTOP_ALPHA}
        serviceStatus="published"
        verifiedDevice={DESKTOP_CONFIRMED}
        onChanged={vi.fn()}
        onNotice={onNotice}
      />,
    );

    expect(screen.getByText(/Confirmed device · Desktop Alpha/)).toBeInTheDocument();
    expect(screen.getByText(/Online · Reporting fresh/)).toBeInTheDocument();
    expect(screen.getByText(/Ready to launch/)).toBeInTheDocument();
    expect(screen.getByText(/C:\\workspace\\relayhall/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Send test event' }));
    await waitFor(() => {
      expect(screen.getByTestId(`conn-test-receipt-${CONN_DESKTOP_ALPHA}`)).toHaveTextContent('offline');
      expect(screen.getByTestId(`conn-test-receipt-${CONN_DESKTOP_ALPHA}`)).toHaveTextContent('DEVICE_OFFLINE_NO_FAILOVER');
      expect(screen.getByTestId(`conn-test-receipt-${CONN_DESKTOP_ALPHA}`)).toHaveTextContent('Failover attempted: no');
    });

    const a11y = await axe.run(container);
    expect(a11y.violations).toEqual([]);
  });

  test('Registry (ConnectorDeviceInventoryPanel) shows published + draft across orgs, unbound warning, and hides non-owner private aliases', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        items: [DESKTOP_CONFIRMED, DRAFT_FRESH_NOT_READY, UNBOUND_LIVE],
        unboundRegistrations: [UNBOUND_LIVE],
        summary: {
          total: 3,
          published: 2,
          draft: 1,
          confirmed: 2,
          unbound: 1,
          readyToLaunch: 1,
          reportingFresh: 2,
          offline: 1,
          conflicting: 0,
          stale: 0,
          lostOrRevoked: 0,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    const { container } = render(<ConnectorDeviceInventoryPanel />);
    await waitFor(() => {
      expect(screen.getByTestId('services-connector-device-inventory')).toBeInTheDocument();
    });
    expect(screen.getByTestId('registry-unbound-warning')).toHaveTextContent('1 live registration has no confirmed device binding');
    expect(screen.getByTestId('registry-device-summary')).toHaveTextContent('Published: 2 · Draft: 1 · Confirmed devices: 2 · Reporting fresh: 2 · Ready to launch: 1');
    expect(screen.getByTestId(`registry-device-row-${CONN_DRAFT_BETA}`)).toHaveTextContent('Confirmed device (alias private)');
    expect(screen.getByTestId(`registry-device-row-${CONN_DRAFT_BETA}`)).toHaveTextContent('Reporting: fresh · Launch readiness: not_ready (connector_draft)');

    // Organization filter narrows cleanly to org-beta.
    fireEvent.change(screen.getByLabelText('Organization filter'), { target: { value: 'org-beta' } });
    expect(screen.queryByTestId(`registry-device-row-${CONN_DESKTOP_ALPHA}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`registry-device-row-${CONN_DRAFT_BETA}`)).toBeInTheDocument();

    const a11y = await axe.run(container);
    expect(a11y.violations).toEqual([]);
  });

  test('Assignment (ConnectorTreePicker) shows verified device label, availability, and launch readiness without hiding offline blockers', async () => {
    const connectors: ConnectorSummary[] = [
      {
        id: 'svc-1',
        slug: 'codex-desktop-alpha',
        name: 'Codex',
        principalId: CONN_DESKTOP_ALPHA,
        ownerPrincipalId: OWNER_A,
        selectability: 'personal',
        organizationKey: 'org-alpha',
        currentDescriptorVersion: 1,
        deviceBinding: {
          bindingState: 'confirmed',
          visibleDeviceLabel: 'Desktop Alpha',
          availability: 'online',
          reportingFreshness: 'fresh',
          launchReadiness: 'ready',
        },
      },
      {
        id: 'svc-2',
        slug: 'codex-laptop-beta',
        name: 'Codex',
        principalId: CONN_LAPTOP_OFFLINE,
        ownerPrincipalId: OWNER_A,
        selectability: 'personal',
        organizationKey: 'org-alpha',
        currentDescriptorVersion: 1,
        deviceBinding: {
          bindingState: 'confirmed',
          visibleDeviceLabel: 'Laptop Beta',
          availability: 'offline',
          reportingFreshness: 'stale',
          launchReadiness: 'not_ready',
        },
      },
    ];

    render(
      <ConnectorTreePicker
        value=""
        onChange={vi.fn()}
        connectors={connectors}
        principals={[{ id: OWNER_A, kind: 'human', handle: 'fixture-owner', displayName: 'Fixture Owner', parentPrincipalId: null }]}
        viewerPrincipal={{ id: OWNER_A, kind: 'human', handle: 'fixture-owner', displayName: 'Fixture Owner', parentPrincipalId: null }}
        aria-label="Execution connector"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Execution connector/ }));
    await waitFor(() => {
      expect(screen.getByText(/Device: Desktop Alpha/)).toBeInTheDocument();
      expect(screen.getByText(/Online · Ready/)).toBeInTheDocument();
      expect(screen.getByText(/Device: Laptop Beta/)).toBeInTheDocument();
      expect(screen.getByText(/Offline · Not ready/)).toBeInTheDocument();
    });
  });

  test('SessionsPage separates reporting freshness from launch readiness on source cards and detail descriptions', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/telemetry/presence')) {
        return new Response(JSON.stringify({
          success: true,
          sources: [
            {
              connectorId: CONN_DRAFT_BETA,
              connectorHandle: 'antigravity-draft',
              connectorDisplayName: 'Antigravity Draft',
              device: 'Lab Desktop',
              activeSessionCount: 1,
              accountId: OWNER_A,
              sourceProduct: 'antigravity',
              adapter: 'antigravity-transcript',
              adapterVersion: '1.0.0',
              mechanism: 'push',
              supportLevel: 'tested',
              lastVerified: '2026-12-13',
              policyTier: 0,
              schemaVersion: '1.2',
              lastSeenAt: '2026-12-13T08:00:00.000Z',
              firstSeenAt: '2026-12-13T07:00:00.000Z',
              lastPhase: 'running',
              eventCount: 10,
              sessionCount: 1,
              errorCount: 0,
              state: 'active',
              basis: 'envelope',
              connectorFrame: null,
              adapterHealth: [],
            },
          ],
          canWiden: false,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/telemetry/sessions')) {
        return new Response(JSON.stringify({
          success: true,
          sessions: [],
          total: 0,
          hiddenCount: 0,
          shortCount: 0,
          whose: 'mine',
          canWiden: false,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/connectors/device-inventory')) {
        return new Response(JSON.stringify({
          success: true,
          items: [DRAFT_FRESH_NOT_READY],
          unboundRegistrations: [],
          summary: { total: 1, published: 0, draft: 1, confirmed: 1, unbound: 0, readyToLaunch: 0, reportingFresh: 1, offline: 0, conflicting: 0, stale: 0, lostOrRevoked: 0 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
          <SessionsPage />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const readinessEl = screen.getByTestId(`session-device-readiness-${CONN_DRAFT_BETA}`);
      expect(readinessEl).toHaveTextContent('confirmed · not_ready');
      expect(readinessEl).toHaveClass('telemetry-source-readiness');
      expect(readinessEl).not.toHaveClass('telemetry-source-device');
    });

    const telemetryCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../styles/telemetry-projection.css'), 'utf-8');
    expect(telemetryCss).toMatch(/\.telemetry-source-meta\s*\{[^}]*flex-wrap:\s*wrap/s);
    expect(telemetryCss).toMatch(/\.telemetry-source-readiness\s*\{[^}]*overflow-wrap:\s*anywhere/s);

    fireEvent.click(screen.getByRole('button', { name: /Antigravity Draft/ }));
    await waitFor(() => {
      expect(screen.getByText('Device binding')).toBeInTheDocument();
      expect(screen.getByText('Reporting freshness')).toBeInTheDocument();
      expect(screen.getByText('Launch readiness')).toBeInTheDocument();
      expect(screen.getByText(/fresh · Availability: online/)).toBeInTheDocument();
      expect(screen.getByText(/not_ready \(connector_draft\)/)).toBeInTheDocument();
    });
  });

  test('DeviceBindingPanel renders quiet API-only notice, clears rotateKeyInput on rotation, and disables retired controls', async () => {
    const apiOnlySummary: VerifiedDeviceBindingSummary = {
      ...UNBOUND_LIVE,
      connectorPrincipalId: 'aaaa0009-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      slug: 'prometheus',
      providerName: 'Prometheus',
      serviceStatus: 'draft',
      availability: 'unknown',
      reportingFreshness: 'never_contacted',
      launchReadiness: 'ready',
      launchBlockers: [],
      isUnboundLiveRegistration: false,
      isApiOnly: true,
    };
    const { rerender } = render(
      <DeviceBindingPanel
        connectorPrincipalId={apiOnlySummary.connectorPrincipalId}
        serviceStatus="draft"
        verifiedDevice={apiOnlySummary}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByTestId(`conn-api-only-note-${apiOnlySummary.connectorPrincipalId}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`conn-unbound-alert-${apiOnlySummary.connectorPrincipalId}`)).toBeNull();

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, binding: { bindingGeneration: 2 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const onChanged = vi.fn();
    rerender(
      <DeviceBindingPanel
        connectorPrincipalId={CONN_DESKTOP_ALPHA}
        serviceStatus="published"
        verifiedDevice={DESKTOP_CONFIRMED}
        onChanged={onChanged}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Manage device binding' }));
    const rotInput = screen.getByLabelText('Rotate device key (64-hex SHA-256)') as HTMLInputElement;
    fireEvent.change(rotInput, { target: { value: 'c'.repeat(64) } });
    fireEvent.click(screen.getByRole('button', { name: 'Rotate key' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(rotInput.value).toBe('');

    rerender(
      <DeviceBindingPanel
        connectorPrincipalId={CONN_DESKTOP_ALPHA}
        serviceStatus="retired"
        verifiedDevice={{ ...DESKTOP_CONFIRMED, serviceStatus: 'retired', bindingState: 'retired' }}
        onChanged={onChanged}
      />,
    );
    expect(screen.getByRole('button', { name: /device controls|Manage device binding/i })).toBeDisabled();
  });
});
