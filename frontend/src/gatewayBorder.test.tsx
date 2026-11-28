/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();

vi.mock('./utils/auth', () => ({
  auth: {
    getToken: () => 'session-token',
    clearToken: () => {},
    isAuthenticated: () => true,
    logout: () => {},
  },
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

vi.mock('./hooks/usePrincipals', () => ({
  usePrincipals: () => ({ principals: [], byId: new Map(), byHandle: new Map(), loading: false, unavailable: false, failed: false, reload: async () => {} }),
}));

vi.mock('./components/access/StepUpDialog', () => ({
  StepUpDialog: ({ action, onToken, onCancel }: {
    action: string;
    onToken: (token: string) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="mock-stepup-dialog" data-action={action}>
      <button type="button" onClick={() => onToken('su_test_token_123')}>Submit step-up</button>
      <button type="button" onClick={onCancel}>Cancel step-up</button>
    </div>
  ),
}));

import { GatewayVerifyPage, GATEWAY_VERIFY_ROUTE, extractSecretFromHash } from './pages/GatewayVerifyPage';
import { LinkedChatIdentitiesPanel } from './components/connections/LinkedChatIdentitiesPanel';
import { GatewayBorderPanel } from './components/services/GatewayBorderPanel';
import { AuditPage } from './pages/AuditPage';
import { ReportsPage } from './pages/ReportsPage';
import { ReportDetailPage } from './pages/ReportDetailPage';

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  window.history.replaceState({}, '', '/');
});

describe('F8 Messaging Gateway UI & Attribution', () => {
  test('extractSecretFromHash parses #t= secret and GatewayVerifyPage requires fragment + completes two-sided approval', async () => {
    expect(extractSecretFromHash('#t=secret_abc_1234567890')).toBe('secret_abc_1234567890');
    expect(extractSecretFromHash('')).toBe('');

    window.history.replaceState({}, '', '/gateway-verify/11111111-1111-4111-8111-111111111111#t=secret_token_32chars_abcdef123456');
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/inspect')) {
        return new Response(JSON.stringify({
          success: true,
          verification: {
            challengeId: '11111111-1111-4111-8111-111111111111',
            state: 'pending_browser',
            platformProvider: 'discord',
            workspaceId: 'guild-42',
            workspaceNameHint: 'Ops Guild',
            externalUserId: 'u-99',
            externalHandleHint: 'alice_chat_handle',
            venueKind: 'dm',
            venueExternalId: 'dm-1',
            gatewaySlug: 'discord-gw',
            gatewayName: 'Discord Gateway',
            expiresAt: '2026-11-20T00:00:00.000Z',
          },
        }), { status: 200 });
      }
      if (String(url).endsWith('/approve-browser')) {
        return new Response(JSON.stringify({
          success: true,
          confirmCode: 'ABCD2345',
          expiresAt: '2026-11-20T00:00:00.000Z',
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    render(
      <MemoryRouter initialEntries={['/gateway-verify/11111111-1111-4111-8111-111111111111']}>
        <Routes>
          <Route {...GATEWAY_VERIFY_ROUTE} element={<GatewayVerifyPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Ops Guild/)).toBeInTheDocument();
    expect(screen.getByText(/alice_chat_handle/)).toBeInTheDocument();
    expect(window.location.hash).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /Approve & generate confirmation code/i }));
    const dialog = screen.getByTestId('mock-stepup-dialog');
    expect(dialog).toHaveAttribute('data-action', 'gateway.identity.link');
    fireEvent.click(screen.getByRole('button', { name: 'Submit step-up' }));

    expect(await screen.findByText('ABCD2345')).toBeInTheDocument();
  });

  test('LinkedChatIdentitiesPanel lists own links and unlinks via step-up', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/identity-links/platform/me') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          success: true,
          links: [{
            id: '22222222-2222-4222-8222-222222222222',
            platformProvider: 'slack',
            workspaceId: 'T123',
            externalUserId: 'U999',
            externalHandleHint: '@alice',
            state: 'proven',
            establishedAt: '2026-11-19T12:00:00.000Z',
            lastSeenAt: null,
            revokedAt: null,
          }],
        }), { status: 200 });
      }
      if (String(url).includes('/identity-links/platform/me/') && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ links: [] }), { status: 200 });
    });

    render(<LinkedChatIdentitiesPanel />);
    expect(await screen.findByText(/slack: @alice/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(screen.getByTestId('mock-stepup-dialog')).toHaveAttribute('data-action', 'gateway.identity.unlink');
    fireEvent.click(screen.getByRole('button', { name: 'Submit step-up' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/identity-links/platform/me/22222222-2222-4222-8222-222222222222'),
      expect.objectContaining({ method: 'DELETE' }),
    ));
  });

  test('GatewayBorderPanel registers gateway service and displays installations & venues', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/gateway/installations')) {
        return new Response(JSON.stringify({
          success: true,
          gatewayServices: [{ id: 's1', slug: 'discord-gw', name: 'Discord GW', status: 'published', principalId: 'p1' }],
          installations: [{
            id: 'i1', gatewayServiceId: 's1', gatewaySlug: 'discord-gw', gatewayName: 'Discord GW',
            platformProvider: 'discord', workspaceId: 'g1', workspaceNameHint: 'Guild',
            verificationMode: 'gateway_attested', revokedAt: null,
          }],
        }), { status: 200 });
      }
      if (String(url).includes('/gateway/venues')) {
        return new Response(JSON.stringify({
          success: true,
          venues: [{
            id: 'v1', installationId: 'i1', platformProvider: 'discord', workspaceId: 'g1',
            venueKind: 'channel', venueExternalId: 'c1', venueNameHint: '#ops',
            clearanceScopes: ['tasks:read'], projectFilterIds: ['proj-1'], inheritToThreads: false,
            clearanceEpoch: 1, revokedAt: null,
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ links: [] }), { status: 200 });
    });

    let overrideBody: any = null;
    const origFetch = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/gateway/venues/v1/clearance')) {
        overrideBody = init?.body ? JSON.parse(String(init.body)) : null;
        return new Response(JSON.stringify({ success: true, venue: {} }), { status: 200 });
      }
      return origFetch!(url, init);
    });

    render(<GatewayBorderPanel />);
    expect((await screen.findAllByText('discord:g1')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/channel:c1/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Root override' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply root override' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit step-up' }));
    await waitFor(() => expect(overrideBody).toEqual({
      clearanceScopes: ['tasks:read'],
      projectFilterIds: ['proj-1'],
      inheritToThreads: false,
      stepUpToken: 'su_test_token_123',
    }));
  });

  test('AuditPage, ReportsPage, and ReportDetailPage show via gateway & Edited via gateway badges', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const s = String(url);
      if (s.includes('/audit')) {
        return new Response(JSON.stringify({
          success: true,
          events: [{
            id: 'a1', occurredAt: '2026-11-19T12:00:00.000Z', action: 'task.stream.append', outcome: 'success',
            actorPrincipalId: 'u1', actorHandle: 'alice', authMethod: 'gateway_obo', credentialId: 'c1',
            resourceType: 'task', resourceId: 't1', viaGatewayServiceId: 's1', viaGatewaySlug: 'discord-gw',
            gatewayVenueRef: 'discord:g1:channel:c1', metadata: {},
          }],
          nextCursor: null,
        }), { status: 200 });
      }
      if (s.includes('/projects')) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      if (s.includes('/reports/r1')) {
        return new Response(JSON.stringify({
          report: {
            id: 'r1', title: 'Gateway Report', content: 'Body', summary: null, tags: [],
            project_id: null, task_ids: [], author: 'alice', author_actor_name: 'Alice',
            handover: null, pinned: false, created_at: '2026-11-19T12:00:00.000Z',
            updated_at: '2026-11-19T12:05:00.000Z',
            via_gateway_service_id: 's1', via_gateway_slug: 'discord-gw',
            last_updated_via_gateway_service_id: 's2', last_updated_via_gateway_slug: 'slack-gw',
          },
        }), { status: 200 });
      }
      if (s.includes('/reports')) {
        return new Response(JSON.stringify({
          reports: [{
            id: 'r1', title: 'Gateway Report', content: 'Body', summary: null, tags: [],
            project_id: null, task_ids: [], author: 'alice', author_actor_name: 'Alice',
            handover: null, pinned: false, created_at: '2026-11-19T12:00:00.000Z',
            updated_at: '2026-11-19T12:05:00.000Z',
            via_gateway_service_id: 's1', via_gateway_slug: 'discord-gw',
            last_updated_via_gateway_service_id: 's2', last_updated_via_gateway_slug: 'slack-gw',
          }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const aRender = render(<MemoryRouter><AuditPage /></MemoryRouter>);
    expect(await screen.findByText('via gateway (discord-gw)')).toBeInTheDocument();
    aRender.unmount();

    const rRender = render(<MemoryRouter><ReportsPage /></MemoryRouter>);
    expect(await screen.findByText('via gateway (discord-gw)')).toBeInTheDocument();
    expect(screen.getByText('Edited via gateway (slack-gw)')).toBeInTheDocument();
    rRender.unmount();

    render(
      <MemoryRouter initialEntries={['/reports/r1']}>
        <Routes><Route path="/reports/:id" element={<ReportDetailPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('via gateway (discord-gw)')).toBeInTheDocument();
    expect(screen.getByText('Edited via gateway (slack-gw)')).toBeInTheDocument();
  });
});
