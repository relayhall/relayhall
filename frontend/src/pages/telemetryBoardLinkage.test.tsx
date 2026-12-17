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
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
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

test('a source that is not active keeps its legacy frame in the click-to-open details', async () => {
  wire({ source: { state: 'stale', connectorFrame: { state: 'idle', receivedAt: '2026-11-24T09:59:00.000Z', kind: 'status' } } });
  renderPage(<SessionsPage />);
  await screen.findByRole('heading', { name: 'Reporting sources' });
  expect(screen.queryByText(/Reporter process idle at/)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /laptop-reporter/i }));
  expect(await screen.findByText(/Reporter process idle at/)).toBeInTheDocument();
});

test('each source shows its adapter health in details on click: healthy, or degraded with its reason code', async () => {
  wire();
  renderPage(<SessionsPage />);
  await screen.findByRole('heading', { name: 'Reporting sources' });
  // Compact tiles hide adapter health pills until clicked (E1453).
  expect(screen.queryByRole('list', { name: /Connector health for/ })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /laptop-reporter/i }));
  const list = await screen.findByRole('list', { name: /^Connector health for .* \(shared by every product it reports\)$/ });
  expect(within(list).getByText('otlp-http: healthy')).toHaveClass('telemetry-chip--healthy');
  expect(within(list).getByText('collector: degraded: BINARY_UNAVAILABLE')).toHaveClass('telemetry-chip--degraded');
});

test('no adapter health from the board: no list, nothing invented', async () => {
  wire({ source: { adapterHealth: undefined } });
  renderPage(<SessionsPage />);
  await screen.findByRole('heading', { name: 'Reporting sources' });
  expect(screen.queryByRole('list', { name: /Connector health/ })).not.toBeInTheDocument();
});

// Card 802d42a3 (E1216): a declared not-collected collector, and one that stopped reporting.
test('a collector declared off reads "quota not collected"; a silent one "no recent report"; neither is degraded', async () => {
  wire({ source: { adapterHealth: [
    { source: 'otlp-http', status: 'healthy', reasonCode: null, lastErrorCode: null },
    { source: 'collector', status: 'not-collected', reasonCode: 'COLLECTOR_NOT_CONFIGURED', lastErrorCode: 'QUOTA_WINDOWS_UNAVAILABLE' },
  ] } });
  renderPage(<SessionsPage />);
  await userEvent.click(await screen.findByRole('button', { name: /laptop-reporter/i }));
  const list = await screen.findByRole('list', { name: /^Connector health for / });
  const chip = within(list).getByText('collector: quota not collected');
  expect(chip).not.toHaveClass('telemetry-chip--degraded');
  expect(within(list).queryByText(/degraded/)).not.toBeInTheDocument();
  cleanup();
  wire({ source: { adapterHealth: [{ source: 'collector', status: 'stale', reasonCode: null, lastErrorCode: null }] } });
  renderPage(<SessionsPage />);
  await userEvent.click(await screen.findByRole('button', { name: /laptop-reporter/i }));
  const stale = await screen.findByRole('list', { name: /^Connector health for / });
  expect(within(stale).getByText('collector: no recent report')).toHaveClass('telemetry-chip--unknown');
});

