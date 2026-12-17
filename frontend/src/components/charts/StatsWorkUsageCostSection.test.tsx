// @vitest-environment jsdom
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../../utils/auth';
import type {
  UsageCostAnalyticsResponse,
  UsageCurrencyAmountSummary,
  UsageDurationSummary,
  UsageTokenSummary,
} from '../../utils/telemetryProjection';
import { StatsUsageCostTab } from './StatsUsageCostTab';
import { StatsWorkTab } from './StatsWorkTab';
import { StatsWorkUsageCostSection } from './StatsWorkUsageCostSection';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

function makeTokens(input: number | null, output: number | null, cached = 0, reasoning = 0): UsageTokenSummary {
  if (input === null || output === null) {
    return {
      inputTokens: null,
      standardInputTokens: null,
      cachedReadTokens: null,
      cachedWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      toolTokens: null,
      totalTokens: null,
    };
  }
  return {
    inputTokens: input,
    standardInputTokens: Math.max(0, input - cached),
    cachedReadTokens: cached,
    cachedWriteTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
    toolTokens: 0,
    totalTokens: input + output,
  };
}

function makeDuration(inferenceMs: number | null, wallMs: number | null, presentCalls: number, missingCalls = 0): UsageDurationSummary {
  return {
    inferenceDurationMs: inferenceMs,
    wallClockDurationMs: wallMs,
    concurrencyFactor: inferenceMs && wallMs ? Number((inferenceMs / wallMs).toFixed(2)) : null,
    presentCalls,
    zeroDurationCalls: 0,
    missingDurationCalls: missingCalls,
  };
}

function usd(amount: string, calls: number): UsageCurrencyAmountSummary[] {
  return [{ currency: 'USD', amount, calls }];
}

