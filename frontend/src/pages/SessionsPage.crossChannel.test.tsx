// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../utils/auth';
import { SessionsPage } from './SessionsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

const CONN_1 = '11111111-1111-4111-8111-111111111111';
const TASK_1 = '44444444-4444-4444-8444-444444444444';
const TASK_2 = '55555555-5555-4555-8555-555555555555';
const REF_MCP_VERIFIED = 'rhp_mcpverifiedaaaaaaaaaaaaaaa';
const REF_CODEX_VERIFIED = 'rhp_codexverifiedbbbbbbbbbbbbb';
const REF_MCP_UNMATCHED = 'rhp_mcpunmatchedcccccccccccccc';

const SOURCES = [
  {
    connectorId: CONN_1,
    connectorHandle: 'workstation-a',
    connectorDisplayName: 'PC Turbo Connector',
    device: 'Workstation',
    activeSessionCount: 2,
    accountId: 'acct-me',
    sourceProduct: 'codex',
    adapter: 'codex-otlp',
    adapterVersion: '1.0.0',
    mechanism: 'push',
    supportLevel: 'tested',
    lastVerified: '2026-12-13',
    policyTier: 0,
    schemaVersion: '1.2',
    lastSeenAt: '2026-12-13T10:05:00.000Z',
    firstSeenAt: '2026-12-13T09:00:00.000Z',
    lastPhase: 'running',
    eventCount: 40,
    sessionCount: 1,
    errorCount: 0,
    state: 'active' as const,
    basis: 'envelope' as const,
    connectorFrame: null,
    adapterHealth: [],
  },
  {
    connectorId: CONN_1,
    connectorHandle: 'workstation-a',
    connectorDisplayName: 'PC Turbo Connector',
    device: 'Workstation',
    activeSessionCount: 1,
    accountId: 'acct-me',
    sourceProduct: 'mcp',
    adapter: 'relayhall-mcp',
    adapterVersion: '1.0.0',
    mechanism: 'server',
    supportLevel: 'tested',
    lastVerified: '2026-12-13',
    policyTier: 0,
    schemaVersion: '1.0',
    lastSeenAt: '2026-12-13T10:04:00.000Z',
    firstSeenAt: '2026-12-13T09:00:00.000Z',
    lastPhase: 'running',
    eventCount: 12,
    sessionCount: 2,
    errorCount: 0,
    state: 'active' as const,
    basis: 'envelope' as const,
    connectorFrame: null,
    adapterHealth: [],
  },
];

