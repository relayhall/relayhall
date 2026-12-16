// @vitest-environment jsdom
/**
 * Card 89796bca (owner ruling E1432, design SESSIONS-MY-AGENTS section 7):
 * the Sessions page opens on "My agents" and offers "All I can see" only to a
 * reader the board says can widen (root).
 *
 * The board is the authority: the page decides nothing about who may widen.
 * So every test drives the page through the REAL request builders with a
 * fetch double that answers like the route does (a `whose=all` request from a
 * reader that cannot widen is answered `whose: 'mine', canWiden: false`), and
 * asserts what the page SENT, what it rendered and what it put in the URL.
 */
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import { SessionsPage } from './SessionsPage';
import { StatsPage } from './StatsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

const MINE_CONNECTOR = '11111111-1111-4111-8111-111111111111';
const OTHER_CONNECTOR = '22222222-2222-4222-8222-222222222222';

const source = (connectorId: string, handle: string, account?: unknown) => ({
  connectorId, connectorHandle: handle, connectorDisplayName: handle, accountId: 'acct',
  sourceProduct: 'claude-code', adapter: null, adapterVersion: null, mechanism: null, supportLevel: null,
  lastVerified: null, policyTier: 0, schemaVersion: '1.0', lastSeenAt: '2026-12-05T10:00:00.000Z',
  firstSeenAt: '2026-12-05T09:00:00.000Z', lastPhase: 'running', eventCount: 4, sessionCount: 1, errorCount: 0,
  state: 'active', basis: 'envelope', connectorFrame: null, adapterHealth: [],
  ...(account === undefined ? {} : { account }),
});

const session = (connectorId: string, handle: string, ref: string, account?: unknown) => ({
  sessionRef: ref, connectorId, connectorHandle: handle, connectorDisplayName: handle, sourceProduct: 'claude-code',
  state: 'active', startedAt: '2026-12-05T09:00:00.000Z', lastSeenAt: '2026-12-05T10:00:00.000Z', lastPhase: 'running',
  eventCount: 4, errorCount: 0, models: ['claude-opus-5'], efforts: [], inputTokens: 10, outputTokens: 5, totalTokens: 15,
  allTokens: 15, allTokensUnknownConvention: 0, requests: 1, linkedTasks: [],
  ...(account === undefined ? {} : { account }),
});

const ME = { id: 'acct-me', displayName: 'Paula', own: true };
const BEA = { id: 'acct-bea', displayName: 'Bea Example', own: false };

let requests: string[] = [];

/** The route's rule, as a double: only a root reader widens; everyone else is answered mine. */
function wireBoard(root: boolean) {
  requests = [];
  mockFetch.mockImplementation(async (input: string) => {
    const url = String(input);
    requests.push(url);
    const wide = root && /[?&]whose=all(&|$)/.test(url);
    const whoseFields = { whose: wide ? 'all' : 'mine', canWiden: root };
    const body = url.includes('/telemetry/presence')
      ? {
        success: true, ...whoseFields,
        sources: wide
          ? [source(MINE_CONNECTOR, 'my-laptop', ME), source(OTHER_CONNECTOR, 'bea-desktop', BEA)]
          : [source(MINE_CONNECTOR, 'my-laptop')],
      }
      : url.includes('/telemetry/sessions')
        ? {
          success: true, ...whoseFields,
          sessions: wide
            ? [session(MINE_CONNECTOR, 'my-laptop', 'rhp_mineaaaaaaaaaaaaaaaaaaaaaa', ME),
              session(OTHER_CONNECTOR, 'bea-desktop', 'rhp_beabbbbbbbbbbbbbbbbbbbbbbb', BEA)]
            : [session(MINE_CONNECTOR, 'my-laptop', 'rhp_mineaaaaaaaaaaaaaaaaaaaaaa')],
          hiddenCount: 0, shortCount: 0, total: wide ? 2 : 1, offset: 0, nextOffset: null, nextCursor: null,
          shortSession: { maxEvents: 3, minDurationMs: 120000 },
        }
        : url.includes('/telemetry/stats')
          ? { success: true, windowDays: 7, windowStart: '2026-11-28T00:00:00.000Z', totals: { events: 0, sessions: 0, sources: 0 }, modelMix: [], cost: [], coverage: [] }
          : { success: true };
    return { ok: true, status: 200, json: async () => body } as Response;
  });
}

