// @vitest-environment jsdom
// Telemetry design v3 section 4.3 (plane 4): "Agent Sessions & Spend" on Task
// details — loading, refusal and nothing-linked are three statements; the
// nudge only for an In Progress Task with no active and a stale session; the
// summary strip; the linked sessions; and "Not shown" wherever the server
// withheld identity or spend (no services:read).
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { TaskAgentSessionsPanel } from './TaskAgentSessionsPanel';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const id = '44444444-4444-4444-8444-444444444444';
const OBSERVED = new Date().toISOString();
const ago = (ms: number) => new Date(Date.parse(OBSERVED) - ms).toISOString();
const session = (state: string, lastSeenMsAgo: number, extra: Record<string, unknown> = {}) => ({
  sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0', connectorId: '33333333-3333-4333-8333-333333333333', sourceProduct: 'claude-code',
  state, by: { kind: 'connector', label: 'Workstation Claude' }, linkSource: 'mcp_write',
  startedAt: ago(lastSeenMsAgo + 3_600_000), lastSeenAt: ago(lastSeenMsAgo), lastWriteAt: null, durationMs: 3_600_000,
  models: ['claude-opus-5'], efforts: ['high'], allTokens: 42_100, allTokensUnknownConvention: 0,
  cost: [{ currency: 'USD', basis: 'estimated', amount: '1.250000', events: 4 }], ...extra,
});
const page = (sessions: Array<ReturnType<typeof session>>, extra: Record<string, unknown> = {}) => {
  const count = (state: string) => sessions.filter(s => s.state === state).length;
  return {
    success: true, observedAt: OBSERVED, staleAfterMs: 540000, taskId: id,
    activeCount: count('active'), idleCount: count('idle'), staleCount: count('stale'), finishedCount: count('finished'),
    state: sessions.length === 0 ? 'none' : count('active') ? 'active' : count('stale') ? 'stale' : 'finished',
    needsAttention: count('active') === 0 && count('stale') > 0, sessions, truncated: false,
    totals: { wallClockMs: 5_400_000, sessionRunMs: 7_200_000, allTokens: 84_200, allTokensUnknownConvention: 0,
      models: ['claude-opus-5', 'gemini-4-argon-high'], efforts: ['high'], cost: [{ currency: 'USD', basis: 'estimated', amount: '2.500000', events: 8 }] },
    total: sessions.length, offset: 0, limit: 50, nextOffset: null, ...extra,
  };
};
const response = (value: unknown, ok = true, status = 200) => ({ ok, status, json: async () => value }) as Response;
const panel = (status = 'in-progress') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><main><TaskAgentSessionsPanel task={{ id, status } as never} /></main></QueryClientProvider>);
};

beforeEach(() => { vi.mocked(authenticatedFetch).mockReset(); });
afterEach(cleanup);

test('loading is said as loading', () => {
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => {}));
  panel();
  expect(screen.getByRole('heading', { name: 'Agent Sessions & Spend' })).toBeInTheDocument();
  expect(screen.getByText('Loading agent sessions…')).toBeInTheDocument();
  // No live region: the Task page's own alerts and status lines stay the only ones.
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

test('a refusal is an error, never "no session linked"', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response({ success: false, code: 'TASK_SESSION_ACTIVITY_UNAVAILABLE' }, false, 503));
  panel();
  expect(await screen.findByText('Agent sessions could not be read.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByText(/No agent session is linked/)).not.toBeInTheDocument();
});

test('no telemetry is a neutral statement: no strip, no nudge, no table', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([])));
  const { container } = panel();
  expect(await screen.findByText(/No agent session is linked to this Task/)).toBeInTheDocument();
  expect(container.querySelector('.telemetry-nudge')).toBeNull();
  expect(container.querySelector('table')).toBeNull();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('the summary strip and the linked sessions, with cost and its basis', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([session('active', 30_000), session('finished', 7_200_000)])));
  panel();
  await screen.findByRole('table');
  const term = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
  expect(term('Active')).toBe('1');
  expect(term('Stale')).toBe('0');
  expect(term('Total sessions')).toBe('2');
  expect(term('Wall-clock time')).toBe('1 h 30 min');
  expect(term('Summed session duration')).toBe('2 h');
  expect(term('All tokens')).toBe('84,200');
  const modelsList = screen.getByRole('list', { name: 'Models used' });
  expect(within(modelsList).getAllByRole('listitem').map(item => item.textContent)).toEqual([
    'claude-opus-5',
    'gemini-4-argon-high',
  ]);
  expect(term('Efforts')).toBe('high');
  expect(term('Estimated cost')).toBe('2.5 USD (estimated)');
  const rows = within(screen.getByRole('table')).getAllByRole('row');
  expect(rows).toHaveLength(3);
  expect(rows[1]).toHaveTextContent('Workstation Claude');
  expect(rows[1]).toHaveTextContent('MCP write');
  expect(within(rows[1]).getAllByText(/^\d{2}\/\d{2}\/\d{4}, \d{2}:\d{2}$/).every(node => node.tagName === 'TIME')).toBe(true);
  expect(screen.queryByText(/No agent session is active/)).not.toBeInTheDocument();
});

