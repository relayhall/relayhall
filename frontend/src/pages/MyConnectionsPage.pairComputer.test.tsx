/*
 * "Pair a computer" on My connections (card 008d6ef1, slice A; design test T9;
 * Verifier K1 and K3; owner-decision line D-47).
 *
 * What is pinned, over the request the page really sends:
 *  - the reservation carries the connection's CURRENT credential scopes, cut to
 *    the harness set and to what the Account may delegate now, and never a
 *    step-up-only scope (tasks:verify), even when both the credential and the
 *    session hold it;
 *  - a scope the credential lacks is not added back (a narrowed connection
 *    stays narrow on the second computer);
 *  - the page says the first computer stays connected and that the connection
 *    then has two tokens;
 *  - the action exists for an owned harness connection only;
 *  - with device confirmation off, no code is made; when the answer says off,
 *    the code is cancelled and never shown;
 *  - no token is rendered anywhere on the panel (T4 on this surface).
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';
import {
  CONNECTION_TEMPLATES, CREDENTIAL_TOKEN_PATTERN, Connection, HARNESS_CONNECTOR_SCOPES,
} from '../types/connections';
import { STEP_UP_ONLY_SCOPES, pairComputerScopes, pairingFallbackNote } from '../types/connectionSteps';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const HARNESS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GENERIC_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FP = 'abcd1234'.repeat(8);
const SHA = '1234abcd'.repeat(8);
const CODE = 'K7Q2M9X4P1ZT';
const ARCHIVE = 'relayhall-connector-1.9.0-windows-x64.zip';

const template = (key: string) => CONNECTION_TEMPLATES.find((t) => t.key === key)!;

/** The live credential: the harness set without blueprints:use (she narrowed it),
 *  plus tasks:verify (added later by a step-up widening). */
const CREDENTIAL_SCOPES = [
  ...HARNESS_CONNECTOR_SCOPES.filter((s) => s !== 'blueprints:use'), 'tasks:verify',
];
/** What the session may delegate now: everything but phases:write, and it CAN delegate tasks:verify. */
const DELEGABLE = [...HARNESS_CONNECTOR_SCOPES.filter((s) => s !== 'phases:write'), 'tasks:verify', 'services:write'];
const EXPECTED = HARNESS_CONNECTOR_SCOPES.filter((s) => s !== 'blueprints:use' && s !== 'phases:write');

const connection = (id: string, key: string, name: string): Connection => ({
  connectorOrigin: 'registry',
  principalId: id,
  handle: `connector-${name.toLowerCase()}`,
  displayName: name,
  status: 'active',
  lastSeenAt: null,
  purpose: null,
  service: {
    id: `svc-${id.slice(0, 4)}`, slug: name.toLowerCase(), name,
    description: template(key).registrationText, status: 'active', runtimeMode: 'direct', createdAt: null,
  },
  credentials: [{
    id: `cred-${id.slice(0, 4)}`, keyId: 'rh_dev_public1', label: name, scopes: CREDENTIAL_SCOPES,
    effectiveScopes: CREDENTIAL_SCOPES, transport: 'any', createdAt: null, expiresAt: null, revokedAt: null,
    lastUsedAt: null, graceUntil: null, revealCount: 0, revealable: false, state: 'live',
  }],
  agents: [],
});

const CLIENT_READY = {
  configured: true, trustMode: 'publisher', instanceKeyFingerprint: FP,
  platforms: [{
    platform: 'windows-x64', version: '1.9.0', sourceDigest: SHA, archiveFilename: ARCHIVE,
    archiveSha256: SHA, archiveSize: 1024, manifestSha256: SHA, pyzFilename: 'relayhall-connector.pyz',
    pyzSha256: SHA, signerKind: 'publisher', verified: true, servable: true, verificationNote: 'ok',
  }],
};

const ok = (payload: unknown, status = 200) => ({ ok: status < 400, status, json: async () => payload });
const calls: Array<{ url: string; method: string; body: any }> = [];

