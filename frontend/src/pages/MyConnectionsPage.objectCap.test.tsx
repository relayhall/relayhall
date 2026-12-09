// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { MyConnectionsPage } from './MyConnectionsPage';
import { CONNECTION_TEMPLATES, type Connection } from '../types/connections';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../components/access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken, onCancel }: {
    action: string; targetId: string; onToken: (token: string) => void; onCancel: () => void;
  }) => (
    <div role="dialog" aria-label="Confirm widening">
      <span>{action}:{targetId}</span>
      <button onClick={() => onToken('su-objcap-1')}>Confirm edit</button>
      <button onClick={onCancel}>Cancel edit</button>
    </div>
  ),
}));

const CONN_REG = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const CONN_MAIN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const CONN_OAUTH = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const PROJ_1 = '11111111-1111-4111-8111-111111111111';
const PROJ_2 = '22222222-2222-4222-8222-222222222222';

const INSTRUCTIONS = {
  boardEndpoint: 'https://board.example/api',
  bootstrapLine: 'You have a RelayHall board at https://board.example/api.',
  mcpConfig: {
    claudeCode: { mcpServers: { relayhall: { headers: { Authorization: 'Bearer <paste your connection credential here>' } } } },
    codex: '[mcp_servers.relayhall]',
    generic: { transport: 'streamable-http' },
  },
  cliEnv: ['export RELAYHALL_TOKEN=<paste your connection credential here>'],
  previewPath: '/principals/me/effective-access',
  credentialPlaceholder: '<paste your connection credential here>',
};

const BASE_CREDS: Connection['credentials'] = [{
  id: 'cred-1',
  keyId: 'rh_dev_public',
  label: 'Laptop',
  scopes: ['tasks:read', 'tasks:write'],
  transport: 'mcp',
  createdAt: null,
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: new Date(Date.now() - 120_000).toISOString(),
  graceUntil: null,
  revealCount: 0,
  revealable: true,
  state: 'live',
}];

const REG_CONN: Connection = {
  connectorOrigin: 'registry',
  objectCap: { mode: 'parent', rules: [], projectIds: [] },
  ownerControl: false,
  principalId: CONN_REG,
  handle: 'connector-laptop',
  displayName: 'Laptop',
  status: 'active',
  lastSeenAt: null,
  purpose: 'Connector for service laptop',
  service: {
    id: 's1', slug: 'laptop', name: 'Laptop Registry',
    description: CONNECTION_TEMPLATES[0].registrationText,
    status: 'published', runtimeMode: 'direct', createdAt: null,
  },
  credentials: BASE_CREDS,
  agents: [],
};

const MAIN_CONN: Connection = {
  ...REG_CONN,
  principalId: CONN_MAIN,
  ownerControl: true,
  handle: 'connector-main',
  service: { ...REG_CONN.service, id: 's2', slug: 'main-conn', name: 'Main Registry' },
};

const OAUTH_CONN: Connection = {
  connectorOrigin: 'oauth',
  objectCap: { mode: 'none', rules: [], projectIds: [] },
  ownerControl: false,
  principalId: CONN_OAUTH,
  handle: 'oauth-abc123',
  displayName: 'Claude Desktop',
  status: 'active',
  lastSeenAt: null,
  purpose: 'OAuth 2.1 client authorized by this Account',
  service: {
    id: CONN_OAUTH, slug: 'oauth-abc123', name: 'Claude Desktop',
    description: 'OAuth 2.1 client', status: 'active', runtimeMode: 'oauth', createdAt: null,
  },
  credentials: [{ ...BASE_CREDS[0], id: 'cred-oauth', keyId: 'rh_dev_oauth1', label: 'OAuth access' }],
  agents: [],
};

beforeEach(() => {
  fetchMock.mockReset();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
});
afterEach(cleanup);

