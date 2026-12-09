// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';

vi.setConfig({ testTimeout: 30_000 });

const CONNECTOR_A_ID = '22222222-2222-4222-8222-222222222222';
const CONNECTOR_B_ID = '33333333-3333-4333-8333-333333333333';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) => fetchMock(input, init),
}));

const INSTRUCTIONS = {
  boardEndpoint: 'https://board.example',
  bootstrapLine: 'line',
  bootstrapPrompt: 'prompt',
  configurationGuidance: 'Paste this into your agent and let it configure itself.',
  mcpConfig: { command: 'npx', args: ['-y', '@relayhall/mcp-server'] },
  cliEnv: { RELAYHALL_TOKEN: '<paste>' },
  previewPath: '/preview',
  credentialPlaceholder: '<paste>',
};

const makeConnection = (id: string, name: string, ownerControl = false) => ({
  principalId: id,
  handle: `connector-${name.toLowerCase()}`,
  status: 'active',
  lastSeenAt: null,
  ownerControl,
  purpose: null,
  connectorOrigin: 'registry' as const,
  objectCap: { mode: 'parent' as const, rules: [], projectIds: [] },
  service: { id: `${id}-svc`, slug: name.toLowerCase(), name, description: '', status: 'active' },
  credentials: [
    {
      id: `${id}-cred-1`,
      keyId: 'rh_dev_pub1',
      label: 'Initial key',
      scopes: ['tasks:read'],
      narrowedScopes: [],
      effectiveScopes: ['tasks:read'],
      scopeSource: 'credential' as const,
      transport: 'any' as const,
      createdAt: '2026-12-01T00:00:00Z',
      expiresAt: null,
      revokedAt: null as string | null,
      lastUsedAt: null,
      graceUntil: null,
      revealCount: 0,
      revealable: false,
      state: 'live' as 'live' | 'revoked',
      cliHandoffRequesterAt: null,
    },
  ],
  agents: [],
});

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
}) as Response;

function mockBoard(
  connectors = [makeConnection(CONNECTOR_A_ID, 'Laptop'), makeConnection(CONNECTOR_B_ID, 'Desktop', true)],
  overrides: Record<string, (init?: RequestInit) => Response> = {},
) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url);
    for (const [suffix, handler] of Object.entries(overrides)) {
      if (target.endsWith(suffix)) return handler(init);
    }
    if (target.endsWith('/principals/me')) {
      return jsonResponse({
        success: true,
        principal: { id: 'account-1', handle: 'ada', role: 'user' },
        scopes: ['tasks:read', 'tasks:write', 'projects:read'],
        delegableScopes: ['tasks:read', 'tasks:write', 'projects:read'],
      });
    }
    if (target.endsWith('/principals/me/connectors')) {
      return jsonResponse({
        success: true,
        connectors,
        mayLoosenCredentialTransport: false,
        instructions: INSTRUCTIONS,
      });
    }
    if (target.endsWith('/warrants')) {
      return jsonResponse({
        success: true,
        warrants: [
          { id: 'w-1', holderPrincipalId: CONNECTOR_A_ID, name: 'Build warrant', status: 'active' },
        ],
      });
    }
    return jsonResponse({}, 404);
  });
}