function arm(opts: { policy?: boolean; reservationConfirm?: boolean; reservations?: unknown[]; platforms?: unknown[] } = {}) {
  const policy = opts.policy ?? true;
  const reservationConfirm = opts.reservationConfirm ?? true;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: target, method, body });
    if (target.endsWith('/principals/me')) {
      return ok({ success: true, principal: { id: 'me', handle: 'ada', kind: 'human', role: 'user' }, scopes: DELEGABLE, delegableScopes: DELEGABLE });
    }
    if (target.endsWith('/principals/me/connectors')) {
      return ok({ success: true, connectors: [connection(HARNESS_ID, 'claude-code', 'Laptop'), connection(GENERIC_ID, 'generic-mcp', 'Editor')], instructions: null, mayLoosenCredentialTransport: false });
    }
    if (target.endsWith('/connectors/client/status')) return ok({ ...CLIENT_READY, platforms: opts.platforms ?? CLIENT_READY.platforms });
    if (target.endsWith('/connectors/pairing/policy')) return ok({ success: true, policy: { confirmNewDevice: policy, codeTtlMinutes: 10 } });
    if (target.endsWith(`/connectors/${HARNESS_ID}/pairing`) && method === 'POST') {
      return ok({ success: true, reservation: {
        id: 'res-1', connectorPrincipalId: HARNESS_ID, pairingCode: CODE, scopes: body.scopes, transport: body.transport,
        ttlMinutes: 10, expiresAt: '2099-01-01T00:10:00Z', confirmNewDevice: reservationConfirm,
      } }, 201);
    }
    if (target.endsWith(`/connectors/${HARNESS_ID}/pairing/res-1`) && method === 'DELETE') return ok({ success: true });
    if ((target.endsWith(`/connectors/${HARNESS_ID}/pairing`) || target.endsWith(`/connectors/${HARNESS_ID}/pairing/res-1`)) && method === 'GET') {
      return ok({ success: true, reservations: opts.reservations ?? [] });
    }
    if (/\/connectors\/[^/]+\/pairing\/[^/]+\/(approve|deny)$/.test(target) && method === 'POST') return ok({ success: true });
    throw new Error(`unexpected fetch: ${method} ${target}`);
  });
}

const renderPage = () => render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
const rowOf = (name: string) => screen.getByRole('heading', { name, level: 2 }).closest('li') as HTMLElement;
const reservationPosts = () => calls.filter((c) => c.method === 'POST' && c.url.includes('/pairing'));

beforeEach(() => {
  fetchMock.mockReset();
  calls.length = 0;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
});
afterEach(cleanup);

describe('the reserved scopes (K1)', () => {
  it('current credential scopes, cut to the harness set and to what is delegable now, never a step-up-only scope', () => {
    expect(pairComputerScopes(CREDENTIAL_SCOPES, DELEGABLE)).toEqual(EXPECTED);
    expect(pairComputerScopes(['tasks:verify', 'tasks:read'], ['tasks:verify', 'tasks:read'])).toEqual(['tasks:read']);
    // services:write is delegable here, and the credential cannot have it, so the
    // harness cut is what keeps it out when a stale credential somehow did.
    expect(pairComputerScopes(['services:write', 'tasks:read'], DELEGABLE)).toEqual(['tasks:read']);
  });

  it('the step-up-only list is disjoint from the harness set, and names tasks:verify', () => {
    expect(STEP_UP_ONLY_SCOPES).toContain('tasks:verify');
    expect(HARNESS_CONNECTOR_SCOPES.filter((s) => STEP_UP_ONLY_SCOPES.includes(s))).toEqual([]);
  });
});