function buildSessions(revoked: boolean) {
  return [
    {
      sessionRef: REF_MCP_VERIFIED,
      connectorId: CONN_1,
      connectorHandle: 'workstation-a',
      connectorDisplayName: 'PC Turbo Connector',
      sourceProduct: 'mcp',
      state: 'active' as const,
      startedAt: '2026-12-13T09:00:00.000Z',
      lastSeenAt: '2026-12-13T10:04:00.000Z',
      lastPhase: 'running',
      eventCount: 8,
      errorCount: 0,
      models: [],
      efforts: [],
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      allTokens: 0,
      allTokensUnknownConvention: 0,
      requests: 0,
      linkedTasks: [TASK_1, TASK_2],
      linkDetails: [
        {
          taskId: TASK_1,
          linkSource: 'mcp_write' as const,
          firstLinkedAt: '2026-12-13T09:01:00.000Z',
          lastLinkedAt: '2026-12-13T10:03:00.000Z',
          lastWriteAt: '2026-12-13T10:03:00.000Z',
        },
        {
          taskId: TASK_2,
          linkSource: 'mcp_read' as const,
          firstLinkedAt: '2026-12-13T09:05:00.000Z',
          lastLinkedAt: '2026-12-13T09:10:00.000Z',
          lastWriteAt: null,
        },
      ],
      connectedSessions: revoked ? [] : [
        {
          linkId: '777',
          connectorId: CONN_1,
          sourceProduct: 'codex',
          sessionRef: REF_CODEX_VERIFIED,
          bindingSource: 'mcp_bootstrap_attestation' as const,
          firstLinkedAt: '2026-12-13T09:00:30.000Z',
          lastLinkedAt: '2026-12-13T10:03:30.000Z',
          state: 'active' as const,
          models: ['gpt-5.3-codex'],
          efforts: ['high'],
          totalTokens: 25_000,
          allTokens: 25_000,
          allTokensUnknownConvention: 0,
          linkedTasks: [TASK_1, TASK_2],
          linkDetails: [],
          sharedTaskCount: 2,
        },
      ],
    },
    {
      sessionRef: REF_CODEX_VERIFIED,
      connectorId: CONN_1,
      connectorHandle: 'workstation-a',
      connectorDisplayName: 'PC Turbo Connector',
      sourceProduct: 'codex',
      state: 'active' as const,
      startedAt: '2026-12-13T09:00:10.000Z',
      lastSeenAt: '2026-12-13T10:05:00.000Z',
      lastPhase: 'running',
      eventCount: 40,
      errorCount: 0,
      models: ['gpt-5.3-codex'],
      efforts: ['high'],
      inputTokens: 18_000,
      outputTokens: 7_000,
      totalTokens: 25_000,
      allTokens: 25_000,
      allTokensUnknownConvention: 0,
      requests: 12,
      linkedTasks: [],
      linkDetails: [],
      connectedSessions: revoked ? [] : [
        {
          linkId: '777',
          connectorId: CONN_1,
          sourceProduct: 'mcp',
          sessionRef: REF_MCP_VERIFIED,
          bindingSource: 'mcp_bootstrap_attestation' as const,
          firstLinkedAt: '2026-12-13T09:00:30.000Z',
          lastLinkedAt: '2026-12-13T10:03:30.000Z',
          state: 'active' as const,
          models: [],
          efforts: [],
          totalTokens: 0,
          allTokens: 0,
          allTokensUnknownConvention: 0,
          linkedTasks: [TASK_1, TASK_2],
          linkDetails: [],
          sharedTaskCount: 2,
        },
      ],
    },
    {
      sessionRef: REF_MCP_UNMATCHED,
      connectorId: CONN_1,
      connectorHandle: 'workstation-a',
      connectorDisplayName: 'PC Turbo Connector',
      sourceProduct: 'mcp',
      state: 'idle' as const,
      startedAt: '2026-12-13T08:00:00.000Z',
      lastSeenAt: '2026-12-13T08:15:00.000Z',
      lastPhase: 'completed',
      eventCount: 4,
      errorCount: 0,
      models: [],
      efforts: [],
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      allTokens: 0,
      allTokensUnknownConvention: 0,
      requests: 0,
      linkedTasks: [TASK_1],
      linkDetails: [
        {
          taskId: TASK_1,
          linkSource: 'mcp_read' as const,
          firstLinkedAt: '2026-12-13T08:02:00.000Z',
          lastLinkedAt: '2026-12-13T08:14:00.000Z',
          lastWriteAt: null,
        },
      ],
      connectedSessions: [],
    },
  ];
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SessionsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('SessionsPage cross-channel verification & unmatched guidance (Task 89ce8441)', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });
  afterEach(cleanup);

  test('renders verified cross-channel links, unmatched badges/guidance, linkage filter, per-channel counts, and revoke workflow', async () => {
    let revoked = false;
    mockFetch.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/telemetry/session-links/777/revoke') && init?.method === 'POST') {
        revoked = true;
        return { ok: true, status: 200, json: async () => ({ success: true, revoked: true, linkId: '777' }) } as Response;
      }
      if (url.includes('/telemetry/presence')) {
        return { ok: true, status: 200, json: async () => ({ success: true, whose: 'mine', canWiden: false, sources: SOURCES }) } as Response;
      }
      if (url.includes(`/telemetry/sessions/${REF_MCP_VERIFIED}`)) {
        const row = buildSessions(revoked)[0];
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, scope: 'own', session: row, events: [], truncated: false, actions: [] }),
        } as Response;
      }
      if (url.includes(`/telemetry/sessions/${REF_MCP_UNMATCHED}`)) {
        const row = buildSessions(revoked)[2];
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, scope: 'own', session: row, events: [], truncated: false, actions: [] }),
        } as Response;
      }
      if (url.includes('/telemetry/sessions')) {
        const sessions = buildSessions(revoked);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            scope: 'own',
            whose: 'mine',
            canWiden: false,
            sessions,
            hiddenCount: 0,
            shortCount: 0,
            total: sessions.length,
            offset: 0,
            nextOffset: null,
            nextCursor: null,
          }),
        } as Response;
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const { container } = renderPage();

    // Per-channel counts and verified/unmatched summary visible
    expect(await screen.findByText(/Per-channel rows: Codex: 1, MCP calls: 2 · Verified cross-channel: 2 · Unmatched: 1\./)).toBeInTheDocument();

    // Row indicators: verified cross-channel peer + shared task warning + unmatched badge
    expect(screen.getAllByText(/Verified: Codex .* · shared 2 Tasks/)).toHaveLength(1);
    expect(screen.getByText(/Verified: MCP calls/)).toBeInTheDocument();
    expect(screen.getByText('Unmatched')).toBeInTheDocument();

    // Linkage filter narrows rows cleanly and Clear all resets it
    const linkageSelect = screen.getByLabelText('Linkage');
    await userEvent.selectOptions(linkageSelect, 'unmatched');
    expect(screen.getByText('1 filter active')).toBeInTheDocument();
    expect(screen.queryByText(/rhp_mcpveri/)).not.toBeInTheDocument();
    expect(screen.getByText(/rhp_mcpunma/)).toBeInTheDocument();

    // Expand unmatched row and inspect honest non-fabrication guidance
    await userEvent.click(screen.getByRole('button', { name: /rhp_mcpunma/ }));
    const guidance = await screen.findByTestId('session-unmatched-guidance');
    expect(guidance).toHaveTextContent(/This Board MCP session has no verified native usage link/);
    expect(guidance).toHaveTextContent(/Timestamp overlap, display name, common connector, model, or user alone never creates a match/);
    expect(guidance).toHaveTextContent(/POST \/api\/principals\/me\/brief/);

    await userEvent.click(screen.getByRole('button', { name: /rhp_mcpunma/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();

    // Expand verified MCP row -> inspect peer usage, non-attribution warning, provenance, then revoke link
    await userEvent.click(screen.getByRole('button', { name: /rhp_mcpveri/ }));
    const panel = await screen.findByRole('region', { name: 'Cross-channel verification and task provenance' });
    expect(await within(panel).findByText('Direct Task links (2)')).toBeInTheDocument();
    expect(within(panel).getByText('MCP write')).toBeInTheDocument();
    expect(within(panel).getByText('Bootstrap attestation')).toBeInTheDocument();
    expect(within(panel).getByText(/25,000 all tokens · Models: gpt-5\.3-codex/)).toBeInTheDocument();
    expect(within(panel).getByText(/Full session tokens are kept separate and are never split or assigned exclusively to each Task/)).toBeInTheDocument();

    // Axe accessibility check before mutating state
    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);

    // Revoke link clears peer relationship live
    await userEvent.click(within(panel).getByRole('button', { name: 'Revoke link' }));
    await waitFor(() => {
      expect(screen.getByText(/Verified cross-channel: 0 · Unmatched: 3\./)).toBeInTheDocument();
    });
  });
});
