// @vitest-environment jsdom
/**
 * E1452 (card 3e6f46b8) + E1453 (card 06c00d15):
 *  - Sessions filter bar & KEY legend sit ABOVE Reporting sources tiles.
 *  - Compact tiles show connector-type icon, name, status, active session count, device.
 *  - Sort & group by connector type and device.
 *  - Clicking a tile marks it selected (aria-pressed + selected class), opens details,
 *    and syncs Sessions table filtering; clicking again clears.
 *  - Non-owned sessions rows show external owner mark + clickable Access map link.
 */
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { authenticatedFetch } from '../utils/auth';
import { SessionsPage } from './SessionsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

const CONN_CLAUDE = '11111111-1111-4111-8111-111111111111';
const CONN_CODEX = '22222222-2222-4222-8222-222222222222';
const CONN_AGY = '33333333-3333-4333-8333-333333333333';

const SOURCES = [
  {
    connectorId: CONN_CLAUDE, connectorHandle: 'pc-turbo-claude', connectorDisplayName: 'PC Turbo Claude',
    device: 'PC Turbo', activeSessionCount: 3,
    accountId: 'acct-me', sourceProduct: 'claude-code', adapter: 'claude-code-otlp', adapterVersion: '1.0.0',
    mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-06', policyTier: 0, schemaVersion: '1.2',
    lastSeenAt: '2026-12-06T20:00:00.000Z', firstSeenAt: '2026-12-06T18:00:00.000Z', lastPhase: 'running',
    eventCount: 93914, sessionCount: 107, errorCount: 0, state: 'active' as const, basis: 'envelope' as const,
    connectorFrame: null,
    adapterHealth: [{ source: 'native-envelope', status: 'healthy', reasonCode: null, lastErrorCode: null }],
  },
  {
    connectorId: CONN_CODEX, connectorHandle: 'tolster-codex', connectorDisplayName: 'Tolster Codex',
    device: 'Tolster', activeSessionCount: 1,
    accountId: 'acct-me', sourceProduct: 'codex', adapter: 'codex-otlp', adapterVersion: '1.0.0',
    mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-06', policyTier: 0, schemaVersion: '1.2',
    lastSeenAt: '2026-12-06T19:50:00.000Z', firstSeenAt: '2026-12-06T18:00:00.000Z', lastPhase: 'waiting',
    eventCount: 400, sessionCount: 14, errorCount: 0, state: 'idle' as const, basis: 'envelope' as const,
    connectorFrame: null, adapterHealth: [],
  },
  {
    connectorId: CONN_AGY, connectorHandle: 'mac-agy', connectorDisplayName: 'Brother Mac Antigravity',
    device: 'Mac Studio', activeSessionCount: 0,
    accountId: 'acct-other', sourceProduct: 'antigravity', adapter: 'antigravity-transcript', adapterVersion: '1.0.0',
    mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-12-06', policyTier: 0, schemaVersion: '1.2',
    lastSeenAt: '2026-12-05T14:35:00.000Z', firstSeenAt: '2026-12-05T10:00:00.000Z', lastPhase: 'completed',
    eventCount: 46106, sessionCount: 62, errorCount: 0, state: 'stale' as const, basis: 'envelope' as const,
    connectorFrame: null, adapterHealth: [],
  },
];

const SESSIONS = [
  {
    sessionRef: 'rhp_mineaaaaaaaaaaaaaaaaaaaaaa', connectorId: CONN_CLAUDE, connectorHandle: 'pc-turbo-claude',
    connectorDisplayName: 'PC Turbo Claude', sourceProduct: 'claude-code', state: 'active' as const,
    startedAt: '2026-12-06T19:00:00.000Z', lastSeenAt: '2026-12-06T20:00:00.000Z', lastPhase: 'running',
    eventCount: 25, errorCount: 0, models: ['claude-sonnet-5'], efforts: [], inputTokens: 100, outputTokens: 50,
    totalTokens: 150, allTokens: 150, allTokensUnknownConvention: 0, requests: 2, linkedTasks: [],
    account: { id: 'acct-me', displayName: 'Paula', own: true },
  },
  {
    sessionRef: 'rhp_otherbbbbbbbbbbbbbbbbbbbbb', connectorId: CONN_AGY, connectorHandle: 'mac-agy',
    connectorDisplayName: 'Brother Mac Antigravity', sourceProduct: 'antigravity', state: 'finished' as const,
    startedAt: '2026-12-05T10:00:00.000Z', lastSeenAt: '2026-12-05T14:35:00.000Z', lastPhase: 'completed',
    eventCount: 40, errorCount: 0, models: ['gemini-4-hydrogen-high'], efforts: [], inputTokens: 200, outputTokens: 80,
    totalTokens: 280, allTokens: 280, allTokensUnknownConvention: 0, requests: 4, linkedTasks: [],
    account: { id: 'acct-other', displayName: 'Brother Alex', own: false },
  },
];