describe('Pair a computer on My connections (T9)', () => {
  it('reserves the cut scopes, says the connection will have two tokens, and mounts the pairing pane', async () => {
    arm();
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
    const row = rowOf('Laptop');
    await userEvent.click(within(row).getByRole('button', { name: 'Pair a computer' }));

    const panel = await within(row).findByTestId('pair-computer-panel');
    expect(panel).toHaveTextContent('The first computer stays connected.');
    expect(panel).toHaveTextContent(/Laptop has two tokens, one for each computer/);
    expect(panel).toHaveTextContent(`gets ${EXPECTED.length} scopes`);

    await userEvent.click(await within(panel).findByRole('button', { name: 'Get a pairing code' }));
    await waitFor(() => expect(within(panel).getByTestId('pairing-bootstrap-prompt')).toBeInTheDocument());

    const posts = reservationPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toContain(`/connectors/${HARNESS_ID}/pairing`);
    expect(posts[0].body.scopes).toEqual(EXPECTED);
    for (const banned of STEP_UP_ONLY_SCOPES) expect(posts[0].body.scopes).not.toContain(banned);
    expect(posts[0].body.scopes).not.toContain('services:write');
    expect(posts[0].body.scopes).not.toContain('blueprints:use');
    expect(posts[0].body.transport).toBe('any');

    expect(within(panel).getByTestId('pairing-bootstrap-prompt')).toHaveTextContent(CODE);
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);
  });

  it('is offered for an owned harness connection only', async () => {
    arm();
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Editor', level: 2 })).toBeInTheDocument());
    expect(within(rowOf('Laptop')).getByRole('button', { name: 'Pair a computer' })).toBeInTheDocument();
    expect(within(rowOf('Editor')).queryByRole('button', { name: 'Pair a computer' })).not.toBeInTheDocument();
  });

  it('with device confirmation off, no code is made and the reason is said', async () => {
    arm({ policy: false });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
    const row = rowOf('Laptop');
    await userEvent.click(within(row).getByRole('button', { name: 'Pair a computer' }));
    const panel = await within(row).findByTestId('pair-computer-panel');
    expect(await within(panel).findByTestId('pair-computer-unavailable')).toHaveTextContent('Device confirmation is off on this board');
    expect(within(panel).queryByRole('button', { name: 'Get a pairing code' })).not.toBeInTheDocument();
    expect(reservationPosts()).toHaveLength(0);
  });

  it('K3: when the answer says confirmation is off, the code is cancelled and never shown', async () => {
    arm({ reservationConfirm: false });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
    const row = rowOf('Laptop');
    await userEvent.click(within(row).getByRole('button', { name: 'Pair a computer' }));
    const panel = await within(row).findByTestId('pair-computer-panel');
    await userEvent.click(await within(panel).findByRole('button', { name: 'Get a pairing code' }));
    await waitFor(() => expect(within(panel).getByTestId('pair-computer-unavailable')).toHaveTextContent(/switched off/));
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/connectors/${HARNESS_ID}/pairing/res-1`))).toBe(true);
    expect(document.body.textContent ?? '').not.toContain(CODE);
    expect(within(panel).queryByTestId('pairing-bootstrap-prompt')).not.toBeInTheDocument();
  });
});

/*
 * Verifier V-218 condition R3 on this surface: the pane under Pair a computer
 * shows a device and three words only for the reservation it made, and its
 * Approve acts on that reservation's id. Another code of the same connection
 * is never shown under its buttons.
 */
const reservation = (id: string, deviceName: string, phrase: string, createdAt: string) => ({
  id, connectorPrincipalId: HARNESS_ID, state: 'awaiting_approval', scopes: EXPECTED, transport: 'any',
  createdAt, expiresAt: '2099-01-01T00:20:00Z', claimedAt: createdAt, deviceName, deviceOs: 'win32',
  clientVersion: '1.9.0', phrase, approvedAt: null, usedAt: null, usedByDevice: null, cancelledAt: null,
  cancelReason: null, statusMessage: `waiting for your approval from ${deviceName}`,
});
const OTHER = reservation('res-other', 'OTHER-PC', 'copper lantern meadow', '2099-01-01T00:05:00Z');
const OWN = reservation('res-1', 'MY-LAPTOP', 'amber falcon river', '2099-01-01T00:01:00Z');

async function openPairingPane() {
  renderPage();
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
  const row = rowOf('Laptop');
  await userEvent.click(within(row).getByRole('button', { name: 'Pair a computer' }));
  const panel = await within(row).findByTestId('pair-computer-panel');
  await userEvent.click(await within(panel).findByRole('button', { name: 'Get a pairing code' }));
  await waitFor(() => expect(within(panel).getByTestId('pairing-bootstrap-prompt')).toBeInTheDocument());
  await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && new RegExp(`/connectors/${HARNESS_ID}/pairing(?:/res-1)?$`).test(c.url)).length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  return within(panel).getByTestId('pairing-status-panel');
}

describe('V-218 R3: Pair a computer shows a device and words only for its own reservation', () => {
  it('own reservation absent: a neutral waiting state, never another code\'s device, words or buttons', async () => {
    arm({ reservations: [OTHER] });
    const status = await openPairingPane();
    expect(status).not.toHaveTextContent('OTHER-PC');
    expect(status).not.toHaveTextContent('copper lantern meadow');
    expect(within(status).queryByTestId('pairing-confirmation-phrase')).not.toBeInTheDocument();
    expect(within(status).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(status).queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(status).toHaveTextContent(/Waiting for your computer/);
  });

  it('own reservation listed after another one: its own device and words, and Approve acts on its own id', async () => {
    arm({ reservations: [OTHER, OWN] });
    const status = await openPairingPane();
    await waitFor(() => expect(within(status).getByTestId('pairing-confirmation-phrase')).toHaveTextContent('amber falcon river'));
    expect(status).toHaveTextContent('MY-LAPTOP');
    expect(status).not.toHaveTextContent('OTHER-PC');
    expect(status).not.toHaveTextContent('copper lantern meadow');
    await userEvent.click(within(status).getByRole('button', { name: 'Approve' }));
    const decisions = calls.filter((c) => c.method === 'POST' && /\/(approve|deny)$/.test(c.url));
    expect(decisions.map((c) => c.url.replace(/^.*\/pairing\//, ''))).toEqual(['res-1/approve']);
  });
});

describe('V-218 N1: Pair a computer offers pairing on Windows only', () => {
  it('macOS with a served signed client: no pairing code, and the reason names Windows protected storage', async () => {
    const darwin = { ...CLIENT_READY.platforms[0], platform: 'darwin-arm64', archiveFilename: 'relayhall-connector-1.9.0-darwin-arm64.tar.gz' };
    arm({ platforms: [CLIENT_READY.platforms[0], darwin] });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
    const row = rowOf('Laptop');
    await userEvent.click(within(row).getByRole('button', { name: 'Pair a computer' }));
    const panel = await within(row).findByTestId('pair-computer-panel');
    await userEvent.click(await within(panel).findByRole('radio', { name: 'macOS' }));
    expect(await within(panel).findByTestId('pair-computer-unavailable')).toHaveTextContent(pairingFallbackNote('no-custody', 'macos')!);
    expect(within(panel).queryByRole('button', { name: 'Get a pairing code' })).not.toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('radio', { name: 'Windows' }));
    expect(await within(panel).findByRole('button', { name: 'Get a pairing code' })).toBeInTheDocument();
    expect(reservationPosts()).toHaveLength(0);
  });
});


describe('D-63 (E1469) + V-220: CLI-created pairing codes appear in My connections with per-reservation approval', () => {
  it('lists CLI-created awaiting_approval reservations with their own three words and Approve/Deny actions', async () => {
    const reservations = [
      {
        id: 'res-cli-1',
        connectorPrincipalId: HARNESS_ID,
        state: 'awaiting_approval',
        scopes: EXPECTED,
        transport: 'any',
        createdAt: '2099-01-01T00:00:00Z',
        expiresAt: '2099-01-01T00:10:00Z',
        claimedAt: '2099-01-01T00:01:00Z',
        deviceName: 'TOLSTER-LINUX',
        deviceOs: 'linux',
        clientVersion: '1.9.0',
        phrase: 'cobalt cedar ridge',
        approvedAt: null,
        usedAt: null,
        usedByDevice: null,
        cancelledAt: null,
        cancelReason: null,
        statusMessage: 'waiting for your approval from TOLSTER-LINUX',
      },
      {
        id: 'res-cli-2',
        connectorPrincipalId: HARNESS_ID,
        state: 'awaiting_approval',
        scopes: EXPECTED,
        transport: 'any',
        createdAt: '2099-01-01T00:02:00Z',
        expiresAt: '2099-01-01T00:12:00Z',
        claimedAt: '2099-01-01T00:03:00Z',
        deviceName: 'MAC-STUDIO',
        deviceOs: 'darwin',
        clientVersion: '1.9.0',
        phrase: 'silver harbor pine',
        approvedAt: null,
        usedAt: null,
        usedByDevice: null,
        cancelledAt: null,
        cancelReason: null,
        statusMessage: 'waiting for your approval from MAC-STUDIO',
      },
    ];
    arm({ reservations });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
    await userEvent.click(within(rowOf('Laptop')).getByRole('button', { name: 'Pair a computer' }));

    const list = await screen.findByTestId('pairing-reservations-list');
    const row1 = within(list).getByTestId('pairing-reservation-res-cli-1');
    const row2 = within(list).getByTestId('pairing-reservation-res-cli-2');
    expect(within(row1).getByTestId('pairing-phrase-res-cli-1')).toHaveTextContent('cobalt cedar ridge');
    expect(row1).not.toHaveTextContent('silver harbor pine');
    expect(within(row2).getByTestId('pairing-phrase-res-cli-2')).toHaveTextContent('silver harbor pine');
    expect(row2).not.toHaveTextContent('cobalt cedar ridge');

    await userEvent.click(within(row1).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith(`/connectors/${HARNESS_ID}/pairing/res-cli-1/approve`))).toBe(true));
    expect(CREDENTIAL_TOKEN_PATTERN.test(document.body.textContent ?? '')).toBe(false);
  });

  it('V-220 N2: surfaces a cap note when 25 reservations are returned', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: `res-cap-${i}`,
      connectorPrincipalId: HARNESS_ID,
      state: 'used',
      scopes: EXPECTED,
      transport: 'any',
      createdAt: '2099-01-01T00:00:00Z',
      expiresAt: '2099-01-01T00:10:00Z',
      claimedAt: null,
      deviceName: `PC-${i}`,
      deviceOs: 'win32',
      clientVersion: '1.9.0',
      phrase: null,
      approvedAt: null,
      usedAt: '2099-01-01T00:01:00Z',
      usedByDevice: `PC-${i}`,
      cancelledAt: null,
      cancelReason: null,
      statusMessage: null,
    }));
    arm({ reservations: many });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Laptop', level: 2 })).toBeInTheDocument());
    await userEvent.click(within(rowOf('Laptop')).getByRole('button', { name: 'Pair a computer' }));
    expect(await screen.findByTestId('pairing-reservations-cap')).toHaveTextContent('Showing the 25 most recent pairing codes.');
  });
});