function baseUsageCostPayload(overrides: Partial<UsageCostAnalyticsResponse> = {}): UsageCostAnalyticsResponse {
  return {
    success: true,
    audience: 'estate',
    from: '2026-12-01T00:00:00.000Z',
    to: '2026-12-17T00:00:00.000Z',
    recordedFrom: '2026-12-01T00:00:00.000Z',
    pendingBackfillCount: 0,
    grain: 'day',
    billingTimezone: 'UTC',
    fxConversionMode: 'separate',
    targetCurrency: 'USD',
    definitions: {
      tokenOverlapRule: 'Cached read inside input subtracted once.',
      concurrencyDurationRule: 'Sum model duration vs de-overlapped wall-clock.',
      unpricedVsZeroRule: 'Missing rate is null, never $0 free.',
      movedTaskAndGroupRule: 'Event-time snapshot preserved.',
    },
    totals: {
      calls: 15,
      tokens: makeTokens(9000, 3000, 2000, 500),
      duration: makeDuration(14000, 11000, 15, 0),
      coverage: {
        totalCalls: 15,
        pricedCalls: 12,
        unpricedCalls: 3,
        missingRateCalls: 2,
        missingUsageCalls: 1,
        usagePresentCalls: 14,
        missingUsageMetricCalls: 1,
        durationPresentCalls: 15,
        zeroDurationCalls: 0,
        missingDurationCalls: 0,
        attributedCalls: 10,
        partialAttributionCalls: 2,
        unattributedCalls: 2,
        externalConnectorCalls: 1,
        multiTaskCalls: 0,
        sharedGroupMembershipCalls: 0,
      },
      estimatedCharges: usd('1.2500', 12),
      actualCharges: usd('1.1000', 12),
      convertedEstimate: null,
    },
    reconciliation: {
      scopeCalls: 15,
      groupRollupCallsSum: 15,
      projectRollupCallsSum: 15,
      connectorRollupCallsSum: 15,
      accountRollupCallsSum: 15,
      callsDeltaGroup: 0,
      callsDeltaProject: 0,
      callsDeltaConnector: 0,
      callsDeltaAccount: 0,
      estimatedByCurrency: usd('1.2500', 12),
      groupEstimatedDeltaByCurrency: { USD: '0.0000' },
      projectEstimatedDeltaByCurrency: { USD: '0.0000' },
      connectorEstimatedDeltaByCurrency: { USD: '0.0000' },
      accountEstimatedDeltaByCurrency: { USD: '0.0000' },
      reconciled: true,
    },
    modelBreakdown: [
      {
        provider: 'anthropic',
        api: 'messages',
        model: 'claude-sonnet-4',
        modelVersion: '20260501',
        calls: 15,
        pricedCalls: 12,
        unpricedCalls: 3,
        tokens: makeTokens(9000, 3000, 2000, 500),
        duration: makeDuration(14000, 11000, 15, 0),
        estimatedCharges: usd('1.2500', 12),
        actualCharges: usd('1.1000', 12),
      },
    ],
    projectRollups: [
      {
        projectId: 'proj-alpha',
        projectName: 'RelayHall Core',
        calls: 10,
        pricedCalls: 10,
        unpricedCalls: 0,
        tokens: makeTokens(7000, 2500, 2000, 500),
        duration: makeDuration(9000, 7500, 10, 0),
        estimatedCharges: usd('1.0500', 10),
        actualCharges: usd('0.9500', 10),
      },
      {
        projectId: 'proj-beta',
        projectName: 'Docs Sync',
        calls: 3,
        pricedCalls: 2,
        unpricedCalls: 1,
        tokens: makeTokens(2000, 500),
        duration: makeDuration(3000, 2500, 3, 0),
        estimatedCharges: usd('0.2000', 2),
        actualCharges: [],
      },
      {
        projectId: null,
        projectName: 'Unattributed Project',
        calls: 2,
        pricedCalls: 0,
        unpricedCalls: 2,
        tokens: makeTokens(null, null),
        duration: makeDuration(2000, 1000, 2, 0),
        estimatedCharges: [],
        actualCharges: [],
      },
    ],
    connectorRollups: [
      {
        connectorId: 'conn-1',
        connectorName: 'codex-cli',
        calls: 12,
        pricedCalls: 12,
        unpricedCalls: 0,
        tokens: makeTokens(9000, 3000, 2000, 500),
        duration: makeDuration(12000, 9500, 12, 0),
        estimatedCharges: usd('1.2500', 12),
        actualCharges: [],
      },
      {
        connectorId: null,
        connectorName: 'Unattributed Connector',
        calls: 3,
        pricedCalls: 0,
        unpricedCalls: 3,
        tokens: makeTokens(null, null),
        duration: makeDuration(null, null, 0, 3),
        estimatedCharges: [],
        actualCharges: [],
      },
    ],
    groupRollups: [
      {
        groupId: 'grp-core',
        groupName: 'Core Team',
        attributionKind: 'home_group',
        calls: 13,
        pricedCalls: 12,
        unpricedCalls: 1,
        tokens: makeTokens(9000, 3000, 2000, 500),
        duration: makeDuration(13000, 10000, 13, 0),
        estimatedCharges: usd('1.2500', 12),
        actualCharges: [],
      },
      {
        groupId: null,
        groupName: 'Unattributed Group',
        attributionKind: 'unattributed',
        calls: 2,
        pricedCalls: 0,
        unpricedCalls: 2,
        tokens: makeTokens(null, null),
        duration: makeDuration(1000, 1000, 2, 0),
        estimatedCharges: [],
        actualCharges: [],
      },
    ],
    accountRollups: [
      {
        accountId: 'acc-alice',
        accountName: 'Alice',
        accountHandle: 'alice',
        calls: 14,
        pricedCalls: 12,
        unpricedCalls: 2,
        tokens: makeTokens(9000, 3000, 2000, 500),
        duration: makeDuration(13500, 10500, 14, 0),
        estimatedCharges: usd('1.2500', 12),
        actualCharges: [],
      },
      {
        accountId: null,
        accountName: 'Unattributed Account',
        accountHandle: null,
        calls: 1,
        pricedCalls: 0,
        unpricedCalls: 1,
        tokens: makeTokens(null, null),
        duration: makeDuration(500, 500, 1, 0),
        estimatedCharges: [],
        actualCharges: [],
      },
    ],
    timeBuckets: [],
    drillDown: {
      page: 1,
      pageSize: 25,
      totalRows: 0,
      totalPages: 1,
      rows: [],
    },
    ...overrides,
  };
}

