// @vitest-environment jsdom
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import { StatsPage } from './StatsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ACCT_1 = '11111111-1111-4111-8111-111111111111';
const ACCT_2 = '22222222-2222-4222-8222-222222222222';
const GRP_1 = '33333333-3333-4333-8333-333333333333';
const CONN_1 = '44444444-4444-4444-8444-444444444444';
const PROJ_1 = '55555555-5555-4555-8555-555555555555';
const SRC_RB = '66666666-6666-4666-8666-666666666666';
const SRC_EXT = '77777777-7777-4777-8777-777777777777';

const BUCKETS = [
  '2026-12-04T00:00:00.000Z',
  '2026-12-05T00:00:00.000Z',
  '2026-12-06T00:00:00.000Z',
];

const SUBJECTS_ESTATE = {
  success: true,
  audience: 'estate',
  accounts: [
    { id: ACCT_1, handle: 'alice', displayName: 'Alice Admin', kind: 'human', homeGroupId: GRP_1 },
    { id: ACCT_2, handle: 'bob', displayName: 'Bob Builder', kind: 'human', homeGroupId: null },
  ],
  groups: [{ id: GRP_1, name: 'Platform Eng', memberCount: 2 }],
  truncated: false,
};

const SUBJECTS_OWN = {
  success: true,
  audience: 'own',
  accounts: [{ id: ACCT_2, handle: 'bob', displayName: 'Bob Builder', kind: 'human', homeGroupId: null }],
  groups: [],
  truncated: false,
};

const STATS_BODY = {
  success: true,
  audience: 'estate',
  windowStart: '2026-11-07T00:00:00.000Z',
  windowDays: 30,
  totals: {
    events: 120,
    sessions: 9,
    sources: 1,
    requests: 110,
    inputTokens: 9000,
    outputTokens: 3000,
    totalTokens: 12000,
    allTokens: 12000,
    allTokensUnknownConvention: 0,
    cachedReadTokens: 500,
    reasoningTokens: 0,
    toolTokens: 0,
    errors: 2,
    shortSessions: 0,
    shortSessionEvents: 0,
  },
  modelMix: [
    { provider: 'anthropic', model: 'claude-sonnet-4-5', events: 120, inputTokens: 9000, outputTokens: 3000, totalTokens: 12000, allTokens: 12000 },
  ],
  cost: [{ basis: 'estimated', currency: 'usd', amount: '1.2500', events: 120 }],
  coverage: [
    {
      connectorId: CONN_1,
      connectorHandle: 'workstation',
      connectorDisplayName: 'Workstation',
      accountId: ACCT_1,
      sourceProduct: 'claude-code',
      adapter: 'otlp',
      adapterVersion: '1.0',
      mechanism: 'push',
      supportLevel: 'tested',
      lastVerified: '2026-12-01',
      policyTier: 0,
      schemaVersion: 'rh.ai.telemetry/1.1',
      lastSeenAt: '2026-12-06T12:00:00.000Z',
      firstSeenAt: '2026-12-04T12:00:00.000Z',
      lastPhase: 'running',
      eventCount: 120,
      sessionCount: 9,
      errorCount: 2,
      state: 'active',
      basis: 'envelope',
    },
  ],
};

const SERIES_BODY = {
  success: true,
  scope: 'all',
  audience: 'estate',
  range: '30d',
  by: 'harness',
  grain: 'day',
  from: BUCKETS[0],
  to: BUCKETS[2],
  buckets: BUCKETS,
  series: [
    {
      key: 'claude-code',
      label: 'claude-code',
      unstated: false,
      folded: false,
      points: [
        { bucket: BUCKETS[0], partial: false, events: 30, errors: 0, inputTokens: 2000, outputTokens: 800, allTokens: 2800, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[1], partial: false, events: 50, errors: 1, inputTokens: 4000, outputTokens: 1200, allTokens: 5200, allTokensUnknownConvention: 0 },
        { bucket: BUCKETS[2], partial: true, events: 40, errors: 1, inputTokens: 3000, outputTokens: 1000, allTokens: 4000, allTokensUnknownConvention: 0 },
      ],
    },
  ],
  sessions: {
    unit: 'active-sessions',
    definition: 'Distinct sessions active during each bucket.',
    recordedFrom: BUCKETS[0],
    series: [
      {
        key: 'claude-code',
        label: 'claude-code',
        folded: false,
        points: [
          { bucket: BUCKETS[0], value: 3 },
          { bucket: BUCKETS[1], value: 4 },
          { bucket: BUCKETS[2], value: 2 },
        ],
      },
    ],
  },
  cost: [],
  costSeriesOmitted: 0,
};