describe('My connections - Connector object access (D1 Option A2)', () => {
  it('shows Main Connector read-only as All Account items (Main) without Edit object access, and discloses Main restoration on capped Connector', async () => {
    const cappedReg: Connection = {
      ...REG_CONN,
      objectCap: {
        mode: 'projects',
        projectIds: [PROJ_1],
        rules: [{ resourceType: 'project', selectorForm: 'exact', selectorIds: [PROJ_1], verbs: ['read', 'write', 'admin'] }],
      },
    };
    const postedOwnerControl: Array<{ url: string; body: any }> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'user' }, scopes: ['tasks:read'] }) };
      }
      if (target.endsWith('/principals/me/connectors')) {
        return { ok: true, status: 200, json: async () => ({ success: true, connectors: [MAIN_CONN, cappedReg], instructions: INSTRUCTIONS }) };
      }
      if (target.endsWith('/warrants')) {
        return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) };
      }
      if (target.endsWith(`/principals/${CONN_REG}/owner-control`)) {
        postedOwnerControl.push({ url: target, body: JSON.parse(String(init?.body || '{}')) });
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    const user = userEvent.setup();
    const { container } = render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText('Main Registry')).toBeInTheDocument());
    expect(screen.getByText('Object access: All Account items (Main)')).toBeInTheDocument();
    expect(screen.getByText('Object access: 1 Project')).toBeInTheDocument();
    const mainCard = screen.getByRole('heading', { name: 'Main Registry' }).closest('li')!;
    expect(within(mainCard).queryByRole('button', { name: 'Edit object access' })).toBeNull();

    const cappedCard = screen.getByRole('heading', { name: 'Laptop Registry' }).closest('li')!;
    await user.click(within(cappedCard).getByRole('button', { name: /Advanced/ }));
    expect(screen.getByText(/Appointing this Connector as Main restores object access/i)).toBeInTheDocument();
    await user.click(within(cappedCard).getByRole('button', { name: 'Appoint as Main' }));
    await waitFor(() => expect(postedOwnerControl).toHaveLength(1));
    expect(await screen.findByText(/Object access has been restored to All Account items/i)).toBeInTheDocument();

    const axeResults = await axe.run(container);
    expect(axeResults.violations).toEqual([]);
  });

  it('shows OAuth client with No board objects badge, opens Edit object access, completes step-up retry on widening, and labels OAuth client in Advanced (R2-N2)', async () => {
    const patchCalls: Array<{ url: string; body: any }> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: 'me', handle: 'ada', role: 'user' }, scopes: ['tasks:read'] }) };
      }
      if (target.endsWith('/principals/me/connectors')) {
        return { ok: true, status: 200, json: async () => ({ success: true, connectors: [OAUTH_CONN, REG_CONN], instructions: INSTRUCTIONS }) };
      }
      if (target.endsWith('/warrants')) {
        return { ok: true, status: 200, json: async () => ({ success: true, warrants: [] }) };
      }
      if (target.endsWith('/projects')) {
        return { ok: true, status: 200, json: async () => ({ success: true, projects: [{ id: PROJ_1, name: 'Alpha' }, { id: PROJ_2, name: 'Beta' }] }) };
      }
      if (target.endsWith(`/principals/${CONN_OAUTH}/grants`)) {
        return { ok: true, status: 200, json: async () => ({ success: true, grants: [] }) };
      }
      if (target.endsWith(`/principals/me/connectors/${CONN_OAUTH}`) && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'));
        patchCalls.push({ url: target, body });
        if (!body.stepUpToken) {
          return {
            ok: false,
            status: 403,
            json: async () => ({
              success: false,
              code: 'STEP_UP_REQUIRED',
              stepUp: { error: 'insufficient_user_authentication', action: 'connector.object_cap.widen', targetId: CONN_OAUTH, max_age: 0, methods: ['password'] },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, connectorId: CONN_OAUTH, objectCap: { mode: 'projects', projectIds: [PROJ_1], rules: [] } }) };
      }
      if (target.endsWith(`/principals/me/connectors/${CONN_REG}`) && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'));
        patchCalls.push({ url: target, body });
        return { ok: true, status: 200, json: async () => ({ success: true, connectorId: CONN_REG, objectCap: { mode: 'projects', projectIds: [PROJ_2], rules: [] } }) };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    const user = userEvent.setup();
    render(<MemoryRouter><MyConnectionsPage /></MemoryRouter>);

    await waitFor(() => expect(screen.getByText('Claude Desktop')).toBeInTheDocument());
    expect(screen.getByText('OAuth client')).toBeInTheDocument();
    expect(screen.getByText('Object access: No board objects')).toBeInTheDocument();

    // R2-N2: OAuth client in Advanced shows "OAuth client" instead of "Board address"
    const oauthCard = screen.getByRole('heading', { name: 'Claude Desktop' }).closest('li')!;
    await user.click(within(oauthCard).getByRole('button', { name: /Advanced/ }));
    await waitFor(() => expect(within(oauthCard).getByText('OAuth client', { selector: 'dt' })).toBeInTheDocument());
    expect(within(oauthCard).queryByText('Board address')).toBeNull();

    // Unlock OAuth client -> Selected Projects -> triggers step-up dialog -> succeeds on retry
    await user.click(within(oauthCard).getByRole('button', { name: 'Edit object access' }));
    await user.click(within(oauthCard).getByLabelText('Selected Projects'));
    await waitFor(() => expect(within(oauthCard).getByText('Alpha')).toBeInTheDocument());
    await user.click(within(oauthCard).getByLabelText('Alpha'));
    await user.type(within(oauthCard).getByLabelText('Reason (optional)'), 'Allow Alpha access');
    await user.click(within(oauthCard).getByRole('button', { name: 'Save object access' }));

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Confirm widening' })).toBeInTheDocument());
    expect(screen.getByText(`connector.object_cap.widen:${CONN_OAUTH}`)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm edit' }));

    await waitFor(() => expect(patchCalls).toHaveLength(2));
    expect(patchCalls[0].body).toEqual({ objects: { projectIds: [PROJ_1] }, reason: 'Allow Alpha access' });
    expect(patchCalls[1].body).toEqual({ objects: { projectIds: [PROJ_1] }, reason: 'Allow Alpha access', stepUpToken: 'su-objcap-1' });

    // Registry narrowing (from All Account items -> Beta) requires NO step-up dialog
    const regCard = screen.getByRole('heading', { name: 'Laptop Registry' }).closest('li')!;
    await user.click(within(regCard).getByRole('button', { name: /Advanced/ }));
    await user.click(within(regCard).getByRole('button', { name: 'Edit object access' }));
    await user.click(within(regCard).getByLabelText('Selected Projects'));
    await waitFor(() => expect(within(regCard).getByText('Beta')).toBeInTheDocument());
    await user.click(within(regCard).getByLabelText('Beta'));
    await user.click(within(regCard).getByRole('button', { name: 'Save object access' }));
    await waitFor(() => expect(patchCalls).toHaveLength(3));
    expect(patchCalls[2].body).toEqual({ objects: { projectIds: [PROJ_2] } });
  });
});
