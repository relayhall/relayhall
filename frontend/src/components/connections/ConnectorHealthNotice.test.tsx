// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RECOVERY_INTENT_PATTERN, type ClientDistributionStatus, type Connection, type VerifiedDeviceBindingSummary } from '../../types/connections';
import {
  acknowledgeConnectorIssue,
  compareRelayHallVersions,
  deriveConnectorHealthIssues,
  ignoreConnectorIssueCategory,
  isConnectorIssueHidden,
  loadConnectorHealthDismissals,
} from './connectorHealth';
import { ConnectorHealthNotice } from './ConnectorHealthNotice';

const authenticatedFetch = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));

const mockMyPrincipal = vi.fn(() => ({
  me: { id: 'account-1', handle: 'owner' } as { id: string; handle: string } | null,
  scopes: ['services:read', 'services:write'],
  loading: false,
}));

vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mockMyPrincipal(),
}));

const CID_1 = 'ee530001-0000-4000-8000-000000000001';
const CID_2 = 'ee530002-0000-4000-8000-000000000002';

function makeInventoryItem(overrides: Partial<VerifiedDeviceBindingSummary> = {}): VerifiedDeviceBindingSummary {
  return {
    serviceId: 'svc-1',
    connectorPrincipalId: CID_1,
    slug: 'workstation-codex',
    providerName: 'PC turbo Codex',
    serviceStatus: 'published',
    principalStatus: 'active',
    held: false,
    ownerAccountId: 'account-1',
    ownerHandle: 'owner',
    organizationKey: 'default',
    bindingId: 'bind-1',
    deviceId: 'dev-1',
    bindingState: 'confirmed',
    bindingGeneration: 1,
    displayAlias: 'Turbo PC',
    visibleDeviceLabel: 'Turbo PC',
    deviceFingerprintShort: 'abcd1234ef56',
    workingLocation: null,
    advisoryDeviceName: null,
    reportedHostnames: [],
    platform: 'windows-x64',
    clientVersion: '1.0.0-beta.274',
    installEpoch: 1,
    enabledCapabilities: ['notify', 'implement', 'verify'],
    adapterQualification: 'qualified',
    availability: 'online',
    reportingFreshness: 'fresh',
    launchReadiness: 'ready',
    launchBlockers: [],
    lastContactAt: new Date().toISOString(),
    lastReportAt: new Date().toISOString(),
    confirmedAt: new Date().toISOString(),
    conflictReason: null,
    staleReason: null,
    revokedReason: null,
    isUnboundLiveRegistration: false,
    isViewerOwner: true,
    ...overrides,
  };
}

const CLIENT_STATUS: ClientDistributionStatus = {
  configured: true,
  trustMode: 'publisher',
  instanceKeyFingerprint: null,
  platforms: [
    {
      platform: 'windows-x64',
      version: '1.0.0-beta.274',
      archiveFilename: 'relayhall-connector-1.0.0-beta.274-windows-x64.zip',
      archiveSha256: 'a'.repeat(64),
      sourceDigest: 'b'.repeat(64),
      manifestSha256: 'c'.repeat(64),
      archiveSize: 1234,
      pyzFilename: 'relayhall-connector.pyz',
      pyzSha256: '1'.repeat(64),
      signerKind: 'publisher',
      verified: true,
      servable: true,
      verificationNote: 'ok',
    },
    {
      platform: 'linux-x64',
      version: '1.0.0-beta.274',
      archiveFilename: 'relayhall-connector-1.0.0-beta.274-linux-x64.zip',
      archiveSha256: 'd'.repeat(64),
      sourceDigest: 'e'.repeat(64),
      manifestSha256: 'f'.repeat(64),
      archiveSize: 1234,
      pyzFilename: 'relayhall-connector.pyz',
      pyzSha256: '2'.repeat(64),
      signerKind: 'publisher',
      verified: true,
      servable: true,
      verificationNote: 'ok',
    },
  ],
};