const WORK_BODY = {
  success: true,
  audience: 'estate',
  range: '30d',
  by: 'metric',
  grain: 'day',
  from: '2026-12-04',
  to: '2026-12-07',
  recordedFrom: '2026-12-05',
  frozenThrough: '2026-12-05',
  backfilledThrough: '2026-12-04',
  hasBackfilledDays: true,
  hasGapDays: true,
  buckets: BUCKETS,
  days: [
    { day: '2026-12-04', origin: 'backfilled', gap: true },
    { day: '2026-12-05', origin: 'frozen', gap: false },
    { day: '2026-12-06', origin: 'live', gap: false },
  ],
  series: [
    {
      key: 'task_created',
      label: 'Tasks created',
      unstated: false,
      folded: false,
      points: [
        { bucket: BUCKETS[0], partial: false, value: 2 },
        { bucket: BUCKETS[1], partial: false, value: 4 },
        { bucket: BUCKETS[2], partial: true, value: 3 },
      ],
    },
    {
      key: 'mcp_action',
      label: 'MCP actions',
      unstated: false,
      folded: false,
      points: [
        { bucket: BUCKETS[0], partial: false, value: null },
        { bucket: BUCKETS[1], partial: false, value: 11 },
        { bucket: BUCKETS[2], partial: true, value: 7 },
      ],
    },
  ],
  totals: {
    tasksCreated: 9,
    tasksCompleted: 6,
    reportsCreated: 3,
    reportsWithHandover: 2,
    comments: 14,
    handovers: 4,
    mcpActions: null,
    mcpActionErrors: null,
    knowledgeNotes: 5,
    knowledgeDocuments: 2,
    knowledgeSearches: 8,
    activeProjects: 1,
    openProjects: 2,
  },
  actionsByTool: [
    { toolName: 'relayhall_task_claim', actions: 12, errors: 1 },
    { toolName: 'relayhall_task_get', actions: 6, errors: 0 },
  ],
  projects: [
    {
      projectId: PROJ_1,
      name: 'RelayCore',
      tasksCreated: 9,
      tasksCompleted: 6,
      reportsCreated: 3,
      reportsWithHandover: 2,
      comments: 14,
      handovers: 4,
      mcpActions: 18,
      knowledgeNotes: 5,
      knowledgeDocuments: 2,
      total: 59,
    },
  ],
  unattributedCount: 3,
};

const COMPARE_BODY = {
  success: true,
  audience: 'estate',
  range: '30d',
  from: '2026-11-08',
  to: '2026-12-07',
  overlap: true,
  overlapNote: 'Subjects share 1 Account; each row counts its subject independently.',
  membershipNote: 'Group figures use current membership',
  hasBackfilledDays: false,
  hasGapDays: false,
  subjects: [
    {
      subject: `account:${ACCT_1}`,
      kind: 'account',
      id: ACCT_1,
      label: 'Alice Admin',
      memberCount: null,
      ai: { events: 80, errors: 1, requests: 75, sessions: 5, inputTokens: 6000, outputTokens: 2000, allTokens: 8000, allTokensUnknownConvention: 0, cost: [{ currency: 'usd', basis: 'estimated', amount: '0.80', events: 80 }] },
      work: { tasksCreated: 5, tasksCompleted: 4, reportsCreated: 2, reportsWithHandover: 1, comments: 8, handovers: 2, mcpActions: 10, mcpActionErrors: 0, knowledgeNotes: 3, knowledgeDocuments: 1, knowledgeSearches: 4, activeProjects: 1, openProjects: 1 },
    },
    {
      subject: `group:${GRP_1}`,
      kind: 'group',
      id: GRP_1,
      label: 'Platform Eng',
      memberCount: 2,
      ai: { events: 120, errors: 2, requests: 110, sessions: 9, inputTokens: 9000, outputTokens: 3000, allTokens: 12000, allTokensUnknownConvention: 0, cost: [{ currency: 'usd', basis: 'estimated', amount: '1.25', events: 120 }] },
      work: { tasksCreated: 9, tasksCompleted: 6, reportsCreated: 3, reportsWithHandover: 2, comments: 14, handovers: 4, mcpActions: null, mcpActionErrors: null, knowledgeNotes: 5, knowledgeDocuments: 2, knowledgeSearches: 8, activeProjects: 1, openProjects: 2 },
    },
  ],
};

const LocationProbe: React.FC = () => {
  const loc = useLocation();
  return <output data-testid="location-search">{loc.search}</output>;
};

function renderStats(initialEntry = '/stats') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <StatsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => { mockFetch.mockReset(); });
afterEach(() => { cleanup(); });