let calls: string[] = [];

function wire() {
  calls = [];
  mockFetch.mockImplementation(async (input: string) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/telemetry/presence')) {
      return { ok: true, status: 200, json: async () => ({ success: true, whose: 'all', canWiden: true, sources: SOURCES }) } as Response;
    }
    if (url.includes('/telemetry/sessions')) {
      const parsed = new URL(url, 'https://board.example');
      const cid = parsed.searchParams.get('connectorId');
      const prod = parsed.searchParams.get('sourceProduct');
      const filtered = SESSIONS.filter((s) => (!cid || s.connectorId === cid) && (!prod || s.sourceProduct === prod));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true, whose: 'all', canWiden: true, sessions: filtered,
          hiddenCount: 0, shortCount: 0, total: filtered.length, offset: 0, nextOffset: null, nextCursor: null, shortSession: null,
        }),
      } as Response;
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/notifications?tab=sessions&whose=all']}>
        <SessionsPage embedded />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => { mockFetch.mockReset(); wire(); });
afterEach(cleanup);

describe('E1452 + E1453 Sessions header, compact Reporting sources tiles, and owner links', () => {
  test('d841d490: consolidated filter bar and Key popover trigger appear ABOVE Reporting sources tiles', async () => {
    renderPage();
    const controls = await screen.findByRole('region', { name: 'Session filters and key' });
    const sourcesHeading = screen.getByRole('heading', { name: 'Reporting sources' });
    const sessionsHeading = screen.getByRole('heading', { name: 'Sessions' });
    expect(within(controls).getByLabelText('Search sources or sessions')).toBeInTheDocument();
    expect(within(controls).getByLabelText('Reporter')).toBeInTheDocument();
    expect(within(controls).queryByLabelText('Product')).toBeNull();
    expect(within(controls).getByRole('group', { name: 'Reporting channel filters' })).toBeInTheDocument();
    const keyBtn = within(controls).getByRole('button', { name: 'Key' });
    expect(keyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: 'Session key' })).toBeNull();
    expect(Boolean(controls.compareDocumentPosition(sourcesHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(sourcesHeading.compareDocumentPosition(sessionsHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  test('compact tiles display agent name, status, active session count, device, and icon; clicking selects, opens details, and syncs table', async () => {
    renderPage();
    const claudeBtn = await screen.findByRole('button', { name: /PC Turbo Claude/i });
    expect(within(claudeBtn).getByText('3 active sessions')).toBeInTheDocument();
    expect(within(claudeBtn).getByText('PC Turbo')).toBeInTheDocument();
    expect(within(claudeBtn).getByText('Active')).toBeInTheDocument();
    expect(claudeBtn).toHaveAttribute('aria-pressed', 'false');

    // Compact view hides 7d event count until clicked.
    expect(screen.queryByText('93,914')).not.toBeInTheDocument();

    await userEvent.click(claudeBtn);
    expect(claudeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(claudeBtn).toHaveClass('telemetry-source-tile--selected');

    const details = await screen.findByRole('region', { name: 'Details for PC Turbo Claude (claude-code)' });
    expect(within(details).getByText('93,914')).toBeInTheDocument();
    expect(within(details).getByText('107')).toBeInTheDocument();
    expect(within(details).getByText('native-envelope: healthy')).toBeInTheDocument();

    await waitFor(() => {
      expect(calls.some((u) => u.includes(`connectorId=${CONN_CLAUDE}`) && u.includes('sourceProduct=claude-code'))).toBe(true);
    });
    expect((screen.getByLabelText('Reporter') as HTMLSelectElement).value).toBe(CONN_CLAUDE);
    const chGroup = screen.getByRole('group', { name: 'Reporting channel filters' });
    expect(within(chGroup).getByRole('button', { name: /^Claude Code\b/i })).toHaveAttribute('aria-pressed', 'true');

    // Clicking again clears selection and syncs filters back.
    await userEvent.click(claudeBtn);
    expect(claudeBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('region', { name: /Details for/ })).not.toBeInTheDocument();
    expect((screen.getByLabelText('Reporter') as HTMLSelectElement).value).toBe('');
  });

  test('sort and group controls organize tiles by connector type and by device', async () => {
    renderPage();
    await screen.findByRole('button', { name: /PC Turbo Claude/i });
    await userEvent.selectOptions(screen.getByLabelText('Group sources'), 'device');
    expect(screen.getByRole('heading', { name: /Mac Studio/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /PC Turbo/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Tolster/ })).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Group sources'), 'connector');
    expect(screen.getByRole('heading', { name: /Antigravity/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Claude Code/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Codex/ })).toBeInTheDocument();
  });

  test('non-owned sessions row displays external owner mark and Access map link', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
    const link = within(table).getByRole('link', { name: 'Owned by Brother Alex (not your account) — open in Access map' });
    expect(link).toHaveAttribute('href', '/access-map?centre=account%3Aacct-other');
    expect(within(table).getByText('Other account:')).toBeInTheDocument();
  });

  test('E1492: collapses multi-channel Connector rows into one tile, displays channel chips & filter chips, and states current grouping', async () => {
    const CONN_HERMES = '44444444-4444-4444-8444-444444444444';
    const MULTI_SOURCES = [
      ...SOURCES,
      // Same Connector (PC Turbo Claude) also reports via MCP calls
      {
        ...SOURCES[0],
        sourceProduct: 'mcp',
        adapter: 'relayhall-mcp',
        activeSessionCount: 1,
        sessionCount: 9,
        eventCount: 45,
        lastSeenAt: '2026-12-06T20:01:00.000Z',
      },
      // Separate Hermes Connector reporting both hermes + mcp
      {
        connectorId: CONN_HERMES,
        connectorHandle: 'hermes-main',
        connectorDisplayName: 'Hermes Runner',
        device: 'Oracle Cloud',
        activeSessionCount: 2,
        accountId: 'acct-me',
        sourceProduct: 'hermes',
        adapter: 'hermes-native',
        adapterVersion: '2.0.0',
        mechanism: 'push',
        supportLevel: 'tested',
        lastVerified: '2026-12-06',
        policyTier: 0,
        schemaVersion: '1.2',
        lastSeenAt: '2026-12-06T20:02:00.000Z',
        firstSeenAt: '2026-12-06T18:00:00.000Z',
        lastPhase: 'running',
        eventCount: 1200,
        sessionCount: 18,
        errorCount: 0,
        state: 'active' as const,
        basis: 'envelope' as const,
        connectorFrame: null,
        adapterHealth: [],
      },
      {
        connectorId: CONN_HERMES,
        connectorHandle: 'hermes-main',
        connectorDisplayName: 'Hermes Runner',
        device: 'Oracle Cloud',
        activeSessionCount: 1,
        accountId: 'acct-me',
        sourceProduct: 'mcp',
        adapter: 'relayhall-mcp',
        adapterVersion: null,
        mechanism: 'push',
        supportLevel: 'tested',
        lastVerified: '2026-12-06',
        policyTier: 0,
        schemaVersion: '1.2',
        lastSeenAt: '2026-12-06T20:03:00.000Z',
        firstSeenAt: '2026-12-06T19:00:00.000Z',
        lastPhase: 'running',
        eventCount: 30,
        sessionCount: 4,
        errorCount: 0,
        state: 'active' as const,
        basis: 'envelope' as const,
        connectorFrame: null,
        adapterHealth: [],
      },
    ];
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/telemetry/presence')) {
        return { ok: true, status: 200, json: async () => ({ success: true, whose: 'all', canWiden: true, sources: MULTI_SOURCES }) } as Response;
      }
      if (url.includes('/telemetry/sessions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true, whose: 'all', canWiden: true, sessions: SESSIONS,
            hiddenCount: 0, shortCount: 0, total: SESSIONS.length, offset: 0, nextOffset: null, nextCursor: null, shortSession: null,
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    // Wait for tiles: 6 channel rows -> 4 Connector tiles (PC Turbo Claude, Tolster Codex, Brother Mac, Hermes Runner)
    const hermesTile = await screen.findByRole('button', { name: /Hermes Runner/i });
    const claudeTile = screen.getByRole('button', { name: /PC Turbo Claude/i });
    expect(screen.getAllByRole('button', { name: /Hermes Runner/i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /PC Turbo Claude/i })).toHaveLength(1);

    // Combined active sessions: 2 + 1 = 3 for Hermes Runner; 3 + 1 = 4 for PC Turbo Claude
    expect(within(hermesTile).getByText('3 active sessions')).toBeInTheDocument();
    expect(within(claudeTile).getByText('4 active sessions')).toBeInTheDocument();

    // Channel chips rendered inside each multi-channel tile
    const hermesChannels = within(hermesTile).getByRole('list', { name: 'Reporting channels for Hermes Runner' });
    expect(within(hermesChannels).getByText('Hermes')).toBeInTheDocument();
    expect(within(hermesChannels).getByText('MCP calls')).toBeInTheDocument();

    // Explicit grouping description visible and updates when changed
    expect(screen.getByText(/One tile per Connector.*Current grouping: None \(flat list\)/i)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Group sources'), 'connector');
    expect(screen.getByText(/Current grouping: Connector type/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Hermes/ })).toBeInTheDocument();
    // Collapsed under primary type Hermes/Claude Code — no standalone MCP group card
    expect(screen.queryByRole('heading', { name: /Board calls/ })).not.toBeInTheDocument();

    // Clicking Hermes tile selects Connector across all its channels and exposes channel breakdown
    await userEvent.click(screen.getByRole('button', { name: /Hermes Runner/i }));
    const details = await screen.findByRole('region', { name: 'Details for Hermes Runner (hermes, mcp)' });
    expect(within(details).getByRole('button', { name: /All channels \(2\)/i })).toBeInTheDocument();
    expect(within(details).getByRole('button', { name: /MCP calls/i })).toBeInTheDocument();

    // Channel filter chips filter tiles and sync sourceProduct
    const channelFilters = screen.getByRole('group', { name: 'Reporting channel filters' });
    await userEvent.click(within(channelFilters).getByRole('button', { name: /^MCP calls\b/i }));
    await waitFor(() => {
      expect(calls.some((u) => u.includes('sourceProduct=mcp'))).toBe(true);
    });
    expect(screen.queryByRole('button', { name: /Tolster Codex/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hermes Runner/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /PC Turbo Claude/i })).toBeInTheDocument();
  });

  test('d841d490: .telemetry-source-grouping-note overrides .telemetry-note margin-bottom in telemetry-projection.css', async () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../styles/telemetry-projection.css'),
      'utf8',
    );
    const noteIdx = css.indexOf('.telemetry-note,');
    const groupingRule = '.telemetry-source-grouping-note {';
    const groupingIdx = css.indexOf(groupingRule);
    expect(noteIdx).toBeGreaterThan(-1);
    expect(groupingIdx).toBeGreaterThan(noteIdx);
    const block = css.slice(groupingIdx, css.indexOf('}', groupingIdx));
    expect(block).toMatch(/margin:\s*var\(--space-0\)\s+var\(--space-0\)\s+var\(--space-4\)/);

    renderPage();
    const note = await screen.findByText(/One tile per Connector \(reporting channels combined inside each tile\)/i);
    expect(note).toHaveClass('telemetry-note', 'telemetry-source-grouping-note');
    expect(note.nextElementSibling).toHaveClass('telemetry-source-groups');
  });

  test('d841d490: quick search filters tiles and sessions, Clear all resets active filters, and Key popover toggles accessibly', async () => {
    const { container } = renderPage();
    await screen.findByRole('button', { name: /PC Turbo Claude/i });

    // Key legend popover toggles open and closes cleanly on Escape
    const keyBtn = screen.getByRole('button', { name: 'Key' });
    await userEvent.click(keyBtn);
    expect(keyBtn).toHaveAttribute('aria-expanded', 'true');
    const popover = screen.getByRole('region', { name: 'Session key' });
    expect(within(popover).getByText('Active')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Session key' })).toBeNull();
    expect(keyBtn).toHaveAttribute('aria-expanded', 'false');

    // Quick search filters Reporting sources tiles and loaded Sessions rows
    const searchInput = screen.getByLabelText('Search sources or sessions');
    await userEvent.type(searchInput, 'Brother');
    expect(screen.getByRole('button', { name: /Brother Mac Antigravity/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /PC Turbo Claude/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Matching “Brother” · 1 shown/i)).toBeInTheDocument();
    expect(screen.getByText('1 filter active')).toBeInTheDocument();
    expect(screen.getByText(/rhp_other/)).toBeInTheDocument();
    expect(screen.queryByText(/rhp_mine/)).toBeNull();

    // Clear all resets search + channel filter
    const chGroup = screen.getByRole('group', { name: 'Reporting channel filters' });
    await userEvent.click(within(chGroup).getByRole('button', { name: /^Codex\b/i }));
    expect(screen.getByText('2 filters active')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect((searchInput as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: /PC Turbo Claude/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();

    expect(
      (await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })).violations,
    ).toEqual([]);
  });
});
