// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectAgentWizard } from './ConnectAgentWizard';
import {
  CREDENTIAL_TOKEN_PATTERN,
  NO_WARNING_DOES_NOT_MEAN_SAFE,
  ONE_TIME_TOKEN_CLOSE_WARNING,
  UNPAIRED_CLOSE_REMINDER,
} from '../../types/connections';
import type { ClientDistributionStatus } from '../../types/connections';
import { manualSetupHeader, pairingFallbackNote, pairingUnavailableReason } from '../../types/connectionSteps';

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const HARNESS_SCOPES = [
  'tasks:read', 'tasks:write', 'reports:read', 'reports:write',
  'projects:read', 'phases:read', 'skills:read', 'skills:use',
  'telemetry:write', 'services:read', 'principals:read',
  'knowledge-contents:read', 'personalities:read', 'blueprints:use',
  'projects:write', 'phases:write',
];

const TEST_FP = 'abcd1234'.repeat(8);
const TEST_SHA = '1234abcd'.repeat(8);
const TEST_SRC_DIGEST = '5678efab'.repeat(8);
const ARCHIVE_FILENAME = 'relayhall-connector-1.9.0-windows-x64.zip';

const ok = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });

const CLIENT_STATUS_WINDOWS_READY = {
  configured: true,
  trustMode: 'publisher',
  instanceKeyFingerprint: TEST_FP,
  platforms: [
    {
      platform: 'windows-x64',
      version: '1.9.0',
      sourceDigest: TEST_SRC_DIGEST,
      archiveFilename: ARCHIVE_FILENAME,
      archiveSha256: TEST_SHA,
      archiveSize: 102400,
      manifestSha256: TEST_SHA,
      pyzFilename: 'relayhall-connector.pyz',
      pyzSha256: TEST_SHA,
      signerKind: 'publisher',
      verified: true,
      servable: true,
      verificationNote: 'publisher signature verified',
    },
  ],
};

beforeEach(() => {
  fetchMock.mockReset();
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
});

afterEach(cleanup);