describe('StatsWorkUsageCostSection', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    mockFetch.mockReset();
  });

  test('renders guidance without fetching usage-cost when workBy is metric', () => {
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <StatsWorkUsageCostSection
          workBy="metric"
          isEstate={false}
          range="30d"
          selectedAccounts={[]}
          selectedGroups={[]}
          connectorFilter={null}
          modelFilter={null}
          projectFilter={null}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText(/Switch/i)).toBeInTheDocument();
    expect(screen.getByText(/Project or Connector/i)).toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test.each([
    {
      workBy: 'project' as const,
      heading: 'AI Usage & Estimated Cost by Project',
      expectedRow: 'RelayHall Core',
      unattrRow: 'Unattributed Project',
      entityParam: 'project=proj-alpha',
      unattrParam: 'project=__unattributed__',
    },
    {
      workBy: 'connector' as const,
      heading: 'AI Usage & Estimated Cost by Connector',
      expectedRow: 'codex-cli',
      unattrRow: 'Unattributed Connector',
      entityParam: 'connector=conn-1',
      unattrParam: 'connector=__unattributed__',
    },
    {
      workBy: 'group' as const,
      heading: 'AI Usage & Estimated Cost by Group',
      expectedRow: 'Core Team',
      unattrRow: 'Unattributed Group',
      entityParam: 'group=grp-core',
      unattrParam: 'group=__unattributed__',
    },
    {
      workBy: 'account' as const,
      heading: 'AI Usage & Estimated Cost by Account',
      expectedRow: 'Alice (@alice)',
      unattrRow: 'Unattributed Account',
      entityParam: 'account=acc-alice',
      unattrParam: 'account=__unattributed__',
    },
  ])(
    'renders $workBy grouping, missing/unpriced values, drill-down, and unattributed sentinel drill-down',
    async ({ workBy, heading, expectedRow, unattrRow, entityParam, unattrParam }) => {
      const user = userEvent.setup();
      const seenUrls: string[] = [];

      mockFetch.mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        seenUrls.push(url);
        if (url.includes(unattrParam)) {
          return jsonResponse(
            baseUsageCostPayload({
              totals: {
                ...baseUsageCostPayload().totals,
                calls: 2,
                tokens: makeTokens(null, null),
                estimatedCharges: [],
              },
              modelBreakdown: [
                {
                  provider: 'openai',
                  api: 'responses',
                  model: 'gpt-5',
                  modelVersion: '2026-01',
                  calls: 2,
                  pricedCalls: 0,
                  unpricedCalls: 2,
                  tokens: makeTokens(null, null),
                  duration: makeDuration(1200, 1200, 2, 0),
                  estimatedCharges: [],
                  actualCharges: [],
                },
              ],
            }),
          );
        }
        if (url.includes(entityParam)) {
          return jsonResponse(
            baseUsageCostPayload({
              totals: {
                ...baseUsageCostPayload().totals,
                calls: 10,
                estimatedCharges: usd('1.0500', 10),
              },
              modelBreakdown: [
                {
                  provider: 'anthropic',
                  api: 'messages',
                  model: 'claude-sonnet-4',
                  modelVersion: '20260501',
                  calls: 10,
                  pricedCalls: 10,
                  unpricedCalls: 0,
                  tokens: makeTokens(7000, 2500, 2000, 500),
                  duration: makeDuration(9000, 7500, 10, 0),
                  estimatedCharges: usd('1.0500', 10),
                  actualCharges: [],
                },
              ],
            }),
          );
        }
        return jsonResponse(baseUsageCostPayload());
      });

      const qc = makeQueryClient();
      const { container } = render(
        <QueryClientProvider client={qc}>
          <StatsWorkUsageCostSection
            workBy={workBy}
            isEstate={true}
            range="30d"
            selectedAccounts={[]}
            selectedGroups={[]}
            connectorFilter={null}
            modelFilter={null}
            projectFilter={null}
          />
        </QueryClientProvider>,
      );

      expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
      expect(await screen.findByText(expectedRow)).toBeInTheDocument();
      expect(screen.getByText(unattrRow)).toBeInTheDocument();
      expect(screen.getByText(/2 missing rate, 1 missing usage/i)).toBeInTheDocument();

      const unattrHeader = screen.getByText(unattrRow).closest('tr')!;
      expect(within(unattrHeader).getByText('Missing')).toBeInTheDocument();
      expect(within(unattrHeader).getByText('Unpriced')).toBeInTheDocument();

      const entityRowEl = screen.getByText(expectedRow).closest('tr')!;
      await user.click(within(entityRowEl).getByRole('button', { name: /models/i }));

      const drillRegion = await screen.findByRole('region', {
        name: new RegExp(`Model drill-down for ${expectedRow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'),
      });
      expect(within(drillRegion).getByText(/claude-sonnet-4 \(20260501\)/i)).toBeInTheDocument();
      expect(seenUrls.some((u) => u.includes(entityParam))).toBe(true);

      const unattrRowEl = screen.getByText(unattrRow).closest('tr')!;
      await user.click(within(unattrRowEl).getByRole('button', { name: /models/i }));
      const unattrRegion = await screen.findByRole('region', {
        name: new RegExp(`Model drill-down for ${unattrRow}`, 'i'),
      });
      expect(within(unattrRegion).getByText(/gpt-5 \(2026-01\)/i)).toBeInTheDocument();
      expect(seenUrls.some((u) => u.includes(unattrParam))).toBe(true);

      const results = await axe.run(container);
      expect(results.violations).toEqual([]);
    },
  );

  test('supports column sorting across entity, calls, tokens, coverage, and estimated cost', async () => {
    const user = userEvent.setup();
    mockFetch.mockResolvedValue(jsonResponse(baseUsageCostPayload()));

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <StatsWorkUsageCostSection
          workBy="project"
          isEstate={true}
          range="30d"
          selectedAccounts={[]}
          selectedGroups={[]}
          connectorFilter={null}
          modelFilter={null}
          projectFilter={null}
        />
      </QueryClientProvider>,
    );

    await screen.findByText('RelayHall Core');
    const getBodyLabels = () => {
      const table = screen.getByRole('table', { name: /AI usage and estimated cost grouped by Project/i });
      const rows = within(table).getAllByRole('row').slice(1);
      return rows.map((r) => within(r).getByRole('rowheader').textContent ?? '');
    };

    expect(getBodyLabels()[0]).toContain('RelayHall Core');
    expect(getBodyLabels()[2]).toContain('Unattributed Project');

    await user.click(screen.getByRole('button', { name: 'Project' }));
    expect(getBodyLabels()[0]).toContain('Docs Sync');
    expect(getBodyLabels()[1]).toContain('RelayHall Core');

    await user.click(screen.getByRole('button', { name: 'Calls' }));
    expect(getBodyLabels()[0]).toContain('RelayHall Core');
    expect(getBodyLabels()[2]).toContain('Unattributed Project');

    await user.click(screen.getByRole('button', { name: 'Calls' }));
    expect(getBodyLabels()[0]).toContain('Unattributed Project');
    expect(getBodyLabels()[2]).toContain('RelayHall Core');

    await user.click(screen.getByRole('button', { name: 'Total Tokens' }));
    expect(getBodyLabels()[0]).toContain('RelayHall Core');
    expect(getBodyLabels()[2]).toContain('Unattributed Project');

    await user.click(screen.getByRole('button', { name: 'Priced Coverage' }));
    expect(getBodyLabels()[0]).toContain('RelayHall Core');
    expect(getBodyLabels()[1]).toContain('Docs Sync');
  });

  test('guards unattributed account drill-down on restricted (own) viewer without hitting 404 endpoint', async () => {
    const user = userEvent.setup();
    const seenUrls: string[] = [];
    mockFetch.mockImplementation(async (input) => {
      seenUrls.push(typeof input === 'string' ? input : String(input));
      return jsonResponse(baseUsageCostPayload({ audience: 'own' }));
    });

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <StatsWorkUsageCostSection
          workBy="account"
          isEstate={false}
          range="30d"
          selectedAccounts={[]}
          selectedGroups={[]}
          connectorFilter={null}
          modelFilter={null}
          projectFilter={null}
        />
      </QueryClientProvider>,
    );

    const unattrRow = await screen.findByText('Unattributed Account');
    await user.click(within(unattrRow.closest('tr')!).getByRole('button', { name: /models/i }));

    expect(
      await screen.findByText(/Unattributed account model drill-down is available in estate scope only/i),
    ).toBeInTheDocument();
    expect(seenUrls.some((u) => u.includes('account=__unattributed__'))).toBe(false);
  });

  test('shares Usage & Cost query cache key cleanly with StatsUsageCostTab when filters match', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/stats/usage-cost')) {
        return jsonResponse(baseUsageCostPayload());
      }
      if (url.includes('/knowledge-sources')) {
        return jsonResponse({ sources: [] });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const qc = makeQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <StatsUsageCostTab
          range="30d"
          selectedAccounts={['acc-alice']}
          selectedGroups={['grp-core']}
          connectorFilter="conn-1"
          modelFilter="claude-sonnet-4"
          projectFilter="proj-alpha"
        />
      </QueryClientProvider>,
    );

    await screen.findByText('Core Team');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const firstUrl = String(mockFetch.mock.calls[0][0]);
    expect(firstUrl).toContain('range=30d');
    expect(firstUrl).toContain('account=acc-alice');
    expect(firstUrl).toContain('group=grp-core');
    expect(firstUrl).toContain('connector=conn-1');
    expect(firstUrl).toContain('model=claude-sonnet-4');
    expect(firstUrl).toContain('project=proj-alpha');

    rerender(
      <QueryClientProvider client={qc}>
        <StatsWorkTab
          isEstate={false}
          workBy="project"
          onWorkByChange={() => {}}
          actionFilter={null}
          onActionFilterChange={() => {}}
          projectFilter="proj-alpha"
          onProjectFilterChange={() => {}}
          workData={undefined}
          isLoading={false}
          error={null}
          range="30d"
          selectedAccounts={['acc-alice']}
          selectedGroups={['grp-core']}
          connectorFilter="conn-1"
          modelFilter="claude-sonnet-4"
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('AI Usage & Estimated Cost by Project')).toBeInTheDocument();
    expect(await screen.findByText('RelayHall Core')).toBeInTheDocument();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
