/*
 * The last step of "Connect your agent" (card 008d6ef1, slice A; design
 * "Connect your agent, last step", tests T1-T4, T7, T8; Verifier K3, K6).
 *
 * What is pinned:
 *  - T1: every numbered block of the pairing pane carries a where-strip
 *    (Runs on / In / Changes), and exactly one block says Start here;
 *  - T2: the token arm runs install line -> token -> bootstrap prompt, each
 *    with its "In", and the setup line sits under Technical details;
 *  - T3 / K3: the agent-first path needs "Confirm each new device" ON. Off (or
 *    unread) at step 1 gives the token arm with the reason named; and when the
 *    reservation answer itself says it is off, the wizard cancels the code and
 *    shows the manual path, never the prompt that carries the code;
 *  - T4: no rendered text on the pairing path matches the token grammar,
 *    including after Pair again and in the close dialog; CONTROL: the token
 *    arm does match, so the counter can see a token where one is;
 *  - T7: the taken-name message names My connections and Pair a computer, and
 *    still offers another name (K1: it must not steer to sharing);
 *  - T8: a harness template shows the tasks:verify hint, others do not;
 *  - K6: no ruling about macOS or Linux is cited anywhere on the page.
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectAgentWizard } from './ConnectAgentWizard';
import { PairingSetupPane } from './PairingSetupPane';
import { CREDENTIAL_TOKEN_PATTERN, connectionRefusalMessage } from '../../types/connections';
import {
  AGENT_FIRST_HEADER, VERIFIER_SEAT_HINT, manualSetupHeader,
} from '../../types/connectionSteps';

vi.setConfig({ testTimeout: 30_000 });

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
const TOKEN = 'rh_dev_ab12cd34ef56.SECRETVALUE0000000000';
const FP = 'abcd1234'.repeat(8);
const SHA = '1234abcd'.repeat(8);
const CODE = 'K7Q2M9X4P1ZT';
const ARCHIVE = 'relayhall-connector-1.9.0-windows-x64.zip';

const ok = (payload: unknown, status = 200) => ({ ok: status < 400, status, json: async () => payload });

const CLIENT_READY = {
  configured: true,
  trustMode: 'publisher',
  instanceKeyFingerprint: FP,
  platforms: [{
    platform: 'windows-x64', version: '1.9.0', sourceDigest: SHA, archiveFilename: ARCHIVE,
    archiveSha256: SHA, archiveSize: 1024, manifestSha256: SHA, pyzFilename: 'relayhall-connector.pyz',
    pyzSha256: SHA, signerKind: 'publisher', verified: true, servable: true, verificationNote: 'ok',
  }],
};

const PACK = {
  boardEndpoint: 'https://board.example/api',
  bootstrapLine: 'You have a RelayHall board at https://board.example/api.',
  bootstrapPrompt: 'Connect to the RelayHall MCP server "relayhall" with the credential from your secure store.',
  configurationGuidance: ['Keep the credential in your client’s secret store.'],
  mcpConfig: {
    claudeCode: { mcpServers: { relayhall: { type: 'http', url: 'https://board.example/api/mcp', headers: { Authorization: `Bearer ${TOKEN}` } } } },
    codex: '[mcp_servers.relayhall]\nbearer_token_env_var = "RELAYHALL_TOKEN"',
    generic: { transport: 'streamable-http', url: 'https://board.example/api/mcp', headers: { Authorization: `Bearer ${TOKEN}` } },
  },
  cliEnv: ['export RELAYHALL_API_URL=https://board.example/api', `export RELAYHALL_TOKEN=${TOKEN}`],
  credential: { credentialId: 'c1', keyId: 'k1', secretOnce: TOKEN, expiresAt: null, transport: 'any' },
  authoritySummary: { scopes: HARNESS_SCOPES, rules: [] },
  previewPath: '/principals/me/effective-access',
  credentialPlaceholder: '',
};

interface Arm {
  policy?: boolean | 'error';
  reservationConfirm?: boolean | undefined;
  slugTaken?: boolean;
  pairingStateRef?: { value: string };
}

const calls: Array<{ url: string; method: string; body: any }> = [];

function arm(opts: Arm = {}) {
  const policy = opts.policy ?? true;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: target, method, body });
    if (target.endsWith('/principals/me')) {
      return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES });
    }
    if (target.endsWith('/connectors/client/status')) return ok(CLIENT_READY);
    if (target.endsWith('/connectors/pairing/policy')) {
      if (policy === 'error') return ok({ success: false, code: 'PAIRING_POLICY_READ_FAILED' }, 500);
      return ok({ success: true, policy: { confirmNewDevice: policy, codeTtlMinutes: 10 } });
    }
    if (target.endsWith('/services') && method === 'POST') {
      if (opts.slugTaken) return ok({ success: false, code: 'SERVICE_SLUG_TAKEN', message: 'slug taken' }, 409);
      if (body.creationFlow === 'token') return ok({ success: true, service: { id: 'svc-1' }, onboarding: PACK }, 201);
      return ok({ success: true, service: { id: 'svc-1' }, connectorPrincipalId: 'conn-1' }, 201);
    }
    if (target.endsWith('/connectors/conn-1/pairing') && method === 'POST') {
      const reservation: Record<string, unknown> = {
        id: 'res-1', connectorPrincipalId: 'conn-1', pairingCode: CODE, scopes: body.scopes,
        transport: body.transport, ttlMinutes: 10, expiresAt: '2099-01-01T00:10:00Z',
      };
      if (opts.reservationConfirm !== undefined) reservation.confirmNewDevice = opts.reservationConfirm;
      return ok({ success: true, reservation }, 201);
    }
    if (target.endsWith('/connectors/conn-1/pairing/res-1') && method === 'DELETE') {
      return ok({ success: true, cancelled: 1 });
    }
    if ((target.endsWith('/connectors/conn-1/pairing') || target.endsWith('/connectors/conn-1/pairing/res-1')) && method === 'GET') {
      const state = opts.pairingStateRef?.value ?? 'pending';
      return ok({ success: true, reservations: [{
        id: 'res-1', connectorPrincipalId: 'conn-1', state, scopes: HARNESS_SCOPES, transport: 'any',
        createdAt: '2099-01-01T00:00:00Z', expiresAt: '2099-01-01T00:10:00Z', claimedAt: null,
        deviceName: state === 'pending' ? null : 'DESKTOP-ADA', deviceOs: 'win32', clientVersion: '1.9.0',
        phrase: state === 'awaiting_approval' ? 'amber-falcon-river' : null, approvedAt: null, usedAt: null,
        usedByDevice: state === 'used' ? 'DESKTOP-ADA' : null, cancelledAt: null, cancelReason: null, statusMessage: null,
      }] });
    }
    throw new Error(`unexpected fetch: ${method} ${target}`);
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  calls.length = 0;
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
});
afterEach(cleanup);

async function walkTo(templateName: RegExp, opts: { byHand?: boolean; name?: string } = {}) {
  render(<ConnectAgentWizard onClose={() => undefined} />);
  await userEvent.click(screen.getByRole('radio', { name: templateName }));
  if (opts.byHand) await userEvent.click(screen.getByRole('switch', { name: /Set up by hand instead/ }));
  await userEvent.click(screen.getByRole('button', { name: /Next/ }));
  await userEvent.type(screen.getByLabelText('Name'), opts.name ?? 'Laptop');
}

const steps = () => screen.getAllByTestId('setup-step');
const whereOf = (el: HTMLElement) => within(el).getByTestId('step-where');

function expectWhereStrip(el: HTMLElement) {
  const strip = whereOf(el);
  const labels = Array.from(strip.querySelectorAll('dt')).map((dt) => dt.textContent);
  expect(labels).toEqual(['Runs on', 'In', 'Changes']);
  for (const dd of Array.from(strip.querySelectorAll('dd'))) expect((dd.textContent ?? '').trim().length).toBeGreaterThan(0);
}

describe('T1: the pairing pane is numbered, and every block says where it runs', () => {
  it('three numbered blocks, each with Runs on / In / Changes, and exactly one Start here', async () => {
    arm();
    render(
      <PairingSetupPane
        data={{
          connectorPrincipalId: 'conn-1', connectorName: 'Laptop', slug: 'laptop', harness: 'claude-code',
          harnessLabel: 'Claude Code', platform: 'windows-x64', archiveFilename: ARCHIVE, archiveSha256: SHA,
          sourceDigest: SHA, instanceKeyFingerprint: FP, reservationId: 'res-1', pairingCode: CODE,
          expiresAt: '2099-01-01T00:10:00Z', scopes: HARNESS_SCOPES, transport: 'any',
        }}
        origin="https://board.example"
      />,
    );
    const blocks = steps();
    expect(blocks).toHaveLength(3);
    blocks.forEach((block, index) => {
      expect(block).toHaveAttribute('data-step', String(index + 1));
      expectWhereStrip(block);
    });
    expect(screen.getAllByText('Start here')).toHaveLength(1);
    expect(within(blocks[0]).getByText('Start here')).toBeInTheDocument();
    expect(within(blocks[0]).getByTestId('pairing-bootstrap-prompt')).toBeInTheDocument();
    expect(whereOf(blocks[0])).toHaveTextContent('The agent’s chat');
    expect(whereOf(blocks[0])).toHaveTextContent('Windows protected storage');
    expect(whereOf(blocks[1])).toHaveTextContent('This page');
    expect(within(blocks[1]).getByTestId('pairing-status-panel')).toBeInTheDocument();
    // The person approves; the page says so and names the step-up window (K2, K3).
    expect(screen.getByText(/You approve on this page\. The agent never approves its own device\./)).toBeInTheDocument();
    expect(screen.getByText(/only with a step-up check/)).toBeInTheDocument();
    expect(screen.getByText(/relayhall connector status on that computer/)).toBeInTheDocument();
  });
});

describe('T2: the token arm runs install line, token, bootstrap prompt', () => {
  it('in that order, each with its own In, and the setup line under Technical details', async () => {
    arm();
    await walkTo(/Claude Code/, { byHand: true });
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('installer-token')).toBeInTheDocument());

    expect(screen.getByTestId('setup-path-line')).toHaveTextContent(manualSetupHeader('by-hand', 'windows'));
    const blocks = steps();
    expect(blocks.map((b) => b.getAttribute('data-step'))).toEqual(['1', '2', '3']);
    blocks.forEach(expectWhereStrip);
    expect(within(blocks[0]).getByTestId('install-line')).toBeInTheDocument();
    expect(within(blocks[0]).getByText('Start here')).toBeInTheDocument();
    expect(whereOf(blocks[0])).toHaveTextContent(/A terminal on that computer, not the agent.s chat/);
    expect(within(blocks[1]).getByTestId('installer-token')).toBeInTheDocument();
    expect(blocks[1]).toHaveTextContent(/Paste it only at the installer.s hidden prompt/);
    expect(within(blocks[2]).getByTestId('bootstrap-prompt')).toBeInTheDocument();
    expect(whereOf(blocks[2])).toHaveTextContent(/The agent.s chat, after step 1 finishes/);
    expect(screen.getAllByText('Start here')).toHaveLength(1);

    const technical = screen.getByTestId('token-technical-details');
    expect(technical.tagName).toBe('DETAILS');
    expect(technical).toHaveTextContent('Setup line');
    expect(technical).toHaveTextContent(PACK.bootstrapLine);
  });

  it('on macOS the client is set up in its settings, and no ruling is cited (K6)', async () => {
    arm();
    render(<ConnectAgentWizard onClose={() => undefined} />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'macOS' }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'Mac');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('tab-block')).toBeInTheDocument());

    expect(screen.getByTestId('setup-path-line')).toHaveTextContent('Manual setup, because no signed client is served for macOS on this board.');
    const blocks = steps();
    expect(within(blocks[0]).getByText('Start here')).toBeInTheDocument();
    expect(whereOf(blocks[0])).toHaveTextContent('The client’s settings');
    expect(screen.queryByTestId('install-line')).not.toBeInTheDocument();
    expect(screen.getByText(/The installer does not run on macOS or Linux yet/)).toBeInTheDocument();
    const page = document.body.textContent ?? '';
    expect(page).not.toMatch(/\bE\d{2,4}\b/);
    expect(page).not.toMatch(/ruling|deferred|later release/i);
  });

  it('an API script is set up in a CI or server secret store', async () => {
    arm();
    await walkTo(/API script/);
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('tab-block')).toBeInTheDocument());
    expect(screen.getByTestId('setup-path-line')).toHaveTextContent(manualSetupHeader('no-installer', 'windows'));
    expect(whereOf(steps()[0])).toHaveTextContent('Your CI or server secret store');
  });
});

describe('T3 / K3: the agent-first path needs device confirmation on', () => {
  it('confirmation ON and a signed client: the pairing arm, with the agent-first header', async () => {
    arm({ policy: true, reservationConfirm: true });
    await walkTo(/Claude Code/);
    expect(screen.getByRole('radio', { name: /A person works through it/ })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument());
    expect(screen.getByTestId('pairing-bootstrap-prompt')).toBeInTheDocument();
    expect(screen.getByTestId('setup-path-line')).toHaveTextContent(AGENT_FIRST_HEADER);
    await userEvent.click(screen.getByTestId('wizard-tab-download'));
    expect(screen.getByTestId('wizard-option-download')).toBeInTheDocument();
  });

  it.each([
    [false, 'Device confirmation is off on this board, so setup uses a one-time token.', 'confirmation-off'],
    ['error', 'The device-confirmation setting could not be read, so setup uses a one-time token.', 'confirmation-unknown'],
  ] as const)('confirmation %s with a servable bundle: the token arm, and the reason is named', async (policy, note, reason) => {
    arm({ policy });
    render(<ConnectAgentWizard onClose={() => undefined} />);
    await userEvent.click(screen.getByRole('radio', { name: /Claude Code/ }));
    expect(await screen.findByTestId('pairing-fallback-note')).toHaveTextContent(note);
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('installer-token')).toBeInTheDocument());
    expect(screen.queryByTestId('pairing-bootstrap-prompt')).not.toBeInTheDocument();
    expect(screen.getByTestId('setup-path-line')).toHaveTextContent(manualSetupHeader(reason, 'windows'));
    const services = calls.find((c) => c.url.endsWith('/services'))!;
    expect(services.body.creationFlow).toBe('token');
    expect(calls.some((c) => c.url.includes('/pairing') && c.method === 'POST')).toBe(false);
  });

  it('K3: the reservation answer says confirmation is OFF -> the code is cancelled and never shown', async () => {
    arm({ policy: true, reservationConfirm: false });
    await walkTo(/Claude Code/);
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('pairing-switched-off')).toBeInTheDocument());

    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/connectors/conn-1/pairing/res-1'))).toBe(true);
    expect(screen.queryByTestId('pairing-bootstrap-prompt')).not.toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toContain(CODE);
    expect(screen.getByTestId('setup-path-line')).toHaveTextContent(manualSetupHeader('confirmation-switched-off', 'windows'));
    // The manual path: install line (no token on it), numbered, with where-strips.
    const blocks = steps();
    blocks.forEach(expectWhereStrip);
    expect(screen.getByTestId('install-line')).toHaveTextContent('relayhall connector install --harness claude-code --board');
    expect(screen.getByTestId('pairing-switched-off')).toHaveTextContent(/My connections/);
  });

  it('K3: a reservation answer WITHOUT the field is treated as off (fail closed)', async () => {
    arm({ policy: true, reservationConfirm: undefined });
    await walkTo(/Claude Code/);
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('pairing-switched-off')).toBeInTheDocument());
    expect(document.body.textContent ?? '').not.toContain(CODE);
  });
});

describe('T4: no token is rendered on the pairing path', () => {
  it('not on the pane, not after Pair again, not in the close dialog', async () => {
    arm({ policy: true, reservationConfirm: true });
    await walkTo(/Claude Code/);
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('wizard-option-bootstrap')).toBeInTheDocument());
    expect(screen.getByTestId('pairing-bootstrap-prompt')).toBeInTheDocument();
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);
    await userEvent.click(screen.getByTestId('wizard-tab-download'));
    expect(screen.getByTestId('wizard-option-download')).toBeInTheDocument();
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);
    expect(screen.queryByTestId('installer-token')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Pair again/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/connectors/conn-1/pairing'))).toHaveLength(2));
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'Close anyway' })).toBeInTheDocument();
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);
  });

  it('CONTROL: the token arm does render a token, so the counter above can see one', async () => {
    arm({ policy: true });
    await walkTo(/Claude Code/, { byHand: true });
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(screen.getByTestId('installer-token')).toBeInTheDocument());
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(true);
  });
});

describe('T7: a taken name', () => {
  it('names My connections and Pair a computer, and still offers another name', () => {
    const message = connectionRefusalMessage(409, { code: 'SERVICE_SLUG_TAKEN' }, 'Laptop');
    expect(message).toContain('That name is already taken on this board.');
    expect(message).toContain('My connections > Laptop > Pair a computer');
    expect(message).toMatch(/pick another name/i);
    expect(connectionRefusalMessage(409, { code: 'SERVICE_SLUG_TAKEN' })).toMatch(/My connections.*Pair a computer/);
  });

  it('the wizard shows it with the name that was typed', async () => {
    arm({ slugTaken: true });
    await walkTo(/Claude Code/, { name: 'Office PC' });
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('My connections > Office PC > Pair a computer');
  });
});

describe('T8: the Verifier seat hint', () => {
  it('a harness template says how a Verifier seat gets tasks:verify', async () => {
    arm();
    render(<ConnectAgentWizard />);
    await userEvent.click(screen.getByRole('radio', { name: /Codex/ }));
    expect(screen.getByTestId('verifier-seat-hint')).toHaveTextContent(VERIFIER_SEAT_HINT);
  });

  it.each([/Generic MCP client/, /API script/])('%s does not', async (name) => {
    arm();
    render(<ConnectAgentWizard />);
    await userEvent.click(screen.getByRole('radio', { name }));
    expect(screen.queryByTestId('verifier-seat-hint')).not.toBeInTheDocument();
  });
});


describe('E1459 + E1467: Step 3 3-option tabs when no client signing key is configured', () => {
  it('defaults to Option 2 Agent Bootstrap when no installer is served (!data.platform), still renders Option 1 status on click, and allows Option 3 on-demand manual token', async () => {
    const onClose = vi.fn();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/principals/me')) {
        return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES });
      }
      if (target.endsWith('/connectors/client/status')) {
        return ok({ configured: false, trustMode: 'none', instanceKeyFingerprint: null, platforms: [] });
      }
      if (target.endsWith('/connectors/pairing/policy')) {
        return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
      }
      if (target.endsWith('/services') && method === 'POST') {
        return ok({ success: true, service: { id: 'svc-1' }, connectorPrincipalId: 'conn-1' }, 201);
      }
      if (target.endsWith('/connectors/conn-1/pairing') && method === 'POST') {
        return ok({
          success: true,
          reservation: {
            id: 'res-1', connectorPrincipalId: 'conn-1', pairingCode: CODE, scopes: body.scopes,
            transport: body.transport, ttlMinutes: 10, expiresAt: '2099-01-01T00:10:00Z', confirmNewDevice: true,
          },
        }, 201);
      }
      if ((target.endsWith('/connectors/conn-1/pairing') || target.endsWith('/connectors/conn-1/pairing/res-1')) && method === 'GET') {
        return ok({ success: true, reservations: [] });
      }
      if (target.endsWith('/principals/me/connectors/conn-1/credentials') && method === 'POST') {
        return ok({
          success: true,
          credential: { id: 'c2', keyId: 'k2', label: 'manual', scopes: body.scopes, transport: body.transport, expiresAt: null, state: 'live' },
          secretOnce: TOKEN,
        }, 201);
      }
      throw new Error(`unexpected fetch: ${method} ${target}`);
    });

    render(<ConnectAgentWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole('radio', { name: /Antigravity/ }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'My Antigravity');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));

    // Option 2 (default when !data.platform): Agent Bootstrap with short-lived one-time exchange code
    const initialPrompt = await screen.findByTestId('pairing-bootstrap-prompt');
    expect(initialPrompt).toHaveTextContent(CODE);
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);

    // Switching to Option 1 still explains why installer package isn't served on this board yet
    await userEvent.click(screen.getByTestId('wizard-tab-download'));
    await waitFor(() => expect(screen.getByTestId('wizard-download-unavailable')).toBeInTheDocument());

    // Return to Option 1 via the inline CTA
    await userEvent.click(screen.getByRole('button', { name: /Use Bootstrap prompt/ }));
    const prompt = await screen.findByTestId('pairing-bootstrap-prompt');
    expect(prompt).toHaveTextContent(CODE);
    expect(prompt).toHaveTextContent('/api/connectors/pairing/exchange');
    expect(prompt).toHaveTextContent('I approve this device myself on the RelayHall page; never approve it yourself.');
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);

    // Switch to Option 3: Technical details -> endpoints + on-demand manual token
    await userEvent.click(screen.getByTestId('wizard-tab-technical'));
    expect(screen.getByTestId('wizard-option-technical')).toHaveTextContent('/api/mcp');
    await userEvent.click(screen.getByRole('button', { name: /Generate one-time manual token/ }));
    await waitFor(() => expect(screen.getByTestId('tab-block')).toBeInTheDocument());
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(true);

    // Token close guard is now armed
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'I saved it, close' })).toBeInTheDocument();
  });

  it('141ef6f4 B1: VS Code no-CLI fallback prompt when distribution is unavailable consumes telemetrySetup, preserves opt-out, and avoids broad credentials in exporter settings', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/principals/me')) {
        return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: HARNESS_SCOPES, delegableScopes: HARNESS_SCOPES });
      }
      if (target.endsWith('/connectors/client/status')) {
        return ok({ configured: false, trustMode: 'none', instanceKeyFingerprint: null, platforms: [] });
      }
      if (target.endsWith('/connectors/pairing/policy')) {
        return ok({ success: true, policy: { confirmNewDevice: true, codeTtlMinutes: 10 } });
      }
      if (target.endsWith('/services') && method === 'POST') {
        return ok({ success: true, service: { id: 'svc-vsc' }, connectorPrincipalId: 'conn-vsc' }, 201);
      }
      if (target.endsWith('/connectors/conn-vsc/pairing') && method === 'POST') {
        return ok({
          success: true,
          reservation: {
            id: 'res-vsc', connectorPrincipalId: 'conn-vsc', pairingCode: CODE, scopes: body.scopes,
            transport: body.transport, ttlMinutes: 10, expiresAt: '2099-01-01T00:10:00Z', confirmNewDevice: true,
          },
        }, 201);
      }
      if ((target.endsWith('/connectors/conn-vsc/pairing') || target.endsWith('/connectors/conn-vsc/pairing/res-vsc')) && method === 'GET') {
        return ok({ success: true, reservations: [] });
      }
      throw new Error(`unexpected fetch: ${method} ${target}`);
    });

    render(<ConnectAgentWizard onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('radio', { name: /VS Code/ }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.type(screen.getByLabelText('Name'), 'My VS Code Fallback');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));

    const prompt = await screen.findByTestId('pairing-bootstrap-prompt');
    expect(prompt).toHaveTextContent('/api/connectors/pairing/exchange');
    expect(prompt).toHaveTextContent('telemetrySetup');
    expect(prompt).toHaveTextContent('/api/connectors/setup');
    expect(prompt).toHaveTextContent('reporting.allowed is true');
    expect(prompt).toHaveTextContent('ask me explicitly for consent before enabling metrics');
    expect(prompt).toHaveTextContent('leave telemetry export off');
    expect(prompt).toHaveTextContent('Never put the paired connector credential or any broad bearer token in OTEL_EXPORTER_OTLP_HEADERS');
    expect(prompt).toHaveTextContent('github.copilot.chat.otel.otlpEndpoint = "http://127.0.0.1:<port>/<secret>"');
    expect(prompt).toHaveTextContent('github.copilot.chat.otel.captureContent = false');
    expect(prompt).toHaveTextContent('settingsSync.ignoredSettings');
    expect(prompt).toHaveTextContent('TEMPORALITY_PREFERENCE=delta');
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);
  });
});