describe('LC-L4 Path A pairing flow & §3.1/§3.3/§3.4/E1317 contracts', () => {
  it('registers WITHOUT issueCredential, reserves pairing code, renders prompt + closed details + E1317 guide, and polls device confirmation -> connected', async () => {
    let pairingState: 'pending' | 'awaiting_approval' | 'used' = 'pending';
    const postedBodies: Array<{ url: string; body: any }> = [];
    const onClose = vi.fn();

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'admin' }, scopes: ['root'], delegableScopes: HARNESS_SCOPES });
      }
      if (target.endsWith('/connectors/client/status')) {
        return ok(CLIENT_STATUS_WINDOWS_READY);
      }
      // Card 008d6ef1 (K3): the agent-first path needs device confirmation on.
      if (target.endsWith('/connectors/pairing/policy')) {
        return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
      }
      if (target.endsWith('/services') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        postedBodies.push({ url: target, body });
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            service: { id: 'svc-1' },
            connectorPrincipalId: 'conn-principal-1',
          }),
        };
      }
      if (target.endsWith('/connectors/conn-principal-1/pairing') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        postedBodies.push({ url: target, body });
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            reservation: {
              id: 'res-1',
              connectorPrincipalId: 'conn-principal-1',
              pairingCode: 'RH-AB12-CD34-EF56',
              scopes: body.scopes,
              transport: body.transport,
              ttlMinutes: 10,
              expiresAt: '2099-01-01T00:10:00Z',
              confirmNewDevice: true,
            },
          }),
        };
      }
      if ((target.endsWith('/connectors/conn-principal-1/pairing') || target.endsWith('/connectors/conn-principal-1/pairing/res-1')) && (!init?.method || init.method === 'GET')) {
        return ok({
          success: true,
          policy: { confirmNewDevice: true, codeTtlMinutes: 10, updatedAt: null },
          reservations: [
            {
              id: 'res-1',
              connectorPrincipalId: 'conn-principal-1',
              state: pairingState,
              scopes: HARNESS_SCOPES,
              transport: 'any',
              createdAt: '2099-01-01T00:00:00Z',
              expiresAt: '2099-01-01T00:10:00Z',
              claimedAt: pairingState === 'pending' ? null : '2099-01-01T00:01:00Z',
              deviceName: pairingState === 'pending' ? null : 'DESKTOP-ADA',
              deviceOs: 'win32',
              clientVersion: '1.9.0',
              phrase: pairingState === 'awaiting_approval' ? 'amber falcon river' : null,
              approvedAt: pairingState === 'used' ? '2099-01-01T00:01:30Z' : null,
              usedAt: pairingState === 'used' ? '2099-01-01T00:01:31Z' : null,
              usedByDevice: pairingState === 'used' ? 'DESKTOP-ADA (win32, 1.9.0)' : null,
              cancelledAt: null,
              cancelReason: null,
              statusMessage: null,
            },
          ],
        });
      }
      if (target.endsWith('/connectors/conn-principal-1/pairing/res-1/approve') && init?.method === 'POST') {
        pairingState = 'used';
        return ok({ success: true, reservation: { id: 'res-1', state: 'approved' } });
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    render(<ConnectAgentWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));

    const osGroup = screen.getByRole('radiogroup', { name: 'Which computer is this for?' });
    expect(within(osGroup).getByRole('radio', { name: 'Windows' })).toHaveAttribute('aria-checked', 'true');
    expect(within(osGroup).getByRole('radio', { name: 'macOS' })).toBeInTheDocument();
    expect(within(osGroup).getByRole('radio', { name: 'Linux' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'My Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));

    // Option 1 (Bootstrap prompt) is the default tab on Step 3.
    await waitFor(() => expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument());
    const promptText = screen.getByTestId('pairing-bootstrap-prompt').textContent ?? '';
    expect(promptText).toContain(`/connectors/client/windows-x64/${ARCHIVE_FILENAME}`);
    expect(promptText).toContain(`Get-FileHash -Algorithm SHA256 equals ${TEST_SHA}`);
    expect(promptText).toContain('--pair-stdin');
    expect(promptText).toContain(`--instance-key ${TEST_FP}`);
    expect(promptText).toContain('RH-AB12-CD34-EF56');
    expect(promptText).toContain('relayhall_brief_compile with {"session": true}');
    expect(CREDENTIAL_TOKEN_PATTERN.test(promptText)).toBe(false);

    // Zero issueCredential on /services; reservation minted via POST /connectors/:id/pairing
    const serviceCall = postedBodies.find((c) => c.url.endsWith('/services'))!;
    expect(serviceCall.body.issueCredential).toBeUndefined();
    expect(serviceCall.body.descriptor).toEqual({ options: [], telemetry: { tier: 'full', products: ['claude-code'] } });

    const pairCall = postedBodies.find((c) => c.url.endsWith('/connectors/conn-principal-1/pairing'))!;
    expect(pairCall.body.transport).toBe('any');
    expect(pairCall.body.scopes).toEqual(HARNESS_SCOPES);

    // Option 2 (Download installer) carries the signed download package and onboarding code
    await userEvent.click(screen.getByTestId('wizard-tab-download'));
    await waitFor(() => expect(screen.getByTestId('wizard-option-download')).toBeInTheDocument());
    expect(screen.getByTestId('wizard-download-btn').getAttribute('href')).toContain(`/connectors/client/windows-x64/${ARCHIVE_FILENAME}`);
    expect(screen.getByTestId('wizard-onboarding-code')).toHaveTextContent('RH-AB12-CD34-EF56');

    const guideEl = screen.getByTestId('pairing-browser-guide') as HTMLDetailsElement;
    expect(guideEl.open).toBe(false);
    expect(guideEl.textContent).toContain(NO_WARNING_DOES_NOT_MEAN_SAFE);
    expect(guideEl.textContent).toContain('Get-FileHash -Algorithm SHA256');

    // Option 3 (Manual advanced configuration) starts with disclosure closed and no raw token
    await userEvent.click(screen.getByTestId('wizard-tab-technical'));
    const detailsEl = screen.getByTestId('pairing-technical-details') as HTMLDetailsElement;
    expect(detailsEl.open).toBe(false);
    expect(CREDENTIAL_TOKEN_PATTERN.test(detailsEl.textContent ?? '')).toBe(false);

    // Return to Option 1 (Bootstrap prompt) where device confirmation is shown
    await userEvent.click(screen.getByTestId('wizard-tab-bootstrap'));

    // Closing before paired shows §3.2 non-blocking reminder
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText(UNPAIRED_CLOSE_REMINDER)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stay here' }));
    expect(onClose).not.toHaveBeenCalled();

    // Advance state to awaiting_approval -> approve -> used
    pairingState = 'awaiting_approval';
    await waitFor(() => expect(screen.getByTestId('pairing-confirmation-phrase')).toHaveTextContent('amber falcon river'), { timeout: 5000 });
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => expect(screen.getByTestId('pairing-connected-banner')).toHaveTextContent('Connected: DESKTOP-ADA (win32, 1.9.0)'));
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('falls back to Path B one-time token when Set up by hand instead or macOS unserved is selected, and enforces close warning', async () => {
    const onClose = vi.fn();
    const postedBodies: any[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES });
      }
      if (target.endsWith('/connectors/client/status')) {
        return ok(CLIENT_STATUS_WINDOWS_READY);
      }
      // Card 008d6ef1 (K3): the agent-first path needs device confirmation on.
      if (target.endsWith('/connectors/pairing/policy')) {
        return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
      }
      if (target.endsWith('/services') && init?.method === 'POST') {
        postedBodies.push(JSON.parse(String(init.body)));
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            service: { id: 'svc-1' },
            onboarding: {
              boardEndpoint: 'https://board.example/api',
              bootstrapLine: 'Bootstrap',
              mcpConfig: {
                claudeCode: { mcpServers: { relayhall: { type: 'http', url: 'https://board.example/api/mcp', headers: { Authorization: 'Bearer rh_dev_ab12cd34ef56.SECRETVALUE0000000000' } } } },
                codex: '[mcp_servers.relayhall]\nurl = "https://board.example/api/mcp"\nbearer_token_env_var = "RELAYHALL_TOKEN"',
                generic: { transport: 'streamable-http', url: 'https://board.example/api/mcp', headers: { Authorization: 'Bearer rh_dev_ab12cd34ef56.SECRETVALUE0000000000' } },
              },
              cliEnv: ['export RELAYHALL_API_URL=https://board.example/api', 'export RELAYHALL_TOKEN=rh_dev_ab12cd34ef56.SECRETVALUE0000000000'],
              credential: { credentialId: 'c1', keyId: 'k1', secretOnce: 'rh_dev_ab12cd34ef56.SECRETVALUE0000000000', expiresAt: null, transport: 'any' },
              authoritySummary: { scopes: HARNESS_SCOPES, rules: [] },
              previewPath: '/principals/me/effective-access',
              credentialPlaceholder: '',
            },
          }),
        };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    render(<ConnectAgentWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));

    // Switching to macOS shows fallback note since no macOS bundle is served
    await userEvent.click(screen.getByRole('radio', { name: 'macOS' }));
    expect(await screen.findByTestId('pairing-fallback-note')).toHaveTextContent(/No downloadable client bundle is served for macOS yet/);

    // Switch back to Windows and explicitly opt into "Set up by hand instead"
    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    await userEvent.click(screen.getByRole('switch', { name: /Set up by hand instead/ }));

    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'Manual Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));

    await waitFor(() => expect(screen.getByTestId('installer-token')).toBeInTheDocument());
    expect(postedBodies[0].issueCredential).toBeDefined();
    expect(postedBodies[0].automationMarked).toBe(true);
    expect(postedBodies[0].creationFlow).toBe('token');

    // Esc opens one-time token close guard; Go back keeps wizard open
    await userEvent.keyboard('{Escape}');
    expect(await screen.findByText(ONE_TIME_TOKEN_CLOSE_WARNING)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(onClose).not.toHaveBeenCalled();

    // Confirming close dismisses
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await userEvent.click(await screen.findByRole('button', { name: 'I saved it, close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('X3 §2.1: pairing pre-selects person-driven (false) and lets owner override to Automation Connector (true)', async () => {
    const postedBodies: Array<{ url: string; body: any }> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && target.endsWith('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ principal: { id: 'u-1', handle: 'alice', role: 'member' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES }) };
      }
      if (method === 'GET' && target.endsWith('/connectors/client/status')) {
        return ok(CLIENT_STATUS_WINDOWS_READY);
      }
      if (method === 'GET' && target.endsWith('/connectors/pairing/policy')) {
        return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
      }
      if (method === 'POST' && target.endsWith('/services')) {
        postedBodies.push({ url: target, body: JSON.parse(String(init?.body ?? '{}')) });
        return { ok: true, status: 201, json: async () => ({ success: true, service: { id: 'svc-1' }, connectorPrincipalId: 'conn-1' }) };
      }
      if (method === 'POST' && target.endsWith('/connectors/conn-1/pairing')) {
        postedBodies.push({ url: target, body: JSON.parse(String(init?.body ?? '{}')) });
        return { ok: true, status: 201, json: async () => ({ success: true, reservation: { id: 'res-1', pairingCode: 'PAIR-1234', expiresAt: '2099-01-01T00:00:00Z', confirmNewDevice: true } }) };
      }
      if (method === 'GET' && target.includes('/connectors/conn-1/pairing')) {
        return { ok: true, status: 200, json: async () => ({ success: true, status: 'pending' }) };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    render(<ConnectAgentWizard />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));

    const personRadio = screen.getByRole('radio', { name: /A person works through it/i });
    const autoRadio = screen.getByRole('radio', { name: /It runs unattended/i });
    expect(personRadio).toBeChecked();
    expect(autoRadio).not.toBeChecked();

    await userEvent.click(autoRadio);
    expect(autoRadio).toBeChecked();

    await userEvent.type(screen.getByLabelText('Name'), 'Nightly CI');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));

    await waitFor(() => expect(screen.getByTestId('pairing-bootstrap-prompt')).toHaveTextContent('PAIR-1234'));
    await userEvent.click(screen.getByTestId('wizard-tab-download'));
    await waitFor(() => expect(screen.getByTestId('wizard-onboarding-code')).toHaveTextContent('PAIR-1234'));
    expect(postedBodies[0].body).toMatchObject({ automationMarked: true, creationFlow: 'pairing' });
    expect(postedBodies[1].body).toMatchObject({ automationMarked: true });
  });
});

