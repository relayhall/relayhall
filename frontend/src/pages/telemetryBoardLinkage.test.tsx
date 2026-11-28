// @vitest-environment jsdom
/**
 * Telemetry design v3 section 4.3, plane 4 (TEL-6) on the Sessions and Stats
 * pages:
 *
 *   - Sessions: the legacy reporter-process frame is retired for a source that
 *     is active on its own envelopes (TQ4 A, mutant M-FRAME-1) and kept for a
 *     source that is not; each source shows its adapter health; the session
 *     table adds Duration, All tokens and clickable Linked Tasks.
 *   - Stats: adapter health in Adapter coverage, all tokens per provider, and
 *     a direct link to Usage limits.
 *   - Every addition renders nothing invented when the board sent nothing.
 */
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import { SessionsPage } from './SessionsPage';
import { StatsPage } from './StatsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

const TASK = '44444444-4444-4444-8444-444444444444';
const SOURCE = {
  connectorId: 'conn-1', connectorHandle: 'laptop-reporter', accountId: 'acct-1',
  sourceProduct: 'claude-code', adapter: 'claude-code-otlp', adapterVersion: '1.2.3',
  mechanism: 'push', supportLevel: 'tested', lastVerified: '2026-09-01',
  policyTier: 0, schemaVersion: 'rh.ai.telemetry/1.2',
  lastSeenAt: '2026-11-24T10:00:00.000Z', firstSeenAt: '2026-11-24T09:00:00.000Z',
  lastPhase: 'running', eventCount: 12, sessionCount: 2, errorCount: 0,
  state: 'active' as const, basis: 'envelope' as const,
  connectorFrame: { state: 'stale' as const, receivedAt: '2026-11-14T09:59:00.000Z', kind: 'status' },
  adapterHealth: [
    { source: 'otlp-http', status: 'healthy', reasonCode: null, lastErrorCode: null },
    { source: 'collector', status: 'degraded', reasonCode: 'BINARY_UNAVAILABLE', lastErrorCode: 'BINARY_UNAVAILABLE' },
  ],
};
const SESSION = {
  sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0', connectorId: 'conn-1', connectorHandle: 'laptop-reporter',
  sourceProduct: 'claude-code', state: 'active' as const,
  startedAt: '2026-11-24T09:00:00.000Z', lastSeenAt: '2026-11-24T10:05:00.000Z',
  lastPhase: 'running', eventCount: 6, errorCount: 0, models: ['claude-opus-5'],
  inputTokens: 1200, outputTokens: 340, totalTokens: 1540, allTokens: 9_540, allTokensUnknownConvention: 0, requests: 6,
  linkedTasks: [TASK],
};
const STATS = {
  windowDays: 7, windowStart: '2026-11-17T10:00:00.000Z',
  totals: {
    events: 12, sessions: 2, sources: 1, errors: 0, requests: 12, inputTokens: 1200, outputTokens: 340,
    cachedReadTokens: 10, reasoningTokens: 5, toolTokens: 3, totalTokens: 1540, allTokens: 12_000, allTokensUnknownConvention: 0,
  },
  modelMix: [
    { provider: 'anthropic', model: 'claude-opus-5', events: 6, inputTokens: 1000, outputTokens: 300, totalTokens: 1300, allTokens: 9_000 },
    { provider: 'google', model: 'gemini-4-argon-high', events: 4, inputTokens: 150, outputTokens: 30, totalTokens: 180, allTokens: 2_500 },
    { provider: 'anthropic', model: 'claude-sonnet-5', events: 2, inputTokens: 50, outputTokens: 10, totalTokens: 60, allTokens: 500 },
  ],
  cost: [],
  coverage: [SOURCE],
};

const json = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as Response;

function wire(options: { source?: Record<string, unknown>; session?: Record<string, unknown>; presenceFails?: boolean } = {}) {
  mockFetch.mockImplementation(async (url: string) => {
    const path = String(url);
    if (path.includes('/telemetry/presence')) {
      if (options.presenceFails) return json({ success: false, error: 'Presence could not be read.' }, false, 503);
      return json({ success: true, sources: [{ ...SOURCE, ...options.source }] });
    }
    if (path.includes('/telemetry/stats')) return json({ success: true, ...STATS });
    if (path.includes('/telemetry/sessions')) {
      return json({ success: true, sessions: [{ ...SESSION, ...options.session }], hiddenCount: 0, shortCount: 0, total: 1, offset: 0, nextOffset: null, shortSession: null });
    }
    throw new Error(`unexpected fetch: ${path}`);
  });
}

function renderPage(page: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/sessions']}>{page}</MemoryRouter></QueryClientProvider>);
}

async function axeViolations(container: HTMLElement): Promise<string[]> {
  // Contrast is enforced per Theme by scripts/check-design-contrast.py; jsdom has no layout.
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  return results.violations.map((v) => `${v.id}: ${v.nodes.length} node(s)`);
}

beforeEach(() => { mockFetch.mockReset(); });
afterEach(cleanup);