describe('MyConnectionsPage Slice A UX upgrades', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });
  afterEach(cleanup);

  it('renders each connector inside its own separated conn-item card and unfolds Main appointment explanation', async () => {
    mockBoard();
    const { container } = render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());

    const cards = container.querySelectorAll('ul.conn-list > li.conn-item');
    expect(cards).toHaveLength(2);

    for (const btn of screen.getAllByRole('button', { name: /Advanced/ })) {
      await userEvent.click(btn);
    }

    const summaries = screen.getAllByText('What Main appointment does');
    expect(summaries).toHaveLength(2);
    const detailsEl = summaries[0].closest('details') as HTMLDetailsElement;
    expect(detailsEl.open).toBe(false);

    await userEvent.click(summaries[0]);
    expect(detailsEl.open).toBe(true);
    expect(detailsEl.textContent).toMatch(/MCP credentials/i);
    expect(detailsEl.textContent).toMatch(/Non-MCP credentials/i);
    expect(detailsEl.textContent).toMatch(/All Account items/i);
    expect(detailsEl.textContent).toMatch(/Edit object access/i);
  });

  it('creates a new credential inside AdvancedTab, displays secretOnce once, and links to Access Map without calling /grants', async () => {
    const initial = [makeConnection(CONNECTOR_A_ID, 'Laptop')];
    let current = initial;
    let postBody: any = null;
    mockBoard(current, {
      '/principals/me/connectors': () => jsonResponse({
        success: true,
        connectors: current,
        mayLoosenCredentialTransport: false,
        instructions: INSTRUCTIONS,
      }),
      [`/principals/me/connectors/${CONNECTOR_A_ID}/credentials`]: (init) => {
        postBody = JSON.parse(String(init?.body ?? '{}'));
        const minted = {
          id: `${CONNECTOR_A_ID}-cred-2`,
          keyId: 'rh_dev_newkey99',
          label: postBody.label ?? null,
          scopes: postBody.scopes,
          narrowedScopes: [],
          effectiveScopes: postBody.scopes,
          scopeSource: 'credential' as const,
          transport: postBody.transport,
          createdAt: '2026-12-02T00:00:00Z',
          expiresAt: postBody.expiresAt ?? null,
          revokedAt: null,
          lastUsedAt: null,
          graceUntil: null,
          revealCount: 0,
          revealable: false,
          state: 'live' as const,
          cliHandoffRequesterAt: null,
        };
        current = [{ ...initial[0], credentials: [...initial[0].credentials, minted] }];
        return jsonResponse({
          success: true,
          credential: minted,
          secretOnce: 'rh_dev_newkey99.ONE_TIME_SECRET_TOKEN',
        }, 201);
      },
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    expect(await screen.findByText('Build warrant')).toBeInTheDocument();
    expect(screen.getByText(/Active warrants:/)).toBeInTheDocument();

    // Must never fetch /principals/:id/grants; instead links into Access Map.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/grants'))).toBe(false);
    const mapLink = screen.getByRole('link', { name: /Inspect in Access Map/ });
    expect(mapLink).toHaveAttribute('href', `/admin/access-map?centre=connector%3A${CONNECTOR_A_ID}`);

    // Open Create new credential form, configure label + transport + narrow scopes, and submit.
    await userEvent.click(screen.getByRole('button', { name: /Create new credential/ }));
    const form = screen.getByRole('button', { name: 'Issue credential' }).closest('form')!;
    await userEvent.type(within(form).getByLabelText('Label (optional)'), 'CI Mint Key');
    await userEvent.selectOptions(within(form).getByLabelText('Transport'), 'mcp');

    const projCheckbox = within(form).getByRole('checkbox', { name: 'projects:read' });
    await userEvent.click(projCheckbox);

    await userEvent.click(within(form).getByRole('button', { name: 'Issue credential' }));

    await waitFor(() => {
      expect(screen.getByTestId(`created-secret-${CONNECTOR_A_ID}`)).toHaveTextContent(
        'rh_dev_newkey99.ONE_TIME_SECRET_TOKEN',
      );
    });
    expect(postBody).toEqual({
      label: 'CI Mint Key',
      transport: 'mcp',
      scopes: ['tasks:read', 'tasks:write'],
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getAllByText(/rh_dev_newkey99/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('combobox', { name: 'Credential to edit' })).toHaveValue(`${CONNECTOR_A_ID}-cred-2`);

    await userEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByTestId(`created-secret-${CONNECTOR_A_ID}`)).not.toBeInTheDocument();
  });

  it('surfaces inline error when server refuses credential issuance', async () => {
    mockBoard([makeConnection(CONNECTOR_A_ID, 'Laptop')], {
      [`/principals/me/connectors/${CONNECTOR_A_ID}/credentials`]: () =>
        jsonResponse({ success: false, code: 'ISSUE_EXCEEDS_SESSION', message: 'Scope escalation refused' }, 403),
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Create new credential/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Issue credential' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Scope escalation refused');
  });

  it('keeps Revoke this credential immediately enabled on newly minted credentials before reload completes and revokes cleanly (RELAYHAL-20)', async () => {
    const initial = [makeConnection(CONNECTOR_A_ID, 'Laptop')];
    let current = initial;
    let releaseReload!: (res: Response) => void;
    let connectorReads = 0;
    const revokeCalls: string[] = [];

    mockBoard(current, {
      '/principals/me/connectors': () => {
        connectorReads += 1;
        if (connectorReads === 2) {
          return new Promise<Response>((resolve) => {
            releaseReload = resolve;
          }) as unknown as Response;
        }
        return jsonResponse({
          success: true,
          connectors: current,
          mayLoosenCredentialTransport: false,
          instructions: INSTRUCTIONS,
        });
      },
      [`/principals/me/connectors/${CONNECTOR_A_ID}/credentials`]: (init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const minted = {
          id: `${CONNECTOR_A_ID}-cred-2`,
          keyId: 'rh_dev_fresh99',
          label: body.label ?? 'Fresh credential',
          scopes: body.scopes,
          narrowedScopes: [],
          effectiveScopes: body.scopes,
          scopeSource: 'credential' as const,
          transport: body.transport,
          createdAt: '2026-12-03T10:00:00Z',
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: null,
          graceUntil: null,
          revealCount: 0,
          revealable: true,
          state: 'live' as const,
          cliHandoffRequesterAt: null,
        };
        current = [{ ...initial[0], credentials: [minted, ...initial[0].credentials] }];
        return jsonResponse({
          success: true,
          credential: minted,
          secretOnce: 'rh_dev_fresh99.ONE_TIME_SECRET',
        }, 201);
      },
      [`/credentials/${CONNECTOR_A_ID}-cred-2/revoke`]: () => {
        revokeCalls.push(`${CONNECTOR_A_ID}-cred-2`);
        current = [{
          ...current[0],
          credentials: current[0].credentials.map((c) => (
            c.id === `${CONNECTOR_A_ID}-cred-2` ? { ...c, state: 'revoked' as const, revokedAt: '2026-12-03T10:01:00Z' } : c
          )),
        }];
        return jsonResponse({ success: true, revoked: true });
      },
    });

    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Create new credential/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Issue credential' }));

    // Even while the background /principals/me/connectors refresh is still in flight,
    // the newly minted credential is already selected and revocable.
    await waitFor(() => {
      expect(screen.getByTestId(`created-secret-${CONNECTOR_A_ID}`)).toBeInTheDocument();
    });
    const revokeBtn = screen.getByRole('button', { name: 'Revoke this credential' });
    expect(revokeBtn).toBeEnabled();
    expect(screen.queryByText(/previously selected credential is no longer available/i)).not.toBeInTheDocument();

    releaseReload(jsonResponse({
      success: true,
      connectors: current,
      mayLoosenCredentialTransport: false,
      instructions: INSTRUCTIONS,
    }));

    await userEvent.click(revokeBtn);
    const dialog = await screen.findByRole('alertdialog', { name: 'Revoke this credential?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Yes, revoke this credential' }));
    await waitFor(() => expect(revokeCalls).toEqual([`${CONNECTOR_A_ID}-cred-2`]));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Revoke this credential' })).toBeDisabled();
    });
    expect(screen.getByRole('button', { name: 'Revoke this credential' })).toHaveAttribute(
      'title',
      'This credential is already revoked.',
    );
  });

  it('RELAYHAL-41: rotating a credential opens the centered one-time secret modal with Copy secret and I have saved it', async () => {
    const initial = [makeConnection(CONNECTOR_A_ID, 'Laptop')];
    let current = initial;
    mockBoard(current, {
      '/principals/me': () => jsonResponse({
        success: true,
        principal: { id: 'account-1', handle: 'ada', role: 'admin' },
        scopes: ['root'],
        delegableScopes: ['tasks:read', 'tasks:write', 'projects:read'],
      }),
      [`/credentials/${CONNECTOR_A_ID}-cred-1/rotate`]: () => {
        const replacement = {
          ...initial[0].credentials[0],
          id: `${CONNECTOR_A_ID}-cred-2`,
          keyId: 'rh_dev_rot88',
          state: 'live' as const,
        };
        current = [{ ...initial[0], credentials: [replacement, ...initial[0].credentials] }];
        return jsonResponse({
          success: true,
          id: replacement.id,
          keyId: replacement.keyId,
          previousKeyId: 'rh_dev_pub1',
          graceHours: 24,
          secretOnce: 'rh_dev_rot88.ROTATED_SECRET_ONCE',
        });
      },
    });

    render(
      <MemoryRouter>
        <MyConnectionsPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Laptop')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    const replaceBtn = await screen.findByRole('button', { name: 'Regenerate credential' });
    await userEvent.click(replaceBtn);

    const modal = await screen.findByTestId(`created-secret-modal-${CONNECTOR_A_ID}`);
    expect(modal).toHaveAttribute('role', 'dialog');
    expect(modal).toHaveAttribute('aria-modal', 'true');
    expect(within(modal).getByTestId(`created-secret-${CONNECTOR_A_ID}`)).toHaveTextContent(
      'rh_dev_rot88.ROTATED_SECRET_ONCE',
    );
    expect(within(modal).getByRole('button', { name: 'Copy secret' })).toBeInTheDocument();

    await userEvent.click(within(modal).getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByTestId(`created-secret-modal-${CONNECTOR_A_ID}`)).not.toBeInTheDocument();
  });
});