/*
 * Verifier V-218 condition R3 (card 008d6ef1): the device and the three words
 * under Approve and Deny belong to the page's OWN reservation, or nothing is
 * shown. Approve and Deny act on the page's own id, so the words beside them
 * must be that reservation's words; another code of the same connection is
 * never shown in their place.
 *
 * N1 (same verdict): the installer keeps tokens only in Windows protected
 * storage and refuses on macOS and Linux before it reads the code, so the
 * wizard offers the agent-first path on Windows only, even when the board
 * serves a signed client for the other systems.
 */
const OTHER_RESERVATION = {
  id: 'res-other',
  connectorPrincipalId: 'conn-principal-1',
  state: 'awaiting_approval',
  scopes: HARNESS_SCOPES,
  transport: 'any',
  createdAt: '2099-01-01T00:02:00Z',
  expiresAt: '2099-01-01T00:12:00Z',
  claimedAt: '2099-01-01T00:03:00Z',
  deviceName: 'OTHER-PC',
  deviceOs: 'win32',
  clientVersion: '1.9.0',
  phrase: 'copper lantern meadow',
  approvedAt: null,
  usedAt: null,
  usedByDevice: null,
  cancelledAt: null,
  cancelReason: null,
  statusMessage: 'waiting for your approval from OTHER-PC',
};