describe('Stats & Analytics v2 S5 + S6', () => {
  test('own-tier hides subject bar, estate dimensions, Compare tab, and S6 knowledge estate totals', async () => {
    const calledUrls: string[] = [];
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('/stats/subjects')) return jsonResponse(SUBJECTS_OWN);
      if (url.includes('/stats/work')) {
        return jsonResponse({ ...WORK_BODY, audience: 'own', unattributedCount: 0, hasBackfilledDays: false, hasGapDays: false });
      }
      if (url.includes('/telemetry/stats/series')) return jsonResponse({ ...SERIES_BODY, audience: 'own' });
      if (url.includes('/telemetry/stats')) return jsonResponse({ ...STATS_BODY, audience: 'own' });
      if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
      throw new Error(`Unexpected URL: ${url}`);
    });

    const user = userEvent.setup();
    renderStats(`/stats?by=account&account=${ACCT_1}`);
    await screen.findByRole('heading', { name: 'AI usage' });

    expect(screen.queryByLabelText('Accounts and groups')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Compare' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Account' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Group' })).not.toBeInTheDocument();

    // Work tab on own tier: shows Metric/Connector/Project only and never fetches /knowledge-sources
    await user.click(screen.getByRole('tab', { name: 'Work' }));
    await screen.findByRole('heading', { name: 'Work over time' });
    expect(screen.queryByRole('radio', { name: 'Account' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Estate content totals' })).not.toBeInTheDocument();
    expect(calledUrls.some((u) => u.includes('/knowledge-sources'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('/stats/compare'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('account='))).toBe(false);
  });

  test('estate-tier renders Subject bar, AI usage + Work Overview pills, Work tab (stacked, backfilled, gap null, S6 Knowledge), and Compare tab', async () => {
    const calledUrls: string[] = [];
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('/stats/subjects')) return jsonResponse(SUBJECTS_ESTATE);
      if (url.includes('/stats/compare')) return jsonResponse(COMPARE_BODY);
      if (url.includes('/stats/work')) return jsonResponse(WORK_BODY);
      if (url.includes('/telemetry/stats/series')) return jsonResponse(SERIES_BODY);
      if (url.includes('/telemetry/stats')) return jsonResponse(STATS_BODY);
      if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
      if (url.includes('/knowledge-sources')) {
        return jsonResponse({
          success: true,
          sources: [
            { id: SRC_RB, name: 'RelayBrain Vault', slug: 'relaybrain', claimsMode: 'read-write' },
            { id: SRC_EXT, name: 'Offline Archive', slug: 'offline', claimsMode: 'read-only' },
          ],
        });
      }
      if (url.includes(`/knowledge-source-content-statistics/${SRC_RB}`)) {
        return jsonResponse({
          success: true,
          sourceId: SRC_RB,
          sourceName: 'RelayBrain Vault',
          audience: 'estate',
          supported: true,
          broker: { reachable: true, asOf: '2026-12-06T12:00:00Z', vaultNotes: { total: 421, bySource: {}, byTier: { shared: 100, public: 20, groups: 50, projects: 200, personal: 51 } }, vectors: null, retrievalEval: null, storage: null, sync: null, gitSnapshot: null, backup: null, restoreTest: null, privacyCanary: null, pipelines: [], vaultHealth: null, notesOverTime: [] },
          native: { available: true, notes: { total: 421, mocs: 18, documents: 37, links: 900, orphans: 4, byTier: null } },
          digestion: { available: true, digested: 35, working: 1, reviewPaused: 0, failed: 0 },
        });
      }
      if (url.includes(`/knowledge-source-content-statistics/${SRC_EXT}`)) {
        return jsonResponse({ message: 'Source down' }, 503);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const user = userEvent.setup();
    const { container } = renderStats('/stats');

    // Overview: two pill rows + estate Compare by + Subject bar
    await screen.findByRole('heading', { name: 'AI usage' });
    expect(screen.getByRole('heading', { name: 'Work' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Account' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Group' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Compare' })).toBeInTheDocument();

    // Filter by Group via searchable Subject bar
    const searchInput = screen.getByLabelText('Accounts and groups');
    await user.type(searchInput, 'Platform');
    await user.click(screen.getByLabelText(/Platform Eng/));
    await waitFor(() => {
      expect(screen.getByTestId('location-search')).toHaveTextContent(`group=${GRP_1}`);
      expect(calledUrls.some((u) => u.includes(`/telemetry/stats/series?`) && u.includes(`group=${GRP_1}`))).toBe(true);
    });

    // Overview axe-clean
    const ovResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(ovResults.violations).toEqual([]);

    // Switch to Work tab
    await user.click(screen.getByRole('tab', { name: 'Work' }));
    await screen.findByRole('heading', { name: 'Work over time' });

    // Stacked area rendered, backfilled & retention gap markers, unattributed count, actions table, S6 knowledge card
    expect(container.querySelectorAll('path[data-series-area]').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Backfilled days included/)).toBeInTheDocument();
    expect(screen.getByText(/MCP retention gap/)).toBeInTheDocument();
    expect(screen.getByText(/Includes 3 unattributed work rows/)).toBeInTheDocument();
    expect(screen.getByText(/Dec 4, 2026 \(backfilled\)/)).toBeInTheDocument();
    expect(screen.getAllByText('Not recorded').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('cell', { name: '12' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'RelayCore' })).toBeInTheDocument();

    // S6 Knowledge estate totals: reachable counts + unavailable fallback (never zero)
    await screen.findByText(/421 notes/);
    expect(screen.getByText(/37 documents/)).toBeInTheDocument();
    expect(screen.getByText(/Offline Archive/)).toBeInTheDocument();
    expect(screen.getByText(/Content statistics unavailable/)).toBeInTheDocument();

    // Select action= filter -> displays AI unaffected note
    await user.selectOptions(screen.getByLabelText('Action (W7 MCP)'), 'relayhall_task_claim');
    await waitFor(() => {
      expect(screen.getByTestId('location-search')).toHaveTextContent('action=relayhall_task_claim');
    });
    expect(screen.getByText(/applies to Work MCP actions \(W7\) only/i)).toBeInTheDocument();

    const workResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(workResults.violations).toEqual([]);

    // Switch to Compare tab & select 2 subjects
    await user.click(screen.getByRole('tab', { name: 'Compare' }));
    await screen.findByRole('heading', { name: 'Compare subjects (2 to 6)' });
    expect(screen.getByText(/Select 2 to 6 Accounts or Groups above/)).toBeInTheDocument();

    const picker = screen.getByRole('tabpanel', { name: 'Compare' });
    await user.click(within(picker).getByLabelText(/Platform Eng/));
    await user.click(within(picker).getByLabelText(/Alice Admin/));
    await screen.findByRole('heading', { name: 'AI usage comparison' });
    expect(screen.getByRole('heading', { name: 'Work comparison (W1–W12)' })).toBeInTheDocument();
    expect(screen.getByText(/Member overlap:/).closest('[role="status"]')).toHaveTextContent(/Subjects share 1 Account/);
    expect(screen.getByText('Group figures use current membership')).toBeInTheDocument();
    expect(screen.getByText(/0\.8 USD \(estimated\)/)).toBeInTheDocument();

    const cmpResults = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(cmpResults.violations).toEqual([]);
  });

  test('Work tab renders 503 WORK_ROLLUPS_NOT_READY while keeping tab bar accessible', async () => {
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url.includes('/stats/subjects')) return jsonResponse(SUBJECTS_ESTATE);
      if (url.includes('/stats/work')) {
        return jsonResponse({ success: false, code: 'WORK_ROLLUPS_NOT_READY', error: 'Not ready' }, 503);
      }
      if (url.includes('/telemetry/stats/series')) return jsonResponse(SERIES_BODY);
      if (url.includes('/telemetry/stats')) return jsonResponse(STATS_BODY);
      if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
      if (url.includes('/knowledge-sources')) return jsonResponse({ success: true, sources: [] });
      throw new Error(`Unexpected URL: ${url}`);
    });

    renderStats('/stats?tab=work');
    expect(await screen.findByText(/Work charts for 30 days or longer are available once work rollups are initialized/)).toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Stats sections' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Work' })).toHaveAttribute('aria-selected', 'true');
  });

  test('shows partial-history notice beside Work tiles when unrecorded days exist in window (E1500 / 4.8)', async () => {
    const partialWork = {
      ...WORK_BODY,
      from: '2026-11-08',
      to: '2026-12-07',
      recordedFrom: '2026-12-05',
      hasBackfilledDays: false,
      hasGapDays: false,
      days: [
        { day: '2026-11-08', origin: 'unrecorded', gap: false },
        { day: '2026-12-05', origin: 'frozen', gap: false },
        { day: '2026-12-07', origin: 'live', gap: false },
      ],
    };
    mockFetch.mockImplementation(async (input: string) => {
      const url = String(input);
      if (url.includes('/stats/subjects')) return jsonResponse(SUBJECTS_ESTATE);
      if (url.includes('/stats/work')) return jsonResponse(partialWork);
      if (url.includes('/telemetry/stats/series')) return jsonResponse(SERIES_BODY);
      if (url.includes('/telemetry/stats')) return jsonResponse(STATS_BODY);
      if (url.includes('/telemetry/presence')) return jsonResponse({ success: true, sources: [] });
      if (url.includes('/knowledge-sources')) return jsonResponse({ success: true, sources: [] });
      throw new Error(`Unexpected URL: ${url}`);
    });

    const user = userEvent.setup();
    renderStats('/stats');
    await screen.findByRole('heading', { name: 'Work' });
    expect(screen.getByText(/Partial history: daily rollups recorded from 2026-12-05/i)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Work' }));
    await screen.findByRole('heading', { name: 'Work over time' });
    expect(screen.getByText(/Partial history: daily rollups recorded from 2026-12-05/i)).toBeInTheDocument();
  });
});
