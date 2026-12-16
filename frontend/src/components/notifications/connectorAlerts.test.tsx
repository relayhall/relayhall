/**
 * Card 125fbef7 (F6 Alerts) frontend tests:
 *  - `credential_expiry` & `connector_stale` Action Center rendering, copy, groups, and links
 *  - `MyConnectionsPage` expiring/expired/stale/muted status pills, `?connector=` expansion,
 *    and Tier 2 `Stale telemetry alerts` mute/unmute toggle calling `PATCH /principals/me/connectors/:id/alerts`
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ActionList, ActionRow } from './ActionList';
import { ACTION_GROUPS, ACTION_KINDS, actionReason, type ActionItem } from './notifications';
import { connectionCredentialExpiryAlert, MyConnectionsPage } from '../../pages/MyConnectionsPage';
import type { Connection } from '../../types/connections';

const CID = '125f0000-0000-4000-8000-000000000001';
const CRED_ID = '125f0000-0000-4000-8000-000000000002';

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    connectorOrigin: 'registry',
    principalId: CID,
    handle: 'codex-main',
    displayName: 'Codex Main',
    status: 'active',
    lastSeenAt: new Date().toISOString(),
    purpose: 'Codex connector',
    staleAlertMuted: false,
    staleTelemetry: null,
    service: {
      id: '125f0000-0000-4000-8000-000000000009',
      slug: 'codex-main',
      name: 'Codex Main',
      description: 'Codex',
      status: 'published',
      runtimeMode: 'mcp',
      createdAt: new Date().toISOString(),
    },
    credentials: [{
      id: CRED_ID,
      keyId: 'rh_dev_exp1',
      label: 'Primary',
      scopes: ['tasks:read'],
      transport: 'any',
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      expiresAt: new Date(Date.now() + 48 * 3_600_000).toISOString(),
      revokedAt: null,
      lastUsedAt: null,
      graceUntil: null,
      revealCount: 0,
      revealable: false,
      state: 'live',
    }],
    agents: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('125fbef7 F6 Alerts in Action Center & MyConnectionsPage', () => {
  it('registers credential_expiry and connector_stale in ACTION_KINDS & ACTION_GROUPS before Other', () => {
    expect(ACTION_KINDS).toContain('credential_expiry');
    expect(ACTION_KINDS).toContain('connector_stale');
    const headings = ACTION_GROUPS.map((g) => g.heading);
    expect(headings).toContain('Expiring credentials');
    expect(headings).toContain('Stale telemetry');
    expect(headings.indexOf('Needs adjustment')).toBe(headings.indexOf('Other') - 1);
  });

  it('renders credential_expiry and connector_stale ActionRows with descriptive copy and connector link', async () => {
    const expDate = new Date(Date.now() + 48 * 3_600_000).toISOString();
    const expItem: ActionItem = {
      key: `credential_expiry:${CRED_ID}`,
      kind: 'credential_expiry',
      reasons: ['expiring'],
      since: new Date(Date.now() - 3_600_000).toISOString(),
      object: { type: 'service', id: CID, title: 'Codex Main' },
      project: null,
      href: `/settings/connections?connector=${CID}`,
      detail: { state: 'expiring', expiresAt: expDate, principalKind: 'service' },
      seen: false,
    };
    const staleItem: ActionItem = {
      key: `connector_stale:${CID}`,
      kind: 'connector_stale',
      reasons: ['stale'],
      since: new Date(Date.now() - 7_200_000).toISOString(),
      object: { type: 'service', id: CID, title: 'Codex Main' },
      project: null,
      href: `/settings/connections?connector=${CID}`,
      detail: { state: 'stale' },
      seen: false,
    };

    expect(actionReason(expItem)).toContain('expires soon');
    expect(actionReason(staleItem)).toContain('No telemetry reported for over 24h');

    render(
      <MemoryRouter>
        <ul>
          <ActionRow item={expItem} />
          <ActionRow item={staleItem} />
        </ul>
      </MemoryRouter>,
    );
    const links = screen.getAllByRole('link', { name: 'Codex Main' });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', `/settings/connections?connector=${CID}`);

    // Verify ActionList groups both kinds under their dedicated headings
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/notifications/actions')) {
        return new Response(JSON.stringify({
          success: true,
          items: [expItem, staleItem],
          counts: { decision: 0, verify: 0, stuck: 0, skill: 0, adjust: 0, credential_expiry: 1, connector_stale: 1, total: 2, unseen: 2 },
          capped: {},
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }));
    render(<MemoryRouter><ActionList /></MemoryRouter>);
    expect(await screen.findByText('Expiring credentials')).toBeInTheDocument();
    expect(screen.getByText('Stale telemetry')).toBeInTheDocument();
  });

  it('computes connectionCredentialExpiryAlert respecting 7d/30d windows and replacement keys', () => {
    const conn = makeConnection();
    expect(connectionCredentialExpiryAlert(conn)?.state).toBe('expiring');

    const withReplacement = makeConnection({
      credentials: [
        ...conn.credentials,
        {
          ...conn.credentials[0],
          id: '125f0000-0000-4000-8000-000000000003',
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        },
      ],
    });
    expect(connectionCredentialExpiryAlert(withReplacement)).toBeNull();
  });

  it('shows expiry & stale badges on MyConnectionsPage and toggles staleAlertMuted via PATCH /alerts', async () => {
    let muted = false;
    const patchCalls: Array<{ url: string; body: any }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return new Response(JSON.stringify({
          success: true,
          principal: { id: 'owner-1', handle: 'alice', kind: 'human', role: 'user' },
          scopes: ['tasks:read', 'principals:read', 'services:write'],
          delegableScopes: ['tasks:read'],
        }), { status: 200 });
      }
      if (url.endsWith('/principals/me/connectors') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          success: true,
          connectors: [
            makeConnection({
              staleAlertMuted: muted,
              staleTelemetry: muted ? null : {
                lastSuccessAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
                since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
                state: 'stale',
              },
            }),
          ],
          mayLoosenCredentialTransport: false,
        }), { status: 200 });
      }
      if (url.includes(`/principals/me/connectors/${CID}/alerts`) && init?.method === 'PATCH') {
        const parsedBody = JSON.parse(String(init.body));
        patchCalls.push({ url, body: parsedBody });
        muted = Boolean(parsedBody.staleAlertMuted);
        return new Response(JSON.stringify({ success: true, connectorId: CID, staleAlertMuted: muted }), { status: 200 });
      }
      if (url.includes('/warrants')) {
        return new Response(JSON.stringify({ success: true, warrants: [] }), { status: 200 });
      }
      if (url.includes('/auth/step-up/methods')) {
        return new Response(JSON.stringify({ success: true, methods: ['password'], preferred: 'password' }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, items: [], identities: [], enrolments: [] }), { status: 200 });
    }));

    render(
      <MemoryRouter initialEntries={[`/settings/connections?connector=${CID}`]}>
        <MyConnectionsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId(`conn-expiry-pill-${CID}`)).toHaveTextContent('Credential expiring soon');
    expect(screen.getByTestId(`conn-stale-pill-${CID}`)).toHaveTextContent('Telemetry stale');

    const muteBtn = await screen.findByRole('button', { name: 'Mute stale telemetry alerts' });
    fireEvent.click(muteBtn);

    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0].body).toEqual({ staleAlertMuted: true });
    expect(await screen.findByTestId(`conn-muted-pill-${CID}`)).toHaveTextContent('Stale alerts muted');
  });
});