const DARWIN_PLATFORM = {
  ...CLIENT_STATUS_WINDOWS_READY.platforms[0],
  platform: 'darwin-arm64',
  archiveFilename: 'relayhall-connector-1.9.0-darwin-arm64.tar.gz',
};

function armWizard(opts: { reservations: unknown[]; platforms?: unknown[] }) {
  const calls: Array<{ url: string; method: string }> = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    calls.push({ url: target, method });
    if (target.endsWith('/principals/me')) {
      return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES });
    }
    if (target.endsWith('/connectors/client/status')) {
      return ok({ ...CLIENT_STATUS_WINDOWS_READY, platforms: opts.platforms ?? CLIENT_STATUS_WINDOWS_READY.platforms });
    }
    if (target.endsWith('/connectors/pairing/policy')) {
      return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
    }
    if (target.endsWith('/services') && method === 'POST') {
      return { ok: true, status: 201, json: async () => ({ success: true, service: { id: 'svc-1' }, connectorPrincipalId: 'conn-principal-1' }) };
    }
    if (target.endsWith('/connectors/conn-principal-1/pairing') && method === 'POST') {
      return { ok: true, status: 201, json: async () => ({ success: true, reservation: {
        id: 'res-1', connectorPrincipalId: 'conn-principal-1', pairingCode: 'RH-AB12-CD34-EF56',
        scopes: HARNESS_SCOPES, transport: 'any', ttlMinutes: 10, expiresAt: '2099-01-01T00:10:00Z', confirmNewDevice: true,
      } }) };
    }
    if ((target.endsWith('/connectors/conn-principal-1/pairing') || target.endsWith('/connectors/conn-principal-1/pairing/res-1')) && method === 'GET') {
      return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10, updatedAt: null }, reservations: opts.reservations });
    }
    throw new Error(`unexpected fetch: ${method} ${target}`);
  });
  return calls;
}