// Card 8da753a7: an mcp row is board-call presence and SAYS so instead of blank columns.
test('an mcp session row says it is board-call presence; models and tokens come from the harness source', async () => {
  wire({ session: { sourceProduct: 'mcp', models: [], inputTokens: null, outputTokens: null, totalTokens: 0, allTokens: undefined, linkedTasks: [] } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const row = within(table).getAllByRole('row')[1];
  expect(within(row).getByText('board calls only')).toBeInTheDocument();
  expect(screen.getByText('MCP board calls report activity. For models and tokens, check the native runtime reporter and its adapter health.'))
    .toBeInTheDocument();
});

test('a harness session row shows no mcp note', async () => {
  wire();
  renderPage(<SessionsPage />);
  await screen.findByRole('table', { name: /Reported agent sessions/ });
  expect(screen.queryByText(/MCP board calls report activity/)).not.toBeInTheDocument();
  expect(screen.queryByText('board calls only')).not.toBeInTheDocument();
});

test('the session table adds Duration, All tokens and clickable Linked Tasks', async () => {
  wire();
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const headers = within(table).getAllByRole('columnheader').map((th) => th.textContent);
  // Card 3e6f46b8: the order a reader scans (State and Product next to the Session; Started and Effort moved right).
  expect(headers).toEqual(['Session', 'State', 'Product', 'Reporter', 'Last seen', 'Models',
    'Duration', 'Events', 'Input + output', 'All tokens', 'Started', 'Effort', 'Linked Tasks']);
  const row = within(table).getAllByRole('row')[1];
  expect(within(row).getByText('1 h 5 min')).toBeInTheDocument();
  expect(within(row).getByRole('cell', { name: '9,540 Reported subtotal' })).toBeInTheDocument();
  const link = within(row).getByRole('link', { name: `Open Task ${TASK}` });
  expect(link).toHaveAttribute('href', `/tasks/${TASK}`);
  expect(link).toHaveTextContent(TASK.slice(0, 8));
});

test('a session the board linked to no readable Task, and an older board without the fields, show dashes', async () => {
  wire({ session: { linkedTasks: [], allTokens: undefined } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  // The Session cell is the row header (card 3e6f46b8), so the cells start at State.
  const cells = within(within(table).getAllByRole('row')[1]).getAllByRole('cell');
  expect(cells[8]).toHaveTextContent('—');
  expect(cells[11]).toHaveTextContent('—');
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

// ── Sessions table design (card 3e6f46b8) ─────────────────────────────────

const manyTasks = (n: number) => Array.from({ length: n }, (_, i) => `${String(i).padStart(8, '0')}-4444-4444-8444-444444444444`);

test('a row with 32 linked Tasks shows 3 links and "+29"; unfolding shows all 32 in the same cell', async () => {
  wire({ session: { linkedTasks: manyTasks(32) } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const row = within(table).getAllByRole('row')[1];
  expect(within(row).getAllByRole('link', { name: /^Open Task / })).toHaveLength(3);
  const more = within(row).getByRole('button', { name: '+29, show all 32 linked Tasks' });
  expect(more).toHaveTextContent('+29');
  await userEvent.click(more);
  expect(within(row).getAllByRole('link', { name: /^Open Task / })).toHaveLength(32);
  expect(more).toHaveAttribute('aria-expanded', 'true');
  expect(more).toHaveAccessibleName('Show fewer linked Tasks');
});

test('an mcp row renders the "board calls only" marker, not a model chip', async () => {
  wire({ session: { sourceProduct: 'mcp', models: [], linkedTasks: [] } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const row = within(table).getAllByRole('row')[1];
  expect(within(row).getByText('board calls only')).toHaveClass('model-chip-marker');
  expect(row.querySelector('.model-chip')).toBeNull();
});

test('models are chips in an unfolding list; State and Product are icons with words; the Session cell is the row header', async () => {
  wire({ session: { sourceProduct: 'antigravity', efforts: [], models: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium', 'claude-sonnet-5-5'] } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const row = within(table).getAllByRole('row')[1];
  expect(within(row).getByRole('rowheader')).toHaveTextContent(/^rhp_abcdefghij/);
  expect(within(row).getByTitle('gemini-4-hydrogen-high')).toHaveTextContent('gemini-4-hydrogen, effort high');
  expect(within(row).queryByTitle('gemini-4-hydrogen-medium')).toBeNull();
  await userEvent.click(within(row).getByRole('button', { name: '+2, show all 3 models' }));
  expect(within(row).getByTitle('gemini-4-hydrogen-medium')).toHaveTextContent('gemini-4-hydrogen, effort medium');
  // C1: a Claude model in an Antigravity row has no effort suffix, so it stays whole.
  expect(within(row).getByTitle('claude-sonnet-5-5')).toHaveTextContent(/^claude-sonnet-5-5$/);
  expect(within(row).getAllByRole('cell')[0]).toHaveTextContent('Active — reporting now');
  expect(within(row).getAllByRole('cell')[1]).toHaveTextContent('Antigravity');
  // C3: the key is available on the page, in words (inside the Key popover).
  await userEvent.click(screen.getByRole('button', { name: 'Key' }));
  expect(within(screen.getByRole('list', { name: 'Session states' })).getByText('Stale')).toBeInTheDocument();
  expect(within(screen.getByRole('list', { name: 'Products' })).getByText('Antigravity')).toBeInTheDocument();
});

test('C1: a codex row keeps a real name ending in -max whole', async () => {
  wire({ session: { sourceProduct: 'codex', efforts: [], models: ['gpt-5-1-codex-max'] } });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const chip = within(table).getByTitle('gpt-5-1-codex-max');
  expect(chip).toHaveTextContent(/^gpt-5-1-codex-max$/);
  expect(chip.querySelector('.model-chip-effort')).toBeNull();
});

test('the Sessions table pins Session and State and bounds its inline frame', async () => {
  wire();
  renderPage(<SessionsPage />);
  const region = await screen.findByRole('region', { name: 'Reported agent sessions (table)' });
  const frame = region.closest('.scroll-table')!;
  expect(frame).toHaveAttribute('data-sticky-columns', '2');
  expect(frame).toHaveAttribute('data-bounded');
});

test('C4: the column-header look is scoped to the header row, so the row-header Session cell reads as a cell', () => {
  // jsdom applies no stylesheet, so the rule itself is read; the rendered census reads the computed style.
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../styles/telemetry-projection.css'), 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selectors, body]) => ({
    selectors: selectors.split(',').map((selector) => selector.trim()).filter(Boolean), body,
  }));
  const headerLook = rules.filter((rule) => /text-transform:\s*uppercase/.test(rule.body) && rule.selectors.some((sel) => sel.startsWith('.telemetry-table')));
  expect(headerLook.length).toBeGreaterThan(0);
  for (const rule of headerLook) {
    for (const selector of rule.selectors) {
      // Either the header row, or a table that is not the Sessions table.
      expect(/thead th$/.test(selector) || selector.includes(':not(.telemetry-table--sessions)')).toBe(true);
    }
  }
});

test('RELAYHAL-86: Linked Tasks wraps multi-item provenance pills cleanly without unclipped shrink overlap (collapsed & unfolded)', async () => {
  const telemetryCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../styles/telemetry-projection.css'), 'utf-8');
  const overflowCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../components/ui/OverflowList.css'), 'utf-8');
  expect(overflowCss).toMatch(/\.overflow-list-item\s*\{[^}]*overflow:\s*hidden/s);
  expect(telemetryCss).toMatch(/\.telemetry-session-linked\s+\.overflow-list-items\s*\{[^}]*flex-wrap:\s*wrap/s);
  expect(telemetryCss).toMatch(/\.telemetry-session-linked\s+\.overflow-list-item\s*\{[^}]*flex:\s*0\s+0\s+auto/s);
  expect(telemetryCss).toMatch(/\.telemetry-linked-task-chip\s*\{[^}]*max-inline-size:\s*100%/s);

  const manyTaskIds = Array.from({ length: 32 }, (_, i) => `008d6ef${i.toString(16).padStart(1, '0')}-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const sources = ['mcp_write', 'mcp_read', 'envelope_correlation'] as const;
  wire({
    session: {
      linkedTasks: manyTaskIds,
      linkDetails: manyTaskIds.map((taskId, i) => ({
        taskId,
        linkSource: sources[i % sources.length],
        confidence: 'medium',
        linkedAt: '2026-12-16T10:00:00.000Z',
      })),
    },
  });
  renderPage(<SessionsPage />);
  const table = await screen.findByRole('table', { name: /Reported agent sessions/ });
  const linkedCell = table.querySelector('td.telemetry-session-linked') as HTMLElement;
  expect(linkedCell).toBeTruthy();
  expect(within(linkedCell).getAllByRole('link')).toHaveLength(3);
  expect(within(linkedCell).getByText('MCP write')).toBeInTheDocument();
  expect(within(linkedCell).getAllByText('MCP read').length).toBeGreaterThanOrEqual(1);

  const toggle = within(linkedCell).getByRole('button', { name: '+29, show all 32 linked Tasks' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  toggle.focus();
  await userEvent.keyboard('{Enter}');
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(toggle).toHaveAccessibleName('Show fewer linked Tasks');
  expect(within(linkedCell).getAllByRole('link')).toHaveLength(32);
  await userEvent.keyboard('{Enter}');
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(within(linkedCell).getAllByRole('link')).toHaveLength(3);
});