test('a Shepherd run says so, and a role the panel does not know says nothing (TRM Shepherd execution delta v2 section 6)', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([
    session('active', 30_000, { by: { kind: 'agent', label: 'Workstation Claude run agent' }, agentRole: 'shepherd' }),
    session('finished', 7_200_000, { by: { kind: 'agent', label: 'Workstation Claude run agent' }, agentRole: 'admin' }),
    session('finished', 7_300_000),
  ])));
  panel();
  await screen.findByRole('table');
  const rows = within(screen.getByRole('table')).getAllByRole('row');
  expect(rows[1]).toHaveTextContent('Workstation Claude run agent (Shepherd run)');
  expect(rows[2]).toHaveTextContent('Workstation Claude run agent');
  expect(rows[2]).not.toHaveTextContent('run)');
  expect(rows[3]).toHaveTextContent('Workstation Claude');
  expect(rows[3]).not.toHaveTextContent('run)');
});

test('In Progress with no active and a stale session: the nudge/restart banner', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([session('stale', 14 * 60_000)])));
  const { container } = panel('in-progress');
  await screen.findByRole('table');
  expect(container.querySelector('.telemetry-nudge')).toHaveTextContent(
    'No agent session is active on this In Progress Task. 1 stale session, last seen 14 min ago. Nudge or restart the agent.');
});

test('the nudge is for In Progress only', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([session('stale', 14 * 60_000)])));
  const { container } = panel('review');
  await screen.findByRole('table');
  expect(container.querySelector('.telemetry-nudge')).toBeNull();
});

test('without services:read: counts and times, and "Not shown" for who, models, tokens and cost', async () => {
  const hidden = session('active', 30_000, { sessionRef: null, connectorId: null, by: { kind: 'hidden', label: null },
    models: [], efforts: [], allTokens: null, allTokensUnknownConvention: null, cost: [] });
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([hidden], {
    totals: { wallClockMs: 3_600_000, sessionRunMs: 3_600_000, allTokens: null, allTokensUnknownConvention: null, models: [], efforts: [], cost: [] },
  })));
  panel();
  await screen.findByRole('table');
  const term = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
  expect(term('Active')).toBe('1');
  for (const label of ['All tokens', 'Models', 'Efforts', 'Estimated cost']) expect(term(label)).toBe('Not shown');
  const row = within(screen.getByRole('table')).getAllByRole('row')[1];
  expect(within(row).getAllByText('Not shown')).toHaveLength(4);
  expect(row).not.toHaveTextContent('rhp_');
});

test('the URL asks for finished sessions too, one page of 50', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([])));
  panel();
  await screen.findByText(/No agent session is linked/);
  expect(String(vi.mocked(authenticatedFetch).mock.calls[0][0])).toContain(`/tasks/${id}/sessions?includeFinished=true&limit=50`);
});

test('a longer list says it shows a page', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([session('active', 30_000)], { total: 60, nextOffset: 50 })));
  panel();
  expect(await screen.findByText('Showing the 1 most recently active of 60 linked sessions.')).toBeInTheDocument();
});

test('axe: no violations, populated with the nudge', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([session('stale', 14 * 60_000)])));
  const { container } = panel();
  await screen.findByRole('table');
  // jsdom has no layout engine, so contrast is enforced per Theme by
  // scripts/check-design-contrast.py, not here.
  const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map(v => v.id)).toEqual([]);
});

test('E1504: separates 7 scalar KPIs from categorical Models & Efforts chips without stretching KPI tiles', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([
    session('active', 30_000),
    session('finished', 3_600_000),
    session('finished', 7_200_000),
  ], {
    totals: {
      wallClockMs: 75_240_000,
      sessionRunMs: 78_720_000,
      allTokens: 151_385_211,
      allTokensUnknownConvention: 0,
      models: ['gemini-4-carbon-medium', 'gemini-4-hydrogen-high', 'gemini-4-neon-high', 'gemini-4-neon-medium'],
      efforts: [],
      cost: [],
    },
  })));
  const { container } = panel('in-progress');
  await screen.findByRole('table');
  expect(container.querySelectorAll('.telemetry-task-kpi')).toHaveLength(7);
  const modelsList = screen.getByRole('list', { name: 'Models used' });
  const chips = within(modelsList).getAllByRole('listitem');
  expect(chips).toHaveLength(4);
  for (const chip of chips) {
    expect(chip.querySelector('.model-chip')).not.toBeNull();
  }
  expect(screen.getByText('Efforts', { selector: 'dt' }).nextElementSibling?.textContent).toBe('—');
  expect(screen.getByRole('button', { name: 'Help: Agent Sessions and Spend' })).toBeInTheDocument();
  const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map(v => v.id)).toEqual([]);
});