describe('V-218 R3: the wizard pane shows a device and words only for its own reservation', () => {
  it('when its own reservation is not in the list, it shows a neutral waiting state, never another code\'s device or words', async () => {
    const calls = armWizard({ reservations: [OTHER_RESERVATION] });
    render(<ConnectAgentWizard />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'My Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument());

    // The pane has polled and its answer has been rendered.
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && /\/connectors\/conn-principal-1\/pairing(?:\/res-1)?$/.test(c.url)).length).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

    const panel = screen.getByTestId('pairing-status-panel');
    expect(panel).not.toHaveTextContent('OTHER-PC');
    expect(panel).not.toHaveTextContent('copper lantern meadow');
    expect(screen.queryByTestId('pairing-confirmation-phrase')).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(panel).toHaveTextContent(/Waiting for your computer/);
    // No decision was sent for any reservation.
    expect(calls.some((c) => /\/pairing\/[^/]+\/(approve|deny)$/.test(c.url))).toBe(false);
  });
});

describe('V-218 N1: the agent-first path is offered on Windows only', () => {
  it('macOS with a served signed client takes the one-time-token path and says why; Windows is still offered', async () => {
    armWizard({ reservations: [], platforms: [CLIENT_STATUS_WINDOWS_READY.platforms[0], DARWIN_PLATFORM] });
    render(<ConnectAgentWizard />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));

    await userEvent.click(screen.getByRole('radio', { name: 'macOS' }));
    expect(await screen.findByTestId('pairing-fallback-note')).toHaveTextContent(pairingFallbackNote('no-custody', 'macos')!);
    expect(screen.getByTestId('pairing-fallback-note')).toHaveTextContent(/Windows/);

    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    await waitFor(() => expect(screen.queryByTestId('pairing-fallback-note')).not.toBeInTheDocument());
  });

  it('the gate names the custody reason for macOS and Linux only, after the served-client check', () => {
    const status = { configured: true, instanceKeyFingerprint: TEST_FP, platforms: [] } as unknown as ClientDistributionStatus;
    const base = { harness: true, manualSetup: false, clientStatus: status, platformServable: true, confirmNewDevice: true };
    expect(pairingUnavailableReason({ ...base, os: 'windows' })).toBeNull();
    expect(pairingUnavailableReason({ ...base, os: 'macos' })).toBe('no-custody');
    expect(pairingUnavailableReason({ ...base, os: 'linux' })).toBe('no-custody');
    // An unserved system still says no client is served for it (the shipped note).
    expect(pairingUnavailableReason({ ...base, os: 'macos', platformServable: false })).toBe('no-bundle');
    expect(manualSetupHeader('no-custody', 'linux')).toContain('Linux');
  });
});