beforeEach(() => {
  window.localStorage.clear();
  mockMyPrincipal.mockReturnValue({
    me: { id: 'account-1', handle: 'owner' },
    scopes: ['services:read', 'services:write'],
    loading: false,
  });
  authenticatedFetch.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('connectorHealth derivation and version comparison', () => {
  it('compares pre-release beta numbers numerically rather than lexicographically', () => {
    expect(compareRelayHallVersions('1.0.0-beta.9', '1.0.0-beta.274')).toBeLessThan(0);
    expect(compareRelayHallVersions('1.0.0-beta.272', '1.0.0-beta.274')).toBeLessThan(0);
    expect(compareRelayHallVersions('1.0.0-beta.274', '1.0.0-beta.274')).toBe(0);
    expect(compareRelayHallVersions('1.0.0', '1.0.0-beta.274')).toBeGreaterThan(0);
  });

  it('derives version drift, binding_unknown, device_unknown, and manual_start_only with actionable fixes', () => {
    const outdated = makeInventoryItem({
      clientVersion: '1.0.0-beta.271',
      bindingState: 'unknown',
      availability: 'unknown',
      reportingFreshness: 'never_contacted',
      launchReadiness: 'not_ready',
      launchBlockers: ['binding_unknown', 'device_unknown'],
    });
    const manualHermes = makeInventoryItem({
      connectorPrincipalId: CID_2,
      slug: 'hermes-notifier',
      providerName: 'Hermes Notifier',
      platform: 'linux-x64',
      clientVersion: '1.0.0-beta.274',
      adapterQualification: 'manual_only',
      launchReadiness: 'manual_only',
      launchBlockers: ['manual_start_only'],
    });

    const issues = deriveConnectorHealthIssues({
      inventory: [outdated, manualHermes],
      clientStatus: CLIENT_STATUS,
      boardOrigin: 'https://relayhall.example.test',
    });

    const drift = issues.find((i) => i.category === 'version_drift');
    expect(drift).toBeDefined();
    expect(drift?.cliCommands).toContain('relayhall.cmd connector update --name workstation-codex --yes');
    expect(drift?.cliCommands).toContain('relayhall.cmd connector install --name workstation-codex --board https://relayhall.example.test --yes');
    expect(drift?.steps.some((s) => /neither a publisher key nor a pinned instance key/i.test(s))).toBe(true);
    expect(drift?.agentPrompt).toContain('relayhall.cmd connector update --name workstation-codex --yes');
    expect(drift?.agentPrompt).toContain('relayhall.cmd connector install --name workstation-codex --board https://relayhall.example.test --yes');
    expect(drift?.agentPrompt).toContain('https://relayhall.example.test');

    expect(issues.some((i) => i.category === 'binding_blocker' && i.blockerCodes.includes('binding_unknown'))).toBe(true);
    expect(issues.some((i) => i.category === 'connectivity' && i.blockerCodes.includes('device_unknown'))).toBe(true);

    const manual = issues.find((i) => i.category === 'manual_mode');
    expect(manual?.connectorPrincipalId).toBe(CID_2);
    expect(manual?.cliCommands).toContain('relayhall connector enable --name hermes-notifier');
  });

  it('persists acknowledge for exact version/signature and ignore across version bumps', () => {
    const issueV274 = deriveConnectorHealthIssues({
      inventory: [makeInventoryItem({ clientVersion: '1.0.0-beta.271' })],
      clientStatus: CLIENT_STATUS,
    })[0];

    acknowledgeConnectorIssue('account-1', issueV274);
    expect(isConnectorIssueHidden(issueV274, loadConnectorHealthDismissals('account-1'))).not.toBeNull();

    // When a newer bundle v1.0.0-beta.275 ships, an acknowledged drift notice re-surfaces cleanly.
    const newerClientStatus: ClientDistributionStatus = {
      ...CLIENT_STATUS,
      platforms: CLIENT_STATUS.platforms.map((p) => ({ ...p, version: '1.0.0-beta.275' })),
    };
    const issueV275 = deriveConnectorHealthIssues({
      inventory: [makeInventoryItem({ clientVersion: '1.0.0-beta.271' })],
      clientStatus: newerClientStatus,
    })[0];
    expect(isConnectorIssueHidden(issueV275, loadConnectorHealthDismissals('account-1'))).toBeNull();

    // Ignoring a category suppresses it even across later versions/state updates.
    ignoreConnectorIssueCategory('account-1', issueV274);
    expect(isConnectorIssueHidden(issueV275, loadConnectorHealthDismissals('account-1'))?.mode).toBe('ignored');
  });
});

describe('ConnectorHealthNotice component', () => {
  it('stays completely silent when no connectors have issues or requests fail softly', async () => {
    authenticatedFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    const { container } = render(<MemoryRouter><ConnectorHealthNotice variant="dashboard" /></MemoryRouter>);
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(3));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders dashboard notification, copies agent prompt, acknowledges, ignores, and restores notices', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const drifted = makeInventoryItem({
      clientVersion: '1.0.0-beta.271',
      launchReadiness: 'not_ready',
      launchBlockers: ['binding_unknown'],
    });
    const manualOnly = makeInventoryItem({
      connectorPrincipalId: CID_2,
      slug: 'notify-only-hermes',
      providerName: 'Notify Hermes',
      platform: 'linux-x64',
      clientVersion: '1.0.0-beta.274',
      adapterQualification: 'manual_only',
      launchReadiness: 'manual_only',
      launchBlockers: ['manual_start_only'],
    });

    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url.includes('/connectors/device-inventory')) {
        return { ok: true, json: async () => ({ success: true, items: [drifted, manualOnly] }) };
      }
      if (url.includes('/connectors/client/status')) {
        return { ok: true, json: async () => CLIENT_STATUS };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(<MemoryRouter><ConnectorHealthNotice variant="action-center" /></MemoryRouter>);

    const notice = await screen.findByTestId('connector-health-notice');
    expect(notice).toHaveTextContent('3 connector issues need attention across 2 connectors');

    // Expand detailed fix steps & copyable AI agent prompts
    fireEvent.click(screen.getByRole('button', { name: /Fix & agent prompts/i }));

    const driftCard = screen.getByTestId(`connector-health-item-${CID_1}:version_drift`);
    expect(driftCard).toHaveTextContent('PC turbo Codex is on v1.0.0-beta.271 (latest v1.0.0-beta.274)');
    expect(driftCard).toHaveTextContent('relayhall.cmd connector update --name workstation-codex --yes');

    // Copy AI agent prompt
    fireEvent.click(within(driftCard).getByRole('button', { name: /Copy agent prompt/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain('relayhall.cmd connector update --name workstation-codex --yes');

    // Acknowledge & close drift issue, Ignore manual_mode category
    fireEvent.click(within(driftCard).getByRole('button', { name: /Acknowledge & close/i }));
    expect(screen.queryByTestId(`connector-health-item-${CID_1}:version_drift`)).toBeNull();

    const manualCard = screen.getByTestId(`connector-health-item-${CID_2}:manual_mode`);
    fireEvent.click(within(manualCard).getByRole('button', { name: /Ignore category/i }));
    expect(screen.queryByTestId(`connector-health-item-${CID_2}:manual_mode`)).toBeNull();

    // Persistence survives unmount & remount
    cleanup();
    render(<MemoryRouter><ConnectorHealthNotice variant="action-center" /></MemoryRouter>);
    const reloaded = await screen.findByTestId('connector-health-notice');
    expect(reloaded).toHaveTextContent('1 connector issue needs attention across 1 connector');
    expect(reloaded).toHaveTextContent('2 hidden connector notices (acknowledged or ignored).');

    // Restore ignored manual_mode notice
    fireEvent.click(screen.getByRole('button', { name: /Show hidden \(2\)/i }));
    const restoreButtons = screen.getAllByRole('button', { name: /Restore/i });
    expect(restoreButtons).toHaveLength(2);
    fireEvent.click(restoreButtons[1]);
    await waitFor(() => {
      expect(screen.getByTestId('connector-health-notice')).toHaveTextContent('2 connector issues need attention');
    });
  });

  it('safely skips non-connector/undefined-principal items and avoids recovery-intent phrasing on no_active_credential', () => {
    const malformed = { key: 'verify:1111', kind: 'verify', detail: {} } as unknown as VerifiedDeviceBindingSummary;
    const missingPrincipalWithSlug = makeInventoryItem({
      connectorPrincipalId: undefined as unknown as string,
      slug: 'partial-mock',
      providerName: 'Partial Mock',
      launchBlockers: ['no_active_credential'],
    });
    const issues = deriveConnectorHealthIssues({
      inventory: [malformed, missingPrincipalWithSlug],
      clientStatus: CLIENT_STATUS,
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].connectorSlug).toBe('partial-mock');
    expect(issues[0].summary).toContain('no active credential');
    expect(RECOVERY_INTENT_PATTERN.test(issues[0].summary)).toBe(false);
  });

  it('persists acknowledge/ignore/restore via server API even after localStorage is cleared on reload', async () => {
    const serverDismissals = new Map<string, any>();
    const drifted = makeInventoryItem({
      clientVersion: '1.0.0-beta.271',
      launchReadiness: 'not_ready',
      launchBlockers: ['binding_unknown'],
    });
    const manualOnly = makeInventoryItem({
      connectorPrincipalId: CID_2,
      slug: 'notify-hermes',
      providerName: 'Notify Hermes',
      platform: 'linux-x64',
      clientVersion: '1.0.0-beta.274',
      adapterQualification: 'manual_only',
      launchReadiness: 'manual_only',
      launchBlockers: ['manual_start_only'],
    });

    authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (target.includes('/connectors/device-inventory')) {
        return { ok: true, json: async () => ({ success: true, items: [drifted, manualOnly] }) };
      }
      if (target.includes('/connectors/client/status')) {
        return { ok: true, json: async () => CLIENT_STATUS };
      }
      if (target.endsWith('/connectors/health-notices/dismissals') && method === 'GET') {
        return { ok: true, json: async () => ({ success: true, dismissals: [...serverDismissals.values()] }) };
      }
      if (target.endsWith('/connectors/health-notices/dismissals') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const row = {
          connectorPrincipalId: body.connectorPrincipalId,
          category: body.category,
          mode: body.mode,
          signature: body.signature,
          connectorName: body.connectorName ?? '',
          headline: body.headline ?? '',
          updatedAt: '2026-12-15T12:00:00.000Z',
        };
        serverDismissals.set(`${row.connectorPrincipalId}::${row.category}`, row);
        return { ok: true, json: async () => ({ success: true, dismissal: row }) };
      }
      if (target.includes('/connectors/health-notices/dismissals/') && method === 'DELETE') {
        const parts = target.split('/');
        const cat = parts.pop();
        const cid = parts.pop();
        serverDismissals.delete(`${cid}::${cat}`);
        return { ok: true, json: async () => ({ success: true, deleted: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(<MemoryRouter><ConnectorHealthNotice variant="action-center" /></MemoryRouter>);
    await screen.findByTestId('connector-health-notice');
    fireEvent.click(screen.getByRole('button', { name: /Fix & agent prompts/i }));

    fireEvent.click(within(screen.getByTestId(`connector-health-item-${CID_1}:version_drift`)).getByRole('button', { name: /Acknowledge & close/i }));
    await waitFor(() => expect(serverDismissals.size).toBe(1));

    fireEvent.click(within(screen.getByTestId(`connector-health-item-${CID_2}:manual_mode`)).getByRole('button', { name: /Ignore category/i }));
    await waitFor(() => expect(serverDismissals.size).toBe(2));

    // Simulate full browser reload / different device with empty localStorage
    cleanup();
    window.localStorage.clear();
    render(<MemoryRouter><ConnectorHealthNotice variant="action-center" /></MemoryRouter>);
    const reloaded = await screen.findByTestId('connector-health-notice');
    expect(reloaded).toHaveTextContent('1 connector issue needs attention across 1 connector');
    expect(reloaded).toHaveTextContent('2 hidden connector notices (acknowledged or ignored).');

    fireEvent.click(screen.getByRole('button', { name: /Show hidden \(2\)/i }));
    fireEvent.click(screen.getAllByRole('button', { name: /Restore/i })[0]);
    await waitFor(() => expect(serverDismissals.size).toBe(1));
  });

  it('suppresses false manual_start_only, device_unknown, binding_unknown, and connector_draft notices for API-only / metrics:read connectors', () => {
    const prometheusItem = makeInventoryItem({
      connectorPrincipalId: CID_1,
      slug: 'prometheus-prod',
      providerName: 'Prometheus',
      serviceStatus: 'draft',
      bindingId: null,
      deviceId: null,
      bindingState: 'unknown',
      availability: 'unknown',
      reportingFreshness: 'never_contacted',
      adapterQualification: 'manual_only',
      launchReadiness: 'not_ready',
      launchBlockers: ['connector_draft', 'binding_unknown', 'device_unknown', 'manual_start_only'],
      clientVersion: null,
      platform: null,
      isUnboundLiveRegistration: true,
      isApiOnly: true,
    });
    const prometheusConnMock = makeInventoryItem({
      connectorPrincipalId: CID_2,
      slug: 'prometheus-by-scope',
      providerName: 'Prometheus Scope',
      serviceStatus: 'draft',
      bindingId: null,
      deviceId: null,
      bindingState: 'unknown',
      availability: 'unknown',
      adapterQualification: 'manual_only',
      launchReadiness: 'not_ready',
      launchBlockers: ['connector_draft', 'binding_unknown', 'device_unknown', 'manual_start_only'],
      clientVersion: null,
      platform: null,
    });
    const conn2 = {
      principalId: CID_2,
      handle: 'connector-prometheus-by-scope',
      displayName: 'Prometheus Scope',
      status: 'active',
      lastSeenAt: null,
      purpose: null,
      telemetryTier: 'none',
      service: { id: 'svc-2', slug: 'prometheus-by-scope', name: 'Prometheus Scope', description: '', status: 'draft', runtimeMode: 'direct', createdAt: null },
      credentials: [{
        id: 'cred-2', keyId: 'k2', label: 'scrape', scopes: ['metrics:read'], narrowedScopes: [],
        effectiveScopes: ['metrics:read'], scopeSource: 'credential', transport: 'api', createdAt: '', expiresAt: null,
        revokedAt: null, lastUsedAt: null, graceUntil: null, revealCount: 0, revealable: false, state: 'live',
      }],
      agents: [],
    } as unknown as Connection;

    expect(deriveConnectorHealthIssues({
      inventory: [prometheusItem, prometheusConnMock],
      connections: [conn2],
      clientStatus: CLIENT_STATUS,
    })).toEqual([]);
  });

  it('renders connections variant collapsed by default and expands on demand while preserving acknowledge persistence', async () => {
    const serverDismissals = new Map<string, any>();
    const drifted = makeInventoryItem({
      clientVersion: '1.0.0-beta.271',
      launchReadiness: 'not_ready',
      launchBlockers: ['binding_unknown'],
    });
    const manualOnly = makeInventoryItem({
      connectorPrincipalId: CID_2,
      slug: 'notify-hermes',
      providerName: 'Notify Hermes',
      platform: 'linux-x64',
      clientVersion: '1.0.0-beta.274',
      adapterQualification: 'manual_only',
      launchReadiness: 'manual_only',
      launchBlockers: ['manual_start_only'],
    });

    authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (target.includes('/connectors/device-inventory')) {
        return { ok: true, json: async () => ({ success: true, items: [drifted, manualOnly] }) };
      }
      if (target.includes('/connectors/client/status')) {
        return { ok: true, json: async () => CLIENT_STATUS };
      }
      if (target.endsWith('/connectors/health-notices/dismissals') && method === 'GET') {
        return { ok: true, json: async () => ({ success: true, dismissals: [...serverDismissals.values()] }) };
      }
      if (target.endsWith('/connectors/health-notices/dismissals') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const row = {
          connectorPrincipalId: body.connectorPrincipalId,
          category: body.category,
          mode: body.mode,
          signature: body.signature,
          connectorName: body.connectorName ?? '',
          headline: body.headline ?? '',
          updatedAt: '2026-12-15T18:55:00.000Z',
        };
        serverDismissals.set(`${row.connectorPrincipalId}::${row.category}`, row);
        return { ok: true, json: async () => ({ success: true, dismissal: row }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(<MemoryRouter><ConnectorHealthNotice variant="connections" /></MemoryRouter>);

    const notice = await screen.findByTestId('connector-health-notice');
    expect(notice).toHaveTextContent('3 connector issues need attention across 2 connectors');
    // Variant 'connections' hides the redundant link to itself and starts collapsed.
    expect(within(notice).queryByRole('link', { name: 'Connections' })).toBeNull();
    const expandButton = within(notice).getByRole('button', { name: /Fix & agent prompts/i });
    expect(expandButton).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /Hide fixes/i })).toBeNull();
    expect(screen.queryByTestId(`connector-health-item-${CID_1}:version_drift`)).toBeNull();

    // Expand on demand and verify detailed card + persistent Acknowledge & close.
    fireEvent.click(expandButton);
    const collapseButton = within(notice).getByRole('button', { name: /Hide fixes/i });
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true');

    const driftCard = screen.getByTestId(`connector-health-item-${CID_1}:version_drift`);
    fireEvent.click(within(driftCard).getByRole('button', { name: /Acknowledge & close/i }));
    await waitFor(() => expect(serverDismissals.size).toBe(1));
    expect(screen.queryByTestId(`connector-health-item-${CID_1}:version_drift`)).toBeNull();

    // Collapse back down.
    fireEvent.click(collapseButton);
    expect(within(notice).getByRole('button', { name: /Fix & agent prompts/i })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`connector-health-item-${CID_2}:manual_mode`)).toBeNull();
  });

  it('RH-21 suppresses false binding_unknown/device_unknown on manual_only (wakeRing not_supported / VS Code) harnesses and renders info-only note without issues-need-attention alert', async () => {
    const vscodeItem = makeInventoryItem({
      connectorPrincipalId: CID_1,
      slug: 'vscode-copilot',
      providerName: 'VS Code',
      bindingId: null,
      deviceId: null,
      bindingState: 'unknown',
      availability: 'unknown',
      reportingFreshness: 'fresh',
      adapterQualification: 'manual_only',
      wakeRingState: 'not_supported',
      launchReadiness: 'manual_only',
      launchBlockers: ['binding_unknown', 'device_unknown', 'manual_start_only'],
      isUnboundLiveRegistration: true,
      clientVersion: '1.0.0-beta.274',
    });

    const issues = deriveConnectorHealthIssues({
      inventory: [vscodeItem],
      clientStatus: CLIENT_STATUS,
    });
    expect(issues.map((i) => i.category)).toEqual(['manual_mode']);
    expect(issues[0].severity).toBe('info');

    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url.includes('/connectors/device-inventory')) {
        return { ok: true, json: async () => ({ success: true, items: [vscodeItem] }) };
      }
      if (url.includes('/connectors/client/status')) {
        return { ok: true, json: async () => CLIENT_STATUS };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(<MemoryRouter><ConnectorHealthNotice variant="connections" /></MemoryRouter>);
    const notice = await screen.findByTestId('connector-health-notice');
    expect(notice).toHaveClass('connector-health-notice--info');
    expect(notice).not.toHaveClass('connector-health-notice--error');
    expect(notice).toHaveTextContent('1 manual or notify-only connector note across 1 connector');
    expect(notice).not.toHaveTextContent(/issues? needs? attention/i);
  });

  it('RH-24 suppresses false multiple_hostnames for platform suffix variations (HOST vs HOST (windows)) and single confirmed device fingerprints', () => {
    const suffixedItem = makeInventoryItem({
      connectorPrincipalId: CID_1,
      slug: 'workstation-codex',
      providerName: 'Workstation Codex',
      reportedHostnames: ['WORKSTATION-01', 'WORKSTATION-01 (windows)'],
    });
    const suffixedConn = {
      principalId: CID_1,
      handle: 'connector-workstation-codex',
      displayName: 'Workstation Codex',
      status: 'active',
      lastSeenAt: null,
      purpose: null,
      reportedHostnames: ['WORKSTATION-01', 'WORKSTATION-01 (windows)'],
      multipleHostnamesDetected: true,
      service: { id: 'svc-1', slug: 'workstation-codex', name: 'Workstation Codex', description: '', status: 'published', runtimeMode: 'direct', createdAt: null },
      credentials: [],
      agents: [],
    } as unknown as Connection;

    const confirmedFpItem = makeInventoryItem({
      connectorPrincipalId: CID_2,
      slug: 'confirmed-fp',
      providerName: 'Confirmed FP',
      bindingState: 'confirmed',
      deviceFingerprintShort: 'abcdef123456',
      reportedHostnames: ['old-alias', 'new-alias'],
      clientVersion: '1.0.0-beta.274',
    });
    const confirmedFpConn = {
      principalId: CID_2,
      handle: 'connector-confirmed-fp',
      displayName: 'Confirmed FP',
      status: 'active',
      lastSeenAt: null,
      purpose: null,
      reportedHostnames: ['old-alias', 'new-alias'],
      multipleHostnamesDetected: true,
      verifiedDevice: confirmedFpItem,
      service: { id: 'svc-2', slug: 'confirmed-fp', name: 'Confirmed FP', description: '', status: 'published', runtimeMode: 'direct', createdAt: null },
      credentials: [],
      agents: [],
    } as unknown as Connection;

    expect(
      deriveConnectorHealthIssues({
        inventory: [suffixedItem, confirmedFpItem],
        connections: [suffixedConn, confirmedFpConn],
        clientStatus: CLIENT_STATUS,
      }),
    ).toEqual([]);
  });

  it('preserves server-persisted Acknowledge & close dismissals across async principalId resolution and uppercase UUIDs', async () => {
    mockMyPrincipal.mockReturnValue({ me: null, scopes: [], loading: true });

    const issueItem = makeInventoryItem({
      connectorPrincipalId: CID_1.toUpperCase(),
      slug: 'claude-reload',
      providerName: 'Claude Reload',
      bindingState: 'pending_confirmation',
      launchReadiness: 'not_ready',
      launchBlockers: ['pending_confirmation'],
    });

    const savedRecord = {
      connectorPrincipalId: CID_1.toLowerCase(),
      category: 'pending_confirmation' as const,
      mode: 'acknowledged' as const,
      signature: JSON.stringify({
        category: 'pending_confirmation',
        bindingState: 'pending_confirmation',
        launchBlockers: ['pending_confirmation'],
        launchReadiness: 'not_ready',
        multipleHostnamesDetected: false,
        reportedHostnames: ['DEVBOX'],
        clientVersion: '1.0.0-beta.270',
      }),
      updatedAt: '2026-12-16T22:00:00.000Z',
    };

    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url.includes('/connectors/device-inventory')) {
        return { ok: true, json: async () => ({ success: true, items: [issueItem] }) };
      }
      if (url.includes('/connectors/client/status')) {
        return { ok: true, json: async () => CLIENT_STATUS };
      }
      if (url.includes('/connectors/health-notices/dismissals')) {
        return { ok: true, json: async () => ({ success: true, dismissals: [savedRecord] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const view = render(<MemoryRouter><ConnectorHealthNotice variant="connections" /></MemoryRouter>);
    await waitFor(() => {
      expect(authenticatedFetch).toHaveBeenCalledWith(expect.stringContaining('/connectors/health-notices/dismissals'));
    });

    // Principal finishes resolving asynchronously (null -> human-1); server dismissal must NOT be clobbered!
    mockMyPrincipal.mockReturnValue({ me: { id: 'human-1', handle: 'ada' }, scopes: ['services:read', 'services:write'], loading: false });
    view.rerender(<MemoryRouter><ConnectorHealthNotice variant="connections" /></MemoryRouter>);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Acknowledge & close/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/needs attention/i)).not.toBeInTheDocument();
    });
  });

  it('suppresses false manual_start_only, device_unknown, binding_unknown, and connector_draft warnings for API-only / metrics:read connectors', () => {
    const apiOnlyItem = makeInventoryItem({
      connectorPrincipalId: CID_1,
      slug: 'metrics-scraper',
      providerName: 'Metrics Scraper',
      bindingId: null,
      deviceId: null,
      bindingState: 'unknown',
      availability: 'unknown',
      reportingFreshness: 'never_contacted',
      launchReadiness: 'manual_only',
      launchBlockers: ['binding_unknown', 'device_unknown', 'manual_start_only'],
      enabledCapabilities: ['metrics:read'],
      isApiOnly: true,
    });
    const apiOnlyConn = {
      principalId: CID_1,
      handle: 'connector-metrics-scraper',
      displayName: 'Metrics Scraper',
      status: 'active',
      lastSeenAt: null,
      purpose: null,
      service: { id: 'svc-m', slug: 'metrics-scraper', name: 'Metrics Scraper', description: '', status: 'draft', runtimeMode: 'direct', createdAt: null },
      credentials: [{ id: 'cred-1', keyId: 'k1', label: 'scrape', scopes: ['metrics:read'], transport: 'api' }],
      agents: [],
    } as unknown as Connection;

    const issues = deriveConnectorHealthIssues({
      inventory: [apiOnlyItem],
      connections: [apiOnlyConn],
      clientStatus: CLIENT_STATUS,
    });
    expect(issues).toEqual([]);
  });
});