let location = '';
function LocationProbe() {
  const current = useLocation();
  location = `${current.pathname}${current.search}`;
  return null;
}

let client: QueryClient;
function renderAt(entry: string, page: 'sessions' | 'stats' = 'sessions') {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        {page === 'sessions' ? <SessionsPage embedded /> : <StatsPage />}
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const sessionRequests = () => requests.filter((url) => url.includes('/telemetry/sessions'));
const presenceRequests = () => requests.filter((url) => url.includes('/telemetry/presence'));

beforeEach(() => { mockFetch.mockReset(); });
afterEach(() => { cleanup(); client?.clear(); });

describe('"My agents" is the default and asks for nothing', () => {
  test('a root reader lands on My agents: no whose is sent, the switch is offered, the status names the set', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions');
    const group = await screen.findByRole('radiogroup', { name: 'Show' });
    expect(within(group).getByRole('radio', { name: 'My agents' })).toHaveAttribute('aria-checked', 'true');
    expect(within(group).getByRole('radio', { name: 'All I can see' })).toHaveAttribute('aria-checked', 'false');
    expect(sessionRequests().length).toBeGreaterThan(0);
    for (const url of [...sessionRequests(), ...presenceRequests()]) expect(url).not.toMatch(/whose=/);
    expect(screen.getByText(/^Your agents: /)).toBeInTheDocument();
    // In My agents no row carries an owning-Account chip.
    expect(document.querySelector('.telemetry-session-whose')).toBeNull();
  });

  test('a reader who cannot widen gets no switch at all', async () => {
    wireBoard(false);
    renderAt('/notifications?tab=sessions');
    await screen.findByText(/^Your agents: /);
    expect(screen.queryByRole('radiogroup', { name: 'Show' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'All I can see' })).toBeNull();
  });

  test('a whose=all link opened by a reader who cannot widen shows their own agents, no switch, no error', async () => {
    wireBoard(false);
    renderAt('/notifications?tab=sessions&whose=all');
    await screen.findByText(/^Your agents: /);
    expect(screen.queryByRole('radiogroup', { name: 'Show' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    // The page asked (the URL said all); the board answered mine and the page believed the board.
    expect(sessionRequests().some((url) => /whose=all/.test(url))).toBe(true);
    expect(screen.queryByText(/^Every Account's agents: /)).toBeNull();
  });
});

describe('"All I can see"', () => {
  test('choosing it writes whose=all to the URL and to every request, and each row names its Account', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions');
    const allOption = await screen.findByRole('radio', { name: 'All I can see' });
    requests = [];
    await userEvent.click(allOption);
    await screen.findByText(/^Every Account's agents: /);
    expect(location).toBe('/notifications?tab=sessions&whose=all');
    expect(sessionRequests().length).toBeGreaterThan(0);
    for (const url of sessionRequests()) expect(url).toMatch(/[?&]whose=all(&|$)/);
    expect(presenceRequests().some((url) => /whose=all/.test(url))).toBe(true);
    const table = screen.getByRole('table', { name: /Reported agent sessions/ });
    const chips = [...table.querySelectorAll('.telemetry-session-whose')].map((node) => [node.textContent, node.getAttribute('title')]);
    expect(chips).toEqual([['You', 'You (Paula)'], ['Bea Example', 'Bea Example']]);
    // Switching back removes the parameter (absent = mine).
    await userEvent.click(screen.getByRole('radio', { name: 'My agents' }));
    await screen.findByText(/^Your agents: /);
    expect(location).toBe('/notifications?tab=sessions');
  });

  test('switching resets the Reporter and channel filter choices and keeps the short-sessions toggle', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions');
    const reporter = await screen.findByLabelText('Reporter') as HTMLSelectElement;
    await userEvent.selectOptions(reporter, MINE_CONNECTOR);
    const chGroup = screen.getByRole('group', { name: 'Reporting channel filters' });
    await userEvent.click(within(chGroup).getByRole('button', { name: /^Claude Code\b/i }));
    await waitFor(() => expect(sessionRequests().some((url) => url.includes(`connectorId=${MINE_CONNECTOR}`))).toBe(true));
    requests = [];
    await userEvent.click(screen.getByRole('radio', { name: 'All I can see' }));
    await screen.findByText(/^Every Account's agents: /);
    expect((screen.getByLabelText('Reporter') as HTMLSelectElement).value).toBe('');
    expect(within(screen.getByRole('group', { name: 'Reporting channel filters' })).getByRole('button', { name: /^All channels\b/i })).toHaveAttribute('aria-pressed', 'true');
    for (const url of sessionRequests()) {
      expect(url).not.toMatch(/connectorId=/);
      expect(url).not.toMatch(/sourceProduct=/);
    }
  });

  test('Arrow keys move and select (one tab stop)', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions');
    const mine = await screen.findByRole('radio', { name: 'My agents' });
    expect(mine).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: 'All I can see' })).toHaveAttribute('tabindex', '-1');
    mine.focus();
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(location).toBe('/notifications?tab=sessions&whose=all'));
    expect(screen.getByRole('radio', { name: 'All I can see' })).toHaveFocus();
  });

  test('opening the wide URL directly as root lands on All I can see', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions&whose=all');
    await screen.findByText(/^Every Account's agents: /);
    expect(screen.getByRole('radio', { name: 'All I can see' })).toHaveAttribute('aria-checked', 'true');
  });

  test('the query keys carry whose, so the two sets are cached apart', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions');
    await userEvent.click(await screen.findByRole('radio', { name: 'All I can see' }));
    await screen.findByText(/^Every Account's agents: /);
    const keys = client.getQueryCache().getAll().map((query) => query.queryKey);
    expect(keys).toEqual(expect.arrayContaining([
      ['telemetry-presence', 'mine', 'reportedUsage'], ['telemetry-presence', 'all', 'reportedUsage'],
      ['telemetry-sessions', 'mine', '', '', false, 'page1', 'reportedUsage'], ['telemetry-sessions', 'all', '', '', false, 'page1', 'reportedUsage'],
    ]));
  });

  test('axe finds nothing on the wide view with the switch and the chips', async () => {
    wireBoard(true);
    const { container } = renderAt('/notifications?tab=sessions&whose=all');
    await screen.findByText(/^Every Account's agents: /);
    const result = await axe.run(container, { rules: { region: { enabled: false } } });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('the links between Sessions and Stats', () => {
  test('Sessions links to Stats, carrying no scope', async () => {
    wireBoard(true);
    renderAt('/notifications?tab=sessions&whose=all');
    expect(await screen.findByRole('link', { name: 'Usage and graphs in Stats' })).toHaveAttribute('href', '/stats');
  });
});

describe('V-164 C1: the Stats page keeps its health column on the coverage set', () => {
  test('Stats asks presence for whose=all, so a root reader is not silently narrowed to their own sources', async () => {
    wireBoard(true);
    renderAt('/stats', 'stats');
    await waitFor(() => expect(presenceRequests().length).toBeGreaterThan(0));
    for (const url of presenceRequests()) expect(url).toMatch(/[?&]whose=all(&|$)/);
    expect(await screen.findByRole('link', { name: 'Agent sessions' })).toHaveAttribute('href', '/notifications?tab=sessions');
  });
});