describe('1f50a257 wizard origin & abandoned pairing draft cleanup', () => {
  it('uses active browser board origin dynamically in pairing prompts and install commands', async () => {
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://relaypoint.example.org/settings/connections'),
    });
    try {
      armWizard({ reservations: [] });
      render(<ConnectAgentWizard />);
      await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));
      await userEvent.click(screen.getByRole('button', { name: /Next/ }));
      await userEvent.type(screen.getByLabelText('Name'), 'Remote Host');
      await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));

      await waitFor(() => expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument());
      const promptText = screen.getByTestId('pairing-bootstrap-prompt').textContent ?? '';
      expect(promptText).toContain('https://relaypoint.example.org');
      expect(promptText).not.toContain('default-board.example.test');

      await userEvent.click(screen.getByTestId('wizard-tab-download'));
      await waitFor(() => expect(screen.getByTestId('wizard-download-run')).toBeInTheDocument());
      expect(screen.getByTestId('wizard-download-run').textContent).toContain('--board https://relaypoint.example.org');
      expect(screen.getByTestId('wizard-download-run').textContent).not.toContain('default-board.example.test');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('cancels pairing and retires the unpaired draft when Discard draft & close is clicked', async () => {
    const retiredCalls: string[] = [];
    const cancelledCalls: string[] = [];
    const onClose = vi.fn();
    const onCreated = vi.fn();

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && target.endsWith('/principals/me')) {
        return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES });
      }
      if (method === 'GET' && target.endsWith('/connectors/client/status')) {
        return ok(CLIENT_STATUS_WINDOWS_READY);
      }
      if (method === 'GET' && target.endsWith('/connectors/pairing/policy')) {
        return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
      }
      if (method === 'POST' && target.endsWith('/services')) {
        return { ok: true, status: 201, json: async () => ({ success: true, service: { id: 'svc-draft-1' }, connectorPrincipalId: 'conn-draft-1' }) };
      }
      if (method === 'POST' && target.endsWith('/connectors/conn-draft-1/pairing')) {
        return { ok: true, status: 201, json: async () => ({ success: true, reservation: { id: 'res-draft-1', pairingCode: 'PAIR-AB12', expiresAt: '2099-01-01T00:10:00Z', confirmNewDevice: true } }) };
      }
      if (method === 'GET' && target.includes('/connectors/conn-draft-1/pairing')) {
        return ok({ success: true, reservations: [] });
      }
      if (method === 'DELETE' && target.endsWith('/connectors/conn-draft-1/pairing')) {
        cancelledCalls.push(target);
        return ok({ success: true, cancelled: 1 });
      }
      if (method === 'POST' && target.endsWith('/principals/me/connectors/conn-draft-1/retire')) {
        retiredCalls.push(target);
        return ok({ success: true, service: { id: 'svc-draft-1', status: 'retired' } });
      }
      throw new Error(`unexpected fetch: ${method} ${target}`);
    });

    render(<ConnectAgentWizard onCreated={onCreated} onClose={onClose} />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'Abandoned Draft');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await userEvent.click(await screen.findByRole('button', { name: /Discard draft & close/i }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(cancelledCalls).toHaveLength(1);
    expect(retiredCalls).toHaveLength(1);
    expect(onCreated).toHaveBeenCalledTimes(2);
  });
});