test('V-190 b: two TaskAgentSessionsPanel instances on one page emit unique model-list DOM ids', async () => {
  const secondId = '55555555-5555-4555-8555-555555555555';
  vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
    const taskId = String(url).includes(secondId) ? secondId : id;
    return response({
      ...page([session('active', 10_000, { models: ['claude-opus-5', 'gpt-6.1-sol'] })]),
      taskId,
    });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <main>
        <TaskAgentSessionsPanel task={{ id, status: 'in-progress' } as never} />
        <TaskAgentSessionsPanel task={{ id: secondId, status: 'todo' } as never} />
      </main>
    </QueryClientProvider>,
  );
  let toggles: HTMLElement[] = [];
  await waitFor(() => {
    toggles = screen.getAllByRole('button', { name: /\+1, show all 2 models/ });
    expect(toggles).toHaveLength(2);
  });
  const ids = Array.from(container.querySelectorAll('[id^="task-session-models-"]')).map((el) => el.id);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  for (let i = 0; i < toggles.length; i += 1) {
    expect(toggles[i]).toHaveAttribute('aria-controls', ids[i]);
  }
});

test('Task 89ce8441: renders verified connected native peer usage separately from direct totals with multi-task non-attribution caveat', async () => {
  const mcpSession = session('active', 20_000, {
    sourceProduct: 'mcp',
    models: [],
    efforts: [],
    allTokens: 0,
    cost: [],
    connectedPeers: [{
      linkId: '888',
      connectorId: '33333333-3333-4333-8333-333333333333',
      sourceProduct: 'codex',
      sessionRef: 'rhp_codexpeer111111111111111111',
      bindingSource: 'mcp_bootstrap_attestation',
      state: 'active',
      models: ['gpt-5.3-codex'],
      efforts: ['high'],
      allTokens: 98_500,
      allTokensUnknownConvention: 0,
      cost: [{ currency: 'USD', basis: 'estimated', amount: '0.320000', events: 3 }],
      sharedTaskCount: 3,
    }],
  });
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([mcpSession], {
    totals: {
      wallClockMs: 3_600_000,
      sessionRunMs: 3_600_000,
      allTokens: 0,
      allTokensUnknownConvention: 0,
      models: [],
      efforts: [],
      cost: [],
    },
    connectedNativeTotals: {
      sessionCount: 1,
      allTokens: 98_500,
      allTokensUnknownConvention: 0,
      models: ['gpt-5.3-codex'],
      efforts: ['high'],
      cost: [{ currency: 'USD', basis: 'estimated', amount: '0.320000', events: 3 }],
      sharedWithOtherTasks: true,
    },
  })));
  panel('in-progress');
  const summary = await screen.findByTestId('task-connected-native-summary');
  expect(summary).toHaveTextContent('Verified connected native usage');
  expect(summary).toHaveTextContent('98,500');
  expect(summary).toHaveTextContent('gpt-5.3-codex');
  expect(summary).toHaveTextContent(/touched multiple Tasks, these tokens are not assigned exclusively to this Task/);
  // Primary direct KPI stays 0 (never inflated/double-counted with connected native usage)
  expect(screen.getByText('All tokens', { selector: 'dt' }).nextElementSibling?.textContent).toBe('0');
  // Row also retains inline peer provenance + shared count
  expect(screen.getByText(/codex rhp_codexp.*Bootstrap attestation · 98,500 tokens · shared across 3 Tasks/)).toBeInTheDocument();
});

test('Wave 6 Track 5: globally active session with isFocusedTask: false renders muted Active elsewhere glyph and last task activity tooltip', async () => {
  const elsewhere = session('active', 20_000, {
    sourceProduct: 'antigravity',
    linkSource: 'envelope_correlation',
    isFocusedTask: false,
    lastTaskActivityAt: ago(16 * 3_600_000),
  });
  vi.mocked(authenticatedFetch).mockResolvedValue(response(page([elsewhere])));
  const { container } = panel('review');
  await screen.findByRole('table');
  expect(screen.getByTestId('task-sessions-elsewhere-note')).toHaveTextContent(
    'currently active elsewhere (working on another Task — not focused on this Task)',
  );
  const glyph = container.querySelector('.session-glyph--elsewhere');
  expect(glyph).not.toBeNull();
  expect(glyph).toHaveTextContent(/Active elsewhere/);
  expect(glyph?.getAttribute('title')).toContain('last activity on this Task');
  expect(container.querySelector('tbody .session-glyph--active')).toBeNull();
  const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map(v => v.id)).toEqual([]);
});
