/*
 * My connections (card 653be44f; owner design record 99d6b0ad §3.1).
 *
 * The load-bearing claims, and why each is here rather than left to the eye:
 *
 *  - OWN CHAIN ONLY. The page is pinned to the routes that cannot be aimed
 *    elsewhere. The assertion is over the URLs it actually requests, so a
 *    future edit that reaches for `GET /principals` (the whole directory) or
 *    for another person's id fails here rather than in production.
 *  - RE-SHOWN, NOT RE-REVEALED. Re-opening Setup renders the server's
 *    placeholder. A credential-shaped string appearing in that pane would mean
 *    the one-time pack had been stored somewhere it must not be.
 *  - The status word a row shows is the ENUMERATED state, and a disabled
 *    Connector says "disabled" even while it holds a live credential.
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage, rowStateOf } from './MyConnectionsPage';
import {
  CONNECTION_TEMPLATES, CREDENTIAL_TOKEN_PATTERN, Connection,
  REGENERATE_ADMIN_ONLY, kindLabelForDescription, mayRegenerateCredential,
  templateForDescription,
} from '../types/connections';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../components/access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken, onCancel }: {
    action: string; targetId: string; onToken: (token: string) => void; onCancel: () => void;
  }) => <div role="dialog" aria-label="Confirm edit">
    <span>{action}:{targetId}</span>
    <button onClick={() => onToken('single-use')}>Confirm edit</button>
    <button onClick={onCancel}>Cancel edit</button>
  </div>,
}));

const CONNECTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const INSTRUCTIONS = {
  boardEndpoint: 'https://board.example/api',
  bootstrapLine: 'You have a RelayHall board at https://board.example/api.',
  bootstrapPrompt: 'Connect to the RelayHall MCP server at https://board.example/api/mcp using the token in your secure store.',
  mcpConfig: {
    claudeCode: { mcpServers: { relayhall: { headers: { Authorization: 'Bearer <paste your connection credential here>' } } } },
    codex: '[mcp_servers.relayhall]',
    generic: { transport: 'streamable-http' },
  },
  cliEnv: ['export RELAYHALL_TOKEN=<paste your connection credential here>'],
  previewPath: '/principals/me/effective-access',
  credentialPlaceholder: '<paste your connection credential here>',
};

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
  credentials: [{
    id: 'cred-1', keyId: 'rh_dev_public', label: 'Laptop', scopes: ['tasks:read', 'tasks:write'],
    transport: 'mcp', createdAt: null, expiresAt: null, revokedAt: null,
    lastUsedAt: new Date(Date.now() - 120_000).toISOString(), graceUntil: null,
    revealCount: 0, revealable: true, state: 'live',
  }],
  agents: [{
    id: 'agent-1', handle: 'agent-task-1', displayName: null, status: 'active',
    lastSeenAt: null, boundTaskId: '77777777-7777-4777-8777-777777777777',
    mintedUnderWarrantId: null, terminatedAt: null, credentials: [],
  }],
};

const multiLive = (mcpScopes = ['tasks:read']): Connection => ({
  ...CONNECTION,
  credentials: [
    { ...CONNECTION.credentials[0], id: 'api-credential', keyId: 'api-public',
      label: 'Laptop API', transport: 'api', scopes: ['services:read'] },
    { ...CONNECTION.credentials[0], id: 'mcp-credential', keyId: 'mcp-public',
      label: 'Laptop MCP', transport: 'mcp', scopes: mcpScopes },
  ],
});
const ownerMe = { ok: true, status: 200, json: async () => ({ success: true,
  principal: { id: 'me', handle: 'ada', role: 'user' },
  scopes: ['tasks:read', 'tasks:write', 'services:read'],
  delegableScopes: ['tasks:read', 'tasks:write', 'services:read'] }) };

const arm = (connections: Connection[], overrides: Record<string, unknown> = {}) => {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    for (const [suffix, response] of Object.entries(overrides)) {
      if (target.endsWith(suffix)) return response as Response;
    }
    if (target.endsWith('/principals/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'user' }, scopes: ['tasks:read', 'tasks:write'] }) };
    }
    if (target.endsWith('/principals/me/connectors')) {
      return { ok: true, status: 200, json: async () => ({ success: true, connectors: connections, instructions: INSTRUCTIONS,
        mayLoosenCredentialTransport: false }) };
    }
    if (target.endsWith('/warrants')) {
      return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) };
    }
    if (target.endsWith(`/principals/${CONNECTOR_ID}/grants`)) {
      return { ok: true, status: 200, json: async () => ({ success: true, grants: [] }) };
    }
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ success: true }) };
    throw new Error(`unexpected fetch: ${target}`);
  });
};

const renderPage = () => render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);

beforeEach(() => {
  fetchMock.mockReset();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
});
afterEach(cleanup);

describe('My connections', () => {
  it('offers the day-one flow when the person has none', async () => {
    arm([]);
    renderPage();
    await waitFor(() => expect(screen.getByText('No connections yet.')).toBeInTheDocument());
    expect(screen.getAllByRole('button', { name: /Connect your agent|Connect an agent/ }).length).toBeGreaterThan(0);
  });

  it('lists a connection with its name, kind label, state and last use', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    // The kind label comes back through the SAME template table the wizard
    // wrote from — not from a pattern over the description.
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText('live')).toBeInTheDocument();
    expect(screen.getByText(/Connection last seen/)).toBeInTheDocument();
  });

  it('READS ONLY ITS OWN CHAIN: every request is a route that cannot be pointed at another person', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await waitFor(() => expect(screen.getByText('Scopes on this credential')).toBeInTheDocument());

    const urls = fetchMock.mock.calls.map(([url]: any[]) => String(url));
    // The whole-directory listing is never used here.
    expect(urls.some((u) => /\/principals$/.test(u))).toBe(false);
    // The only id in any URL is the caller's OWN Connector, which came from the
    // own-chain read itself — never an id this page chose.
    for (const url of urls) {
      const match = url.match(/\/principals\/([^/?]+)/);
      if (!match) continue;
      expect(['me', CONNECTOR_ID]).toContain(match[1]);
    }
    // Direct object grants dump is replaced by the Access Map link; never fetches /grants.
    expect(urls.some((u) => u.endsWith('/grants'))).toBe(false);
    expect(screen.getByRole('link', { name: /Inspect in Access Map/ })).toHaveAttribute(
      'href',
      `/admin/access-map?centre=connector%3A${CONNECTOR_ID}`,
    );
  });

  it('RE-SHOWS the instructions around the placeholder — never a credential', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Setup/ }));
    expect(screen.getByRole('tablist', { name: 'Setup options' })).toBeInTheDocument();
    expect(screen.getByTestId('wizard-tab-bootstrap')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('setup-bootstrap-prompt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /3\. Manual advanced configuration/ }));
    await waitFor(() => {
      expect(screen.getByText('Paste this into your agent and let it configure itself.')).toBeInTheDocument();
    });
    expect(screen.getByText(/The credential is not: it was displayed once/)).toBeInTheDocument();
    const shown = document.body.textContent || '';
    expect(shown).toContain('<paste your connection credential here>');
    expect(shown).not.toMatch(CREDENTIAL_TOKEN_PATTERN);
    // The control can FIRE: the same pattern matches a real-shaped token, and
    // the public key id this page DOES show is not one.
    expect(CREDENTIAL_TOKEN_PATTERN.test('rh_dev_ab12cd34ef56.SECRETVALUE0000000000')).toBe(true);
    // ...and the public key id, which names a credential without being one,
    // is not matched by it either.
    expect(CREDENTIAL_TOKEN_PATTERN.test('rh_dev_public')).toBe(false);
    // And the one-time warning of step 3 is NOT shown here: it would be false.
    expect(screen.queryByText(/shown once and is never stored on the board/)).not.toBeInTheDocument();
  });

  it('a harness-made connection re-shows its install line, and never a token block (E462 S1)', async () => {
    // CONNECTION was made from the Claude Code template, a harness template.
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Setup/ }));
    await userEvent.click(screen.getByRole('tab', { name: /2\. Step-by-step & Download/ }));
    const line = await screen.findByTestId('install-line');
    expect(line.textContent).toBe('relayhall connector install --harness claude-code --board https://board.example');
    // The token was shown once at creation; this page has no copy of it.
    expect(screen.queryByTestId('installer-token')).not.toBeInTheDocument();
    expect(screen.getByText(/The token was shown once, when the connection was made/)).toBeInTheDocument();
  });

  it('CONTROL: a connection made from an ordinary template shows no install line', async () => {
    const generic = CONNECTION_TEMPLATES.find((template) => template.key === 'generic-mcp')!;
    arm([{ ...CONNECTION, service: { ...CONNECTION.service, description: generic.registrationText } }]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Setup/ }));
    await userEvent.click(screen.getByRole('tab', { name: /2\. Step-by-step & Download/ }));
    expect(screen.queryByTestId('install-line')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /3\. Manual advanced configuration/ }));
    await waitFor(() => {
      expect(screen.getByText('Paste this into your agent and let it configure itself.')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('install-line')).not.toBeInTheDocument();
  });

  it('the Advanced tab shows the credential authority, its transport pin and the agents beneath', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await waitFor(() => expect(screen.getByText('Scopes on this credential')).toBeInTheDocument());
    expect(screen.getByText(/refused on every REST route/)).toBeInTheDocument();
    expect(screen.getByText('Agents minted beneath it')).toBeInTheDocument();
    expect(screen.getByText('agent-task-1')).toBeInTheDocument();
    expect(screen.getByText(/bound to task 77777777/)).toBeInTheDocument();
    // §7.3 is stated where a person would otherwise expect an editable field.
    expect(screen.getByText(/Edit this credential in place/)).toBeInTheDocument();
  });

  it('revoking asks first, then revokes the credential through the self-service route, with a reason', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke this credential' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Revoke this credential' }));
    expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).endsWith('/revoke'))).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Yes, revoke this credential' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).endsWith('/credentials/cred-1/revoke'))).toBe(true));
    const call = fetchMock.mock.calls.find(([url]: any[]) => String(url).endsWith('/credentials/cred-1/revoke'))!;
    const body = JSON.parse(String((call[1] as RequestInit).body));
    expect(body.reason).toBe('revoked by its owner from My connections');
    await waitFor(() => expect(screen.getByText(/Calls using that credential are refused; other credentials on the connection are unchanged/)).toBeInTheDocument());
  });

  it('regeneration is offered but refused to a non-root session, with the reason said plainly', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Regenerate credential/ })).toBeInTheDocument());
    // Bound to the SHARED predicate and its reason string, not to a literal:
    // the control, the wizard's recovery sentence and this assertion now read
    // from one place, which is what stops them drifting apart again (P3-R2).
    const MEMBER_SCOPES = ['tasks:read', 'tasks:write'];
    expect(mayRegenerateCredential(MEMBER_SCOPES)).toBe(false);
    const button = screen.getByRole('button', { name: /Regenerate credential/ });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', REGENERATE_ADMIN_ONLY);
    expect(screen.getByText(new RegExp(REGENERATE_ADMIN_ONLY))).toBeInTheDocument();
    expect(screen.getByText(/connecting a new agent and revoking this credential/)).toBeInTheDocument();
    // And it is never attempted: a disabled control must not fire the call.
    expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).includes('/rotate'))).toBe(false);
  });

  it('says nothing about connections when the substrate is unmigrated, and offers no create', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me' }, scopes: [] }) };
      }
      return { ok: false, status: 503, json: async () => ({}) };
    });
    renderPage();
    await waitFor(() => expect(screen.getByText(/identity substrate/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Connect/ })).not.toBeInTheDocument();
  });
});

describe('Advanced chain disclosure and credential context', () => {
  const response = (data: unknown, status = 200) => ({
    ok: status >= 200 && status < 300, status, json: async () => data,
  } as Response);
  const root = response({ success: true, principal: { id: 'me', handle: 'ada', role: 'admin' }, scopes: ['root', 'tasks:read'] });

  it('does not call loading or failed warrant chain details empty and never fetches /grants', async () => {
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    arm([CONNECTION], { '/warrants': pending });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(screen.getByText('Loading warrants…')).toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).endsWith('/grants'))).toBe(false);
    expect(screen.getByRole('link', { name: /Inspect in Access Map/ })).toHaveAttribute(
      'href',
      `/admin/access-map?centre=connector%3A${CONNECTOR_ID}`,
    );
    await act(async () => { release(response({ success: true, warrants: [] })); });
    expect(await screen.findByText('This connection holds no warrant.')).toBeInTheDocument();
  });

  it('links to Access Map without calling /principals/:id/grants even for root sessions', async () => {
    arm([CONNECTION], { '/principals/me': root });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('This connection holds no warrant.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).endsWith(`/principals/${CONNECTOR_ID}/grants`))).toBe(false);
    expect(screen.getByRole('link', { name: /Inspect in Access Map/ })).toHaveAttribute(
      'href',
      `/admin/access-map?centre=connector%3A${CONNECTOR_ID}`,
    );
  });

  it('shows only this connection’s loaded warrants with active summary and Inspect in Access Map handoff', async () => {
    arm([CONNECTION], {
      '/principals/me': root,
      '/warrants': response({ success: true, warrants: [
        { id: 'w1', holderPrincipalId: CONNECTOR_ID, name: 'Task warrant', status: 'active' },
        { id: 'w2', holderPrincipalId: 'foreign', name: 'Foreign warrant', status: 'active' },
      ] }),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('Task warrant')).toBeInTheDocument();
    expect(screen.getByText(/Active warrants:/)).toBeInTheDocument();
    expect(screen.queryByText('Foreign warrant')).not.toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
  });

  it('does not treat a failure envelope with rows as a loaded empty result', async () => {
    arm([CONNECTION], {
      '/principals/me': root,
      '/warrants': response({ success: false, warrants: [] }),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('The board returned an incomplete warrant response.')).toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
  });

  it('keeps permission refusals distinct from loaded empty results', async () => {
    arm([CONNECTION], {
      '/principals/me': root,
      '/warrants': response({}, 403),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('The board did not disclose warrants to this session.')).toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
  });

  it('keeps malformed successful responses and network failures unknown, then permits retry', async () => {
    arm([CONNECTION], {
      '/principals/me': root,
      '/warrants': response({ success: true, warrants: {} }),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('The board returned an incomplete warrant response.')).toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
    const previous = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/warrants')) throw new Error('offline');
      return previous(url, init);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh details' }));
    expect(await screen.findByText('Could not read warrants from the board.')).toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
  });

  it('ignores an older chain response after a newer refresh completes', async () => {
    let release!: (value: Response) => void;
    const stale = new Promise<Response>((resolve) => { release = resolve; });
    arm([CONNECTION]);
    const previous = fetchMock.getMockImplementation()!;
    let warrantCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/warrants')) {
        warrantCalls += 1;
        return warrantCalls === 1 ? stale : response({ success: true, warrants: [{ id: 'new', holderPrincipalId: CONNECTOR_ID, name: 'Current warrant', status: 'active' }] });
      }
      return previous(url, init);
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    await waitFor(() => expect(warrantCalls).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh details' }));
    expect(await screen.findByText('Current warrant')).toBeInTheDocument();
    await act(async () => { release(response({ success: true, warrants: [] })); });
    expect(screen.getByText('Current warrant')).toBeInTheDocument();
    expect(screen.queryByText('This connection holds no warrant.')).not.toBeInTheDocument();
  });

  it('names the selected credential without calling its scopes the connection authority or its use the connection activity', async () => {
    const nineteenHoursAgo = new Date(Date.now() - 19 * 3600_000).toISOString();
    const twoCredentials: Connection = { ...CONNECTION,
      credentials: [
        { ...CONNECTION.credentials[0], lastUsedAt: nineteenHoursAgo },
        { ...CONNECTION.credentials[0], id: 'cred-2', keyId: 'rh_dev_other', label: 'Other', scopes: ['services:read'], transport: 'api', state: 'live' },
      ],
    };
    arm([twoCredentials]);
    renderPage();
    expect(await screen.findByText(/Connection last seen/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    // Two credentials: the picker starts on nothing, so the shown credential is a choice.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Credential to edit' }), 'cred-1');
    expect(screen.getByRole('heading', { name: 'Scopes on this credential' })).toBeInTheDocument();
    expect(screen.getByText('rh_dev_public')).toBeInTheDocument();
    expect(screen.getByText(/one of 2 credentials/)).toBeInTheDocument();
    expect(screen.getByText(/not the connection’s effective authority/)).toBeInTheDocument();
    expect(screen.getByText('Credential last used').nextElementSibling).toHaveTextContent('19 h ago');
    expect(screen.getByText(/mcp — accepted through the MCP endpoint/)).toBeInTheDocument();
    expect(screen.queryByText('What it can do')).not.toBeInTheDocument();
  });

  it('does not invent a transport, expiry, or scopes when a connection has no credential', async () => {
    arm([{ ...CONNECTION, credentials: [] }]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(screen.getByText('No credential is available for this connection.')).toBeInTheDocument();
    expect(screen.getByText('No credential transport pin is available.')).toBeInTheDocument();
    expect(screen.queryByText(/this credential works through/)).not.toBeInTheDocument();
  });
});

// Card ff410dc4 (SQ-4): disabled rows sat beside active ones. A connection
// that can no longer act folds into one collapsed section with a count, and
// stays readable there; a live one, or one still without a credential, stays
// in the list.
describe('non-active connections fold', () => {
  it('folds a disabled Connector and a revoked credential, and keeps the live and the new one listed', async () => {
    const at = (n: string) => `${n}${CONNECTOR_ID.slice(1)}`;
    const disabled: Connection = { ...CONNECTION, principalId: at('1'), handle: 'old-laptop', status: 'disabled',
      service: { ...CONNECTION.service, id: 's2', name: 'Old laptop' } };
    const revoked: Connection = { ...CONNECTION, principalId: at('2'), handle: 'old-desktop',
      service: { ...CONNECTION.service, id: 's3', name: 'Old desktop' },
      credentials: [{ ...CONNECTION.credentials[0], id: 'cred-r', state: 'revoked', revokedAt: '2026-10-01T00:00:00.000Z' }] };
    const fresh: Connection = { ...CONNECTION, principalId: at('3'), handle: 'new-box',
      service: { ...CONNECTION.service, id: 's4', name: 'New box' }, credentials: [] };
    arm([CONNECTION, disabled, revoked, fresh]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    const summary = screen.getByText('Non-active connections (2)');
    const details = summary.closest('details') as HTMLElement;
    expect(details).not.toHaveAttribute('open');
    expect(within(details).getByText('Old laptop')).toBeInTheDocument();
    expect(within(details).getByText('Old desktop')).toBeInTheDocument();
    expect(within(details).queryByText('Laptop')).not.toBeInTheDocument();
    expect(within(details).queryByText('New box')).not.toBeInTheDocument();
    expect(screen.getByText('New box').closest('details')).toBeNull();
  });

  it('shows no folded section when every connection can act', async () => {
    arm([CONNECTION]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    expect(screen.queryByText(/Non-active connections/)).not.toBeInTheDocument();
  });
});

describe('rowStateOf', () => {
  const base = { ...CONNECTION };

  it('reports the live credential of an active Connector', () => {
    expect(rowStateOf(base)).toBe('live');
  });

  it('a DISABLED Connector reads as disabled even while it holds a live credential', () => {
    // The kill switch refuses every credential the principal holds, so the
    // credential's own word would be true but misleading.
    expect(rowStateOf({ ...base, status: 'disabled' })).toBe('disabled');
  });

  it('a Connector with no credential is "none", not "expired"', () => {
    expect(rowStateOf({ ...base, credentials: [] })).toBe('none');
  });

  it('a revoked credential is what the row says when nothing is live', () => {
    expect(rowStateOf({
      ...base,
      credentials: [{ ...base.credentials[0], state: 'revoked' }],
    })).toBe('revoked');
  });
});

describe('the kind label', () => {
  it('a description that CONTAINS a registration text is still not a match — exact, not substring', async () => {
    // The gap this closes was found by the author's own mutation drill:
    // changing `registrationText === description` to `description.includes(...)`
    // left every test green, because the only negative fixture did not contain
    // a registration text either. A control that cannot tell the two
    // implementations apart is not a control for the claim being made.
    const embedded = `Migrated 2026-01-01. ${CONNECTION_TEMPLATES[0].registrationText} Do not edit.`;
    expect(embedded).toContain(CONNECTION_TEMPLATES[0].registrationText);
    expect(templateForDescription(embedded)).toBeNull();
    expect(kindLabelForDescription(embedded)).toBe('Connector');
    // ...and the exact text still matches, so the control is not vacuous the
    // other way either.
    expect(templateForDescription(CONNECTION_TEMPLATES[0].registrationText)?.key)
      .toBe(CONNECTION_TEMPLATES[0].key);

    arm([{ ...CONNECTION, service: { ...CONNECTION.service, description: embedded } }]);
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Laptop' })).toBeInTheDocument());
    const row = screen.getByRole('heading', { level: 2, name: 'Laptop' }).closest('li')!;
    expect(within(row).getByText('Connector')).toBeInTheDocument();
  });

  it('falls back to the ratified object word for a row this table does not know', async () => {
    arm([{ ...CONNECTION, service: { ...CONNECTION.service, description: 'hand-registered by an operator' } }]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    const row = screen.getByRole('heading', { level: 2, name: 'Laptop' }).closest('li')!;
    expect(within(row).getByText('Connector')).toBeInTheDocument();
  });
});

it('lets an account owner explicitly appoint and revoke Main without replacing credentials, and discloses scopes recorded at issue without the retired limits copy (?3.6, Leftover 3)', async () => {
  arm([{
    ...CONNECTION,
    credentials: [{
      ...CONNECTION.credentials[0],
      scopeSource: 'account-role',
      effectiveScopes: ['tasks:read', 'tasks:write', 'reports:read'],
      narrowedScopes: ['services:write'],
    }],
  }]);
  renderPage();
  await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Appoint as Main' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) =>
    String(url).endsWith('/owner-control') && JSON.parse(init.body).enabled === true)).toBe(true));
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/rotate'))).toBe(false);
  expect(await screen.findByText(/Main appointed\. MCP credentials derive your Account role; other credentials stay at their scopes recorded at issue unless lifted\./)).toBeInTheDocument();
  expect(screen.queryByText(/for your owned resources/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/Existing credential limits still apply/i)).not.toBeInTheDocument();
  expect(screen.getByText(/Scopes recorded at issue:/)).toBeInTheDocument();
  expect(screen.getByText(/Authority source:/)).toBeInTheDocument();
  expect(screen.getByText('account-role')).toBeInTheDocument();
  expect(screen.getByText(/narrowed: services:write/)).toBeInTheDocument();
});
it('shows an existing Main appointment, states per-key Main reach and re-appointment rule (E717), and surfaces a refused revocation', async () => {
  arm([{...CONNECTION, ownerControl:true}], {'/owner-control': {
    ok:false,status:403,json:async()=>({error:'The owning account must make this change'}),
  }});
  renderPage();
  await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
  expect(await screen.findByText(/Credentials on this Main connector:/)).toBeInTheDocument();
  expect(screen.getByText(/Re-appointing as Main seeds non-MCP credentials again, so an earlier lift on a non-MCP credential must be repeated/)).toBeInTheDocument();
  await userEvent.click(await screen.findByRole('button', {name:'Remove Main appointment'}));
  expect(await screen.findByText('The owning account must make this change')).toBeInTheDocument();
});

it('E705 / d19: Appoint as Main runs the step-up flow when challenged with STEP_UP_REQUIRED and retries with stepUpToken', async () => {
  let ownerControlCalls = 0;
  arm([CONNECTION], {
    '/auth/step-up/methods': { ok: true, status: 200, json: async () => ({ methods: ['password'] }) },
    '/auth/step-up': { ok: true, status: 200, json: async () => ({ stepUpToken: 'rhsu_owner_control_token' }) },
  });
  const baseImpl = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/owner-control')) {
      ownerControlCalls += 1;
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      if (!parsed.stepUpToken) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            code: 'STEP_UP_REQUIRED',
            message: 'Step-up required',
            stepUp: {
              error: 'insufficient_user_authentication',
              action: 'principal.owner_control',
              targetId: CONNECTION.principalId,
              max_age: 0,
              methods: ['password'],
            },
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connectorId: CONNECTION.principalId,
          ownerControlAccountId: '00000000-0000-0000-0000-000000000001',
        }),
      } as Response;
    }
    return baseImpl(input, init);
  });
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Advanced' }));
  await user.click(await screen.findByRole('button', { name: 'Appoint as Main' }));
  const dialog = await screen.findByRole('dialog', { name: 'Confirm edit' });
  expect(within(dialog).getByText(`principal.owner_control:${CONNECTION.principalId}`)).toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: 'Confirm edit' }));
  await waitFor(() => expect(ownerControlCalls).toBe(2));
  const secondCall = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/owner-control'))[1];
  expect(JSON.parse(String(secondCall[1]?.body))).toMatchObject({
    enabled: true,
    stepUpToken: 'single-use',
  });
});

it('S5 / d10 (E199, E200, E714): OAUTH_MAIN_TRANSITION_REQUIRED opens the OAuth Main transition review and approves with step-up bound to principal.oauth_main_transition', async () => {
  let transitionPosts = 0;
  arm([CONNECTION]);
  const baseImpl = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/owner-control') && init?.method === 'POST') {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          code: 'OAUTH_MAIN_TRANSITION_REQUIRED',
          message: 'An OAuth-provisioned Connector requires the OAuth Main transition review before it can derive from your Account',
        }),
      } as Response;
    }
    if (url.endsWith('/owner-control/oauth-transition') && (!init?.method || init.method === 'GET')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connectorId: CONNECTION.principalId,
          clientId: 'https://claude.example/client.json',
          client: {
            clientId: 'https://claude.example/client.json',
            clientName: 'Claude Code OAuth',
            clientUri: 'https://claude.example/client.json',
          },
          accountPrincipalId: '00000000-0000-0000-0000-000000000001',
          accountRole: 'user',
          account: {
            id: '00000000-0000-0000-0000-000000000001',
            handle: 'alice',
            displayName: 'Alice',
            role: 'user',
          },
          liveCredentials: [
            {
              id: CONNECTION.credentials[0].id,
              keyId: CONNECTION.credentials[0].keyId,
              label: 'oauth:https://claude.example/client.json',
              transport: 'mcp',
              scopes: ['tasks:read'],
              narrowedScopes: [],
              resultingScopes: ['tasks:read', 'tasks:write', 'projects:read'],
            },
          ],
          consentScopes: ['tasks:read'],
          narrowedScopes: [],
          resultingScopes: ['tasks:read', 'tasks:write', 'projects:read'],
          roleReach: 'agent',
          objectReach: 'parent',
          transport: 'mcp',
          reviewToken: 'rhot_test_review_token_123',
        }),
      } as Response;
    }
    if (url.endsWith('/owner-control/oauth-transition') && init?.method === 'POST') {
      transitionPosts += 1;
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      if (!parsed.stepUpToken) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            code: 'STEP_UP_REQUIRED',
            message: 'Step-up required',
            stepUp: {
              error: 'insufficient_user_authentication',
              action: 'principal.oauth_main_transition',
              targetId: CONNECTION.principalId,
              max_age: 0,
              methods: ['password'],
            },
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connectorId: CONNECTION.principalId,
          ownerControlAccountId: '00000000-0000-0000-0000-000000000001',
        }),
      } as Response;
    }
    return baseImpl(input, init);
  });

  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Advanced' }));
  await user.click(await screen.findByRole('button', { name: 'Appoint as Main' }));

  expect(await screen.findByRole('heading', { name: 'Review OAuth Main transition' })).toBeInTheDocument();
  expect(screen.getByText(/Claude Code OAuth/)).toBeInTheDocument();
  expect(screen.getByText(/tasks:read, tasks:write, projects:read/)).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Approve OAuth Main transition' }));
  const dialog = await screen.findByRole('dialog', { name: 'Confirm edit' });
  expect(within(dialog).getByText(`principal.oauth_main_transition:${CONNECTION.principalId}`)).toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: 'Confirm edit' }));

  await waitFor(() => expect(transitionPosts).toBe(2));
  const secondPost = fetchMock.mock.calls.filter(
    ([url, init]) => String(url).endsWith('/owner-control/oauth-transition') && init?.method === 'POST'
  )[1];
  expect(JSON.parse(String(secondPost[1]?.body))).toMatchObject({
    reviewToken: 'rhot_test_review_token_123',
    reason: 'Reviewed and approved OAuth Main transition in My connections',
    stepUpToken: 'single-use',
  });
  expect(await screen.findByText(/OAuth Main transition approved/)).toBeInTheDocument();
});

describe('connection permissions entry and live agents', () => {
  it('E1519: keeps the multi-credential choice in Advanced Credentials (never floating in Setup)', async () => {
    arm([multiLive()], { '/principals/me': ownerMe });
    const user = userEvent.setup();
    const { container } = renderPage();
    await user.click(await screen.findByRole('button', { name: 'Setup' }));
    expect(screen.getByRole('tablist', { name: 'Setup options' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Credential to edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit permissions' })).not.toBeInTheDocument();
    const violations = async () => (await axe.run(container, {
      rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'],
    })).violations.map(({ id }) => id);
    expect(await violations()).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    const selector = screen.getByRole('combobox', { name: 'Credential to edit' });
    // Several credentials: the picker starts on no pick inside Credentials & Technical Setup.
    expect(selector).toHaveValue('');
    await user.selectOptions(selector, 'api-credential');
    expect(selector).toHaveValue('api-credential');
    expect(await violations()).toEqual([]);
  });
  it('edits the expressly selected live MCP credential in Advanced, with exact-ID step-up', async () => {
    arm([multiLive()], {
      '/principals/me': ownerMe,
      '/credentials/mcp-credential': { ok: true, status: 200, json: async () => ({ success: true }) },
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    const selector = screen.getByRole('combobox', { name: 'Credential to edit' });
    expect(selector).toHaveValue('');
    expect(within(selector).getByRole('option', { name: /Laptop MCP · mcp · live · mcp-credential/ })).toBeInTheDocument();
    await user.selectOptions(selector, 'mcp-credential');
    expect(screen.getByText('mcp-public')).toBeInTheDocument();
    expect(screen.getByText(/mcp — accepted through the MCP endpoint/)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'tasks:write' }));
    await user.click(screen.getByRole('button', { name: 'Save permissions' }));
    expect(screen.getByRole('dialog', { name: 'Confirm edit' })).toHaveTextContent('credential.edit:mcp-credential');
    await user.click(screen.getByRole('button', { name: 'Confirm edit' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/credentials/mcp-credential') && init?.method === 'PATCH')).toBe(true));
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/credentials/api-credential') && init?.method === 'PATCH')).toBe(false);
  });
  it('discards dirty edits on selection change and locks the choice during step-up', async () => {
    arm([multiLive()], { '/principals/me': ownerMe });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    const selector = screen.getByRole('combobox', { name: 'Credential to edit' });
    await user.selectOptions(selector, 'mcp-credential');
    await user.click(screen.getByRole('checkbox', { name: 'tasks:write' }));
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeEnabled();
    await user.selectOptions(selector, 'api-credential');
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'tasks:write' })).not.toBeChecked();
    await user.selectOptions(selector, 'mcp-credential');
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'tasks:write' }));
    await user.click(screen.getByRole('button', { name: 'Save permissions' }));
    // The lock reaches the page through the editor's effect (onLockedChange),
    // a render after the click's own: wait for that state, never for time.
    await waitFor(() => {
      expect(selector).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Setup' })).toBeDisabled();
    });
    expect(screen.getByRole('dialog', { name: 'Confirm edit' })).toHaveTextContent('credential.edit:mcp-credential');
    await user.click(screen.getByRole('button', { name: 'Cancel edit' }));
    await waitFor(() => expect(selector).toBeEnabled());
    await user.selectOptions(selector, 'api-credential');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });
  it('keeps the selected UUID fixed while a save is pending', async () => {
    let complete!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { complete = resolve; });
    arm([multiLive(['tasks:read', 'tasks:write'])], {
      '/principals/me': ownerMe,
      '/credentials/mcp-credential': pending,
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    const selector = screen.getByRole('combobox', { name: 'Credential to edit' });
    await user.selectOptions(selector, 'mcp-credential');
    await user.click(screen.getByRole('checkbox', { name: 'tasks:write' }));
    await user.click(screen.getByRole('button', { name: 'Save permissions' }));
    // The pending lock reaches the page through the editor's effect: wait for
    // the locked state itself. The save cannot finish before `complete` below,
    // so the lock this waits for is the pending one.
    await waitFor(() => {
      expect(selector).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Advanced' })).toBeDisabled();
    });
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/credentials/mcp-credential') && init?.method === 'PATCH')).toBe(true);
    await act(async () => { complete({ ok: true, status: 200, json: async () => ({ success: true }) } as Response); });
    await waitFor(() => expect(selector).toBeEnabled());
    expect(selector).toHaveValue('mcp-credential');
  });
  it('does not retarget the editor when its selected credential is revoked or removed on refresh', async () => {
    const initial = multiLive();
    let current = [initial];
    arm(current, { '/principals/me': ownerMe,
      '/principals/me/connectors': { ok: true, status: 200, json: async () => ({ success: true,
        connectors: current, instructions: INSTRUCTIONS, mayLoosenCredentialTransport: false }) },
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    const selector = screen.getByRole('combobox', { name: 'Credential to edit' });
    await user.selectOptions(selector, 'mcp-credential');
    current = [{ ...initial, credentials: [initial.credentials[0],
      { ...initial.credentials[1], state: 'revoked', revokedAt: new Date().toISOString() }] }];
    await user.click(screen.getByRole('button', { name: 'Appoint as Main' }));
    await waitFor(() => expect(screen.getByText(/state revoked/)).toBeInTheDocument());
    expect(selector).toHaveValue('mcp-credential');
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeDisabled();
    current = [{ ...initial, credentials: [initial.credentials[0]] }];
    await user.click(screen.getByRole('button', { name: 'Appoint as Main' }));
    await waitFor(() => expect(screen.getByText(/previously selected credential is no longer available/)).toBeInTheDocument());
    expect(selector).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Save permissions' })).not.toBeInTheDocument();
    await user.selectOptions(selector, 'api-credential');
    expect(screen.getByText('api-public')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeDisabled();
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).includes('/credentials/') && init?.method === 'PATCH')).toBe(false);
  });
  it('does not offer an ordinary owner looser transport choices for an MCP-pinned credential', async () => {
    arm([CONNECTION]); renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    const transport = screen.getByRole('combobox', { name: 'Credential transport' });
    expect(within(transport).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['mcp']);
    expect(screen.queryByRole('dialog', { name: /Confirm edit/ })).not.toBeInTheDocument();
  });
  it('offers looser transport choices only when the connector response verifies standing', async () => {
    arm([CONNECTION], { '/principals/me/connectors': {
      ok: true, status: 200, json: async () => ({ success: true, connectors: [CONNECTION], instructions: INSTRUCTIONS,
        mayLoosenCredentialTransport: true }),
    } });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    const transport = screen.getByRole('combobox', { name: 'Credential transport' });
    expect(within(transport).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['any', 'mcp', 'api']);
  });
  it('E1519: Setup opens the 3-option Connect Wizard guide with no dangling Edit permissions control', async () => {
    arm([CONNECTION]); renderPage(); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Setup' }));
    expect(screen.queryByRole('button', { name: 'Edit permissions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Credential to edit' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /1\. Bootstrap prompt/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /2\. Step-by-step & Download/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /3\. Manual advanced configuration/ })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(screen.getByText('Scopes on this credential')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Credential to edit' })).not.toBeInTheDocument();
  });
  it('revokes only the chosen live agent’s live and grace credentials', async () => {
    const agent = { ...CONNECTION.agents[0], credentials: [
      { ...CONNECTION.credentials[0], id: 'agent-live' },
      { ...CONNECTION.credentials[0], id: 'agent-grace', state: 'graced' as const },
    ] };
    arm([{ ...CONNECTION, agents: [agent] }]); renderPage(); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    await user.click(screen.getByRole('button', { name: 'Revoke agent credentials' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)).toEqual([
      '/api/credentials/agent-live/revoke', '/api/credentials/agent-grace/revoke',
    ]);
  });
});

describe('one composition for every connection (E803 item 1)', () => {
  it('lists each live key of a Main connection in its own block, with its scopes as scope chips', async () => {
    arm([{ ...multiLive(['tasks:read', 'reports:read']), ownerControl: true }]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    const block = (await screen.findByRole('heading', { level: 3, name: 'Credentials on this Main connector:' })).closest('section')!;
    expect(block).toHaveClass('conn-keys');
    const chips = within(block).getByRole('list', { name: 'Scopes recorded at issue on Laptop API' });
    const scopes = within(chips).getAllByRole('listitem');
    expect(scopes.map((chip) => chip.textContent)).toEqual(['services:read']);
    for (const chip of scopes) expect(chip).toHaveClass('axm-scope');
    expect(within(block).getByText('Derives your Account role in full unless narrowed.')).toBeInTheDocument();
  });

  it('shows the Advanced scope lists as scope chips too', async () => {
    arm([{ ...CONNECTION, credentials: [{ ...CONNECTION.credentials[0], scopeSource: 'account-role',
      effectiveScopes: ['tasks:read', 'reports:read'] }] }]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Advanced' }));
    const issued = screen.getByRole('list', { name: 'Scopes recorded at issue' });
    expect(within(issued).getAllByRole('listitem').map((chip) => chip.className)).toEqual(['axm-scope', 'axm-scope']);
    const effective = screen.getByRole('list', { name: 'Effective scopes' });
    expect(within(effective).getAllByRole('listitem').map((chip) => chip.textContent)).toEqual(['tasks:read', 'reports:read']);
  });

  it('lays every row out on one grid: the actions always take their own line', async () => {
    // jsdom applies no stylesheet, so the composition is pinned where it
    // lives. A wrapping flex row is what put a short name's buttons inline and
    // a long name's on a second line; a grid whose last track row holds the
    // actions alone cannot.
    const { readFileSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'MyConnectionsPage.css'), 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = (selector: string) => {
      const at = sheet.indexOf(`${selector} {`);
      expect(at, `${selector} is missing`).toBeGreaterThan(-1);
      return sheet.slice(at, sheet.indexOf('}', at));
    };
    const row = rule('.conn-item-row');
    expect(row).toMatch(/display:\s*grid/);
    expect(row).not.toMatch(/flex-wrap/);
    const areas = /grid-template-areas:\s*([^;]+);/.exec(row)![1].match(/"[^"]+"/g)!.map((line) => line.slice(1, -1).trim().split(/\s+/));
    expect(areas[areas.length - 1].every((cell) => cell === 'tools')).toBe(true);
    expect(areas.slice(0, -1).flat()).not.toContain('tools');
    // Every child a row renders is placed by area into a distinct cell, so no two siblings can stack.
    arm([{ ...CONNECTION, ownerControl: true }]);
    renderPage();
    const rowNode = (await screen.findByRole('heading', { level: 2, name: 'Laptop' })).closest('.conn-item-row')!;
    const areaOf = (cls: string): string | null => {
      const m = new RegExp(`(?:^|\\n)\\.(?:conn-item-row > \\.)?${cls} \\{[^}]*grid-area:\\s*([a-zA-Z0-9_-]+)\\s*;`).exec(sheet);
      return m ? m[1] : null;
    };
    const firstClasses: string[] = [];
    const assignedAreas: string[] = [];
    for (const child of Array.from(rowNode.children)) {
      const firstClass = child.classList[0];
      expect(firstClass).toBeTruthy();
      const area = areaOf(firstClass);
      expect(area, `.${firstClass} has no grid-area`).not.toBeNull();
      firstClasses.push(firstClass);
      assignedAreas.push(area!);
    }
    expect(new Set(firstClasses).size).toBe(firstClasses.length);
    expect(new Set(assignedAreas).size).toBe(assignedAreas.length);
    expect(firstClasses).toContain('conn-item-caps');
    expect(assignedAreas).toContain('cap');
    expect(sheet.indexOf('.conn-item-row > .conn-item-caps')).toBeGreaterThan(sheet.indexOf('.conn-item-row > .conn-status'));
    expect(rowNode.querySelector('.conn-item-cap')?.textContent).toBe('Object access: All Account items (Main)');
    const mobileBlock = sheet.slice(sheet.indexOf('@media (max-width: 640px)'));
    expect(mobileBlock).toMatch(/grid-template-areas:\s*"title state"\s+"cap cap"\s+"meta meta"\s+"tools tools"/);
    expect(mobileBlock).toMatch(/\.conn-item-row > \.conn-item-caps \{[^}]*justify-self:\s*start;[^}]*max-width:\s*100%;[^}]*white-space:\s*normal;/);
  });

  it('A10: wraps multiple capability badges inside .conn-item-caps without CSS Grid overlap', async () => {
    const multiBadgeConn = {
      ...CONNECTION,
      service: {
        ...CONNECTION.service,
        selectability: 'on_approval' as const,
        decisionWakeEnabled: true,
        status: 'active',
      },
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'admin' }, scopes: ['root'], delegableScopes: ['tasks:read', 'services:read'] }) } as Response;
      }
      if (url.endsWith('/principals/me/connectors')) {
        return { ok: true, status: 200, json: async () => ({ success: true, connectors: [multiBadgeConn] }) } as Response;
      }
      if (url.endsWith('/projects')) {
        return { ok: true, status: 200, json: async () => ({ success: true, projects: [] }) } as Response;
      }
      if (url.endsWith('/auth/step-up/capabilities')) {
        return { ok: true, status: 200, json: async () => ({ success: true, canWebAuthn: false, canTotp: false }) } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await screen.findByText('Laptop');
    const rowNode = document.querySelector('.conn-item-row') as HTMLElement;
    expect(rowNode).not.toBeNull();

    // Only one direct .conn-item-caps child occupies grid-area: cap (no sibling overlap)
    const capContainers = Array.from(rowNode.children).filter((el) => el.classList.contains('conn-item-caps'));
    expect(capContainers).toHaveLength(1);
    const directCaps = Array.from(rowNode.children).filter((el) => el.classList.contains('conn-item-cap'));
    expect(directCaps).toHaveLength(0);

    const badges = Array.from(capContainers[0].querySelectorAll('.conn-item-cap'));
    expect(badges.map((b) => b.textContent?.trim())).toEqual([
      'Object access: All Account items',
      'Selectable: on approval',
      'Decision wake',
    ]);
    for (const badge of badges) {
      expect(badge.classList.contains('conn-status')).toBe(true);
    }
  });
});


it('E1112: a flagged Connector can always be unflagged and retired from My connections', async () => {
  const SVC_ID = '11111111-1111-4111-8111-111111111111';
  const REV = 'rev-conn-1';
  let flagged = true;
  let retired = false;
  const calls: Array<{ url: string; method: string; body?: any; headers?: any }> = [];

  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (method !== 'GET') calls.push({ url, method, body, headers: init?.headers });

    if (url.endsWith('/principals/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'admin' }, scopes: ['root'], delegableScopes: ['tasks:read', 'services:read'] }) } as Response;
    }
    if (url.endsWith('/principals/me/connectors')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connectors: [{
            ...CONNECTION,
            connectorOrigin: 'registry',
            status: retired ? 'disabled' : 'active',
            service: {
              ...CONNECTION.service,
              id: SVC_ID,
              status: retired ? 'retired' : 'published',
              revision: REV,
              decisionWakeEnabled: flagged,
            },
          }],
          instructions: INSTRUCTIONS,
          mayLoosenCredentialTransport: false,
        }),
      } as Response;
    }
    if (url.endsWith('/warrants')) return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) } as Response;
    if (url.includes('/grants')) return { ok: true, status: 200, json: async () => ({ success: true, grants: [] }) } as Response;
    if (url.endsWith(`/services/${SVC_ID}/owner-plane`) && method === 'PATCH') {
      if (!body?.stepUpToken) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            success: false,
            code: 'STEP_UP_REQUIRED',
            stepUp: { error: 'insufficient_user_authentication', action: 'service.decision_wake.set', targetId: SVC_ID, methods: ['password'], expiresInSeconds: 300 },
          }),
        } as Response;
      }
      flagged = false;
      return { ok: true, status: 200, json: async () => ({ success: true, service: { id: SVC_ID, name: 'Laptop', decisionWakeEnabled: false } }) } as Response;
    }
    if (url.endsWith(`/services/${SVC_ID}/retire`) && method === 'POST') {
      retired = true;
      flagged = false;
      return { ok: true, status: 200, json: async () => ({ success: true, service: { id: SVC_ID, status: 'retired', decisionWakeEnabled: false } }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) } as Response;
  });

  render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
  expect(await screen.findByText('Decision wake')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
  fireEvent.click(screen.getByRole('button', { name: 'Unflag decision wake' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm edit' }));
  expect(await screen.findByText(/Decision wake disabled for Laptop/i)).toBeInTheDocument();

  fireEvent.click(await screen.findByRole('button', { name: 'Retire connector' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Yes, retire connector' }));
  expect(await screen.findByText(/Retired Laptop/i)).toBeInTheDocument();

  expect(calls.some((c) => c.url.endsWith(`/services/${SVC_ID}/owner-plane`) && c.body?.decisionWakeEnabled === false && c.body?.stepUpToken === 'single-use')).toBe(true);
  expect(calls.some((c) => c.url.endsWith(`/services/${SVC_ID}/retire`) && c.method === 'POST')).toBe(true);
});

it('X3 §2.1 & §10 row 24: sets, step-up removes, and displays audit trail for Automation Connector mark, hiding remove when derived', async () => {
  const SVC_AUTO = '22222222-2222-4222-8222-222222222222';
  const SVC_DERIVED = '33333333-3333-4333-8333-333333333333';
  let marked = false;
  let markedBy: string | null = null;
  let markedAt: string | null = null;
  const calls: Array<{ url: string; method: string; body?: any }> = [];

  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (method !== 'GET') calls.push({ url, method, body });

    if (url.endsWith('/principals/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'member' }, scopes: ['tasks:read', 'services:read'], delegableScopes: ['tasks:read', 'services:read'] }) } as Response;
    }
    if (url.endsWith('/principals/me/connectors')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connectors: [
            {
              ...CONNECTION,
              principalId: 'conn-person-1',
              connectorOrigin: 'registry',
              service: {
                ...CONNECTION.service,
                id: SVC_AUTO,
                name: 'Human Laptop',
                automationMarked: marked,
                automationMarkStored: marked,
                automationMarkDerived: false,
                automationMarkedByPrincipalId: markedBy,
                automationMarkedAt: markedAt,
              },
            },
            {
              ...CONNECTION,
              principalId: 'conn-derived-1',
              handle: 'org-runner',
              connectorOrigin: 'registry',
              service: {
                ...CONNECTION.service,
                id: SVC_DERIVED,
                slug: 'org-runner',
                name: 'Org Runner',
                automationMarked: true,
                automationMarkStored: false,
                automationMarkDerived: true,
                automationMarkedByPrincipalId: null,
                automationMarkedAt: null,
              },
            },
          ],
          instructions: INSTRUCTIONS,
          mayLoosenCredentialTransport: false,
        }),
      } as Response;
    }
    if (url.endsWith('/warrants')) return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) } as Response;
    if (url.includes('/grants')) return { ok: true, status: 200, json: async () => ({ success: true, grants: [] }) } as Response;
    if (url.endsWith(`/services/${SVC_AUTO}/automation-mark`) && method === 'PUT') {
      if (body?.automationMarked === false && !body?.stepUpToken) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            success: false,
            code: 'STEP_UP_REQUIRED',
            stepUp: { error: 'insufficient_user_authentication', action: 'service.automation_mark.remove', targetId: SVC_AUTO, methods: ['password'], expiresInSeconds: 300 },
          }),
        } as Response;
      }
      marked = Boolean(body?.automationMarked);
      markedBy = 'me';
      markedAt = '2026-12-04T10:15:00.000Z';
      return { ok: true, status: 200, json: async () => ({ success: true, automationMarked: marked }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) } as Response;
  });

  render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
  expect(await screen.findByText('Human Laptop')).toBeInTheDocument();
  expect(screen.getByText('Automation Connector (non-person owner)')).toBeInTheDocument();
  for (const advBtn of screen.getAllByRole('button', { name: 'Advanced' })) {
    fireEvent.click(advBtn);
  }
  expect(screen.getByText(/Permanently marked as an Automation Connector/i)).toBeInTheDocument();

  // Set mark (no step-up needed)
  fireEvent.click(screen.getByRole('button', { name: 'Mark as Automation Connector' }));
  expect(await screen.findByText(/Human Laptop is now marked as an Automation Connector/i)).toBeInTheDocument();
  expect(await screen.findByText(/Automation mark set by you on/i)).toBeInTheDocument();
  // Only the non-derived connector gets the Remove button
  const removeButtons = screen.getAllByRole('button', { name: 'Remove automation mark' });
  expect(removeButtons).toHaveLength(1);

  // Remove mark requires step-up
  fireEvent.click(removeButtons[0]);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm edit' }));
  expect(await screen.findByText(/Removed the Automation Connector mark from Human Laptop/i)).toBeInTheDocument();
  expect(calls.some((c) => c.url.endsWith(`/services/${SVC_AUTO}/automation-mark`) && c.body?.automationMarked === false && c.body?.stepUpToken === 'single-use')).toBe(true);
});

it('cc4f503e: regular non-root owner sees Retire connector on own registry connector, retires via /principals/me/connectors/:id/retire, and hides on retired or OAuth connectors', async () => {
  const CONN_ID = '44444444-4444-4444-8444-444444444444';
  const SVC_ID = '55555555-5555-4555-8555-555555555555';
  const OAUTH_CONN_ID = '66666666-6666-4666-8666-666666666666';
  const REV = 'rev-qa-2';
  let retired = false;
  const calls: Array<{ url: string; method: string; headers?: HeadersInit }> = [];

  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    if (method !== 'GET') calls.push({ url, method, headers: init?.headers });

    if (url.endsWith('/principals/me')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          principal: { id: 'p-qa2', handle: 'test-qa-2', role: 'user' },
          scopes: ['tasks:read', 'tasks:write'],
          delegableScopes: ['tasks:read'],
        }),
      } as Response;
    }
    if (url.endsWith('/principals/me/connectors')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connectors: [
            {
              ...CONNECTION,
              principalId: CONN_ID,
              handle: 'test-qa-2-connector',
              displayName: 'QA2 Laptop',
              connectorOrigin: 'registry',
              status: retired ? 'disabled' : 'active',
              service: {
                ...CONNECTION.service,
                id: SVC_ID,
                slug: 'qa2-laptop',
                name: 'QA2 Laptop',
                status: retired ? 'retired' : 'published',
                revision: REV,
              },
            },
            {
              ...CONNECTION,
              principalId: OAUTH_CONN_ID,
              handle: 'qa2-oauth',
              displayName: 'QA2 OAuth Client',
              connectorOrigin: 'oauth',
              status: 'active',
              service: {
                ...CONNECTION.service,
                id: 'oauth:qa2-oauth',
                slug: 'qa2-oauth',
                name: 'QA2 OAuth Client',
                status: 'published',
                runtimeMode: 'oauth',
                revision: null,
              },
            },
          ],
          instructions: INSTRUCTIONS,
          mayLoosenCredentialTransport: false,
        }),
      } as Response;
    }
    if (url.endsWith('/warrants')) return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) } as Response;
    if (url.includes('/grants')) return { ok: true, status: 200, json: async () => ({ success: true, grants: [] }) } as Response;
    if (url.endsWith(`/principals/me/connectors/${CONN_ID}/retire`) && method === 'POST') {
      retired = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, service: { id: SVC_ID, status: 'retired', decisionWakeEnabled: false } }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) } as Response;
  });

  render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
  expect(await screen.findByText('QA2 Laptop')).toBeInTheDocument();
  expect(screen.getByText('QA2 OAuth Client')).toBeInTheDocument();
  for (const advBtn of screen.getAllByRole('button', { name: 'Advanced' })) {
    fireEvent.click(advBtn);
  }
  expect(screen.getByText(/Retiring disables this connector permanently, revokes its credentials, and clears any decision wake flag\./i)).toBeInTheDocument();

  const retireButtons = screen.getAllByRole('button', { name: 'Retire connector' });
  expect(retireButtons).toHaveLength(1);

  fireEvent.click(retireButtons[0]);
  expect(screen.getByRole('alertdialog', { name: 'Retire QA2 Laptop?' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Yes, retire connector' }));

  expect(await screen.findByText(/Retired QA2 Laptop\. Decision wake is cleared and credentials are revoked\./i)).toBeInTheDocument();
  expect(calls.some((c) => c.url.endsWith(`/principals/me/connectors/${CONN_ID}/retire`) && c.method === 'POST')).toBe(true);
  expect(calls.some((c) => c.url.includes(`/services/${SVC_ID}/retire`))).toBe(false);
  expect(screen.queryByRole('button', { name: 'Retire connector' })).not.toBeInTheDocument();
});