test('an ACTIVE source never shows the legacy reporter-process frame (TQ4 A, M-FRAME-1)', async () => {
  wire();
  renderPage(<SessionsPage />);
  await screen.findByRole('heading', { name: 'Reporting sources' });
  expect(screen.queryByText(/Reporter process/)).not.toBeInTheDocument();
});

test('a source that is not active keeps its legacy frame beside the state', async () => {
  wire({ source: { state: 'stale', connectorFrame: { state: 'idle', receivedAt: '2026-11-24T09:59:00.000Z', kind: 'status' } } });
  renderPage(<SessionsPage />);
  await screen.findByRole('heading', { name: 'Reporting sources' });
  expect(screen.getByText(/Reporter process idle at/)).toBeInTheDocument();
});

test('each source shows its adapter health: healthy, or degraded with its reason code', async () => {
  wire();
  renderPage(<SessionsPage />);
  const list = await screen.findByRole('list', { name: 'Adapter health for claude-code' });
  expect(within(list).getByText('otlp-http: healthy')).toHaveClass('telemetry-chip--healthy');
  expect(within(list).getByText('collector: degraded: BINARY_UNAVAILABLE')).toHaveClass('telemetry-chip--degraded');
});

test('no adapter health from the board: no list, nothing invented', async () => {
  wire({ source: { adapterHealth: undefined } });
  renderPage(<SessionsPage />);
  await screen.findByRole('heading', { name: 'Reporting sources' });
  expect(screen.queryByRole('list', { name: /Adapter health/ })).not.toBeInTheDocument();
});

test('the session table adds Duration, All tokens and clickable Linked Tasks', async () => {
  wire();
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const headers = within(table).getAllByRole('columnheader').map((th) => th.textContent);
  expect(headers).toEqual(['Session', 'Product', 'Reporter', 'State', 'Started', 'Last seen', 'Models', 'Effort',
    'Duration', 'Events', 'Tokens', 'All tokens', 'Linked Tasks']);
  const row = within(table).getAllByRole('row')[1];
  expect(within(row).getByText('1 h 5 min')).toBeInTheDocument();
  expect(within(row).getByText('9,540')).toBeInTheDocument();
  const link = within(row).getByRole('link', { name: `Open Task ${TASK}` });
  expect(link).toHaveAttribute('href', `/tasks/${TASK}`);
  expect(link).toHaveTextContent(TASK.slice(0, 8));
});

test('a session the board linked to no readable Task, and an older board without the fields, show dashes', async () => {
  wire({ session: { linkedTasks: [], allTokens: undefined } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const cells = within(within(table).getAllByRole('row')[1]).getAllByRole('cell');
  expect(cells[11]).toHaveTextContent('—');
  expect(cells[12]).toHaveTextContent('—');
  expect(within(table).queryByRole('link')).not.toBeInTheDocument();
});

test('Sessions with health, durations and linked Tasks: zero axe violations', async () => {
  wire();
  const { container } = renderPage(<SessionsPage />);
  await screen.findByRole('table', { name: /Reported agent sessions/ });
  expect(await axeViolations(container)).toEqual([]);
});

test('Stats: adapter health in Adapter coverage, all tokens per provider, and a link to Usage limits', async () => {
  wire();
  renderPage(<StatsPage />);
  await screen.findByRole('heading', { name: 'Adapter coverage' });
  const coverage = screen.getByRole('table', { name: /declared coverage labels/ });
  expect(await within(coverage).findByText('collector: degraded: BINARY_UNAVAILABLE')).toBeInTheDocument();
  expect(within(coverage).getByRole('columnheader', { name: 'Health' })).toBeInTheDocument();
  const providers = screen.getByRole('heading', { name: 'All tokens by provider' }).closest('section') as HTMLElement;
  const figures = [...providers.querySelectorAll('.telemetry-stat')].map((stat) => [stat.querySelector('dt')?.textContent, stat.querySelector('dd')?.textContent]);
  expect(figures).toEqual([['anthropic', '9,500'], ['google', '2,500']]);
  expect(screen.getByRole('link', { name: 'Usage limits' })).toHaveAttribute('href', '/usage-limits');
});

test('Stats: a failed presence read leaves the health column dashed and the figures shown', async () => {
  wire({ presenceFails: true });
  renderPage(<StatsPage />);
  await screen.findByRole('heading', { name: 'Adapter coverage' });
  const coverage = screen.getByRole('table', { name: /declared coverage labels/ });
  const cells = within(within(coverage).getAllByRole('row')[1]).getAllByRole('cell');
  expect(cells[7]).toHaveTextContent('—');
  expect(screen.getByRole('heading', { name: 'Usage' })).toBeInTheDocument();
});

test('Stats with health and provider figures: zero axe violations', async () => {
  wire();
  const { container } = renderPage(<StatsPage />);
  await screen.findByRole('heading', { name: 'Adapter coverage' });
  await screen.findByText('collector: degraded: BINARY_UNAVAILABLE');
  expect(await axeViolations(container)).toEqual([]);
});
